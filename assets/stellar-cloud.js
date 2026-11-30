/**
 * 星屿乐园 · Vectoree 云端登录与订单（经本地 BFF，不把密钥放到浏览器）
 */
(function (global) {
  const TOKEN_KEY = 'stellar_park_access_token';
  const SESSION_KEY = 'stellar_park_session';
  const API = '';

  const cache = {
    orders: [],
    express: [],
    users: [],
    session: null,
    ready: false
  };
  const confirmedWrites = new Map();

  function getToken() {
    try { return localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; }
  }
  function removeKey(key) {
    try { localStorage.removeItem(key); } catch (e) {}
  }
  // 写入失败时不能假装登录成功。微信里 setItem 可能抛错，也可能静默写不进去。
  function setToken(token) {
    const next = token ? String(token) : '';
    try {
      if (next) localStorage.setItem(TOKEN_KEY, next);
      else localStorage.removeItem(TOKEN_KEY);
    } catch (e) {}
    if (getToken() === next) return true;
    removeKey(TOKEN_KEY);
    return !next && getToken() === '';
  }
  function clearStoredSession() {
    setToken('');
    cache.session = null;
    cache.orders = [];
    cache.express = [];
    cache.ready = false;
    confirmedWrites.clear();
    removeKey(SESSION_KEY);
    removeKey('stellar_park_current_user');
  }
  function authHeaders() {
    const token = getToken();
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    return headers;
  }
  async function json(method, path, body, options) {
    const res = await fetch(API + path, {
      method: method,
      headers: authHeaders(),
      body: body === undefined ? undefined : JSON.stringify(body),
      keepalive: !!(options && options.keepalive)
    });
    let data = null;
    try { data = await res.json(); } catch (e) { data = {}; }
    return { ok: res.ok, status: res.status, data: data };
  }

  function splitOrders(list) {
    const orders = [];
    const express = [];
    (list || []).forEach(function (item) {
      if (item && (item.orderType === 'express' || item.ticketId === 'express')) express.push(item);
      else orders.push(item);
    });
    cache.orders = orders;
    cache.express = express;
    return { orders: orders, express: express };
  }

  function notifyAll() {
    if (!global.StellarSync) return;
    StellarSync.notifyDataChange(StellarSync.KEYS.orders);
    StellarSync.notifyDataChange(StellarSync.KEYS.expressPasses);
    StellarSync.notifyDataChange(StellarSync.KEYS.users);
  }

  async function restoreSession() {
    const token = getToken();
    if (!token) {
      clearStoredSession();
      return null;
    }
    const result = await json('GET', '/api/app-session');
    if (!result.ok || !result.data || !result.data.user) {
      clearStoredSession();
      return null;
    }
    cache.session = result.data.user;
    try { localStorage.setItem(SESSION_KEY, JSON.stringify(result.data.user)); } catch (e) {}
    try {
      if (result.data.user.email) localStorage.setItem('stellar_park_current_user', result.data.user.email);
    } catch (e) {}
    return result.data.user;
  }

  async function register(email, password) {
    return json('POST', '/api/app-auth', { action: 'register', email: email, password: password });
  }
  async function login(email, password) {
    return json('POST', '/api/app-auth', { action: 'login', email: email, password: password });
  }
  function applySessionToken(data) {
    if (data && data.accessToken) {
      if (!setToken(data.accessToken)) {
        clearStoredSession();
        return Promise.reject(new Error('登录状态没有保存，请重试'));
      }
      return restoreSession();
    }
    return Promise.resolve(null);
  }

  let writeEpoch = 0;

  // 本次打开页面里已经得到服务端确认的订单。刷新后这份内存会清空，只信服务器。
  // 同一次打开里，如果列表请求早于写入返回，不能把刚确认的订单盖掉。
  function mergeConfirmedOrders(serverOrders, epochAtStart) {
    const merged = [];
    const seen = new Set();
    confirmedWrites.forEach(function (entry, id) {
      if (!entry || !entry.order) return;
      const onServer = (serverOrders || []).some(function (item) { return item && item.id === id; });
      if (entry.epoch > epochAtStart || !onServer) {
        merged.push(entry.order);
        seen.add(id);
      }
    });
    (serverOrders || []).forEach(function (item) {
      if (!item || !item.id || seen.has(item.id)) return;
      merged.push(item);
    });
    return merged;
  }

  async function fetchMyOrders() {
    const epochAtStart = writeEpoch;
    const result = await json('GET', '/api/park/orders');
    if (!result.ok) throw new Error((result.data && result.data.message) || '加载订单失败');
    splitOrders(mergeConfirmedOrders(result.data.orders || [], epochAtStart));
    cache.ready = true;
    notifyAll();
    return cache;
  }

  async function fetchAdminOrders() {
    const result = await json('GET', '/api/park/admin/orders');
    if (!result.ok) throw new Error((result.data && result.data.message) || '加载后台订单失败');
    splitOrders(result.data.orders || []);
    cache.ready = true;
    notifyAll();
    return cache;
  }

  async function fetchAdminUsers() {
    const result = await json('GET', '/api/park/admin/users');
    if (!result.ok) return [];
    cache.users = result.data.users || [];
    if (global.StellarSync) StellarSync.notifyDataChange(StellarSync.KEYS.users);
    return cache.users;
  }

  const writes = new Map();
  function queueWrite(id, task) {
    const prev = writes.get(id) || Promise.resolve();
    const job = prev.catch(function () {}).then(task);
    writes.set(id, job);
    return job;
  }
  async function upsert(order) {
    return queueWrite(order.id, async function () {
      const epoch = ++writeEpoch;
      const result = await json('POST', '/api/park/orders', order, { keepalive: true });
      if (!result.ok) {
        const error = new Error((result.data && result.data.message) || '保存订单失败');
        error.status = result.status;
        throw error;
      }
      const saved = result.data.order || order;
      confirmedWrites.set(saved.id, { order: saved, epoch: epoch });
      return saved;
    });
  }
  async function upsertAdmin(order) {
    return queueWrite(order.id, async function () {
      const result = await json('POST', '/api/park/admin/orders', order);
      if (!result.ok) throw new Error((result.data && result.data.message) || '保存订单失败');
      return result.data.order || order;
    });
  }

  async function clearAll() {
    const result = await json('DELETE', '/api/park/admin/orders');
    if (!result.ok) throw new Error((result.data && result.data.message) || '清空失败');
    confirmedWrites.clear();
    cache.orders = [];
    cache.express = [];
    notifyAll();
  }

  function logout() {
    clearStoredSession();
  }

  global.StellarCloud = {
    cache: cache,
    getToken: getToken,
    restoreSession: restoreSession,
    register: register,
    login: login,
    applySessionToken: applySessionToken,
    fetchMyOrders: fetchMyOrders,
    fetchAdminOrders: fetchAdminOrders,
    fetchAdminUsers: fetchAdminUsers,
    upsert: upsert,
    upsertAdmin: upsertAdmin,
    clearAll: clearAll,
    logout: logout
  };
})(window);
