import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function memoryStorage() {
  const store = new Map();
  return {
    getItem(key) { return store.has(key) ? store.get(key) : null; },
    setItem(key, value) { store.set(String(key), String(value)); },
    removeItem(key) { store.delete(key); }
  };
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return body; }
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeEl(id) {
  const classes = new Set(['hidden']);
  const node = {
    id: id || '',
    className: '',
    textContent: '',
    innerHTML: '',
    value: '',
    disabled: false,
    style: {},
    dataset: {},
    children: [],
    classList: {
      add(...names) {
        names.join(' ').split(/\s+/).forEach((name) => { if (name) classes.add(name); });
      },
      remove(...names) { names.forEach((name) => classes.delete(name)); },
      contains(name) { return classes.has(name); },
      toggle(name, force) {
        const on = force === undefined ? !classes.has(name) : !!force;
        if (on) classes.add(name);
        else classes.delete(name);
        return on;
      }
    },
    addEventListener() {},
    removeEventListener() {},
    appendChild(child) { node.children.push(child); return child; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    setAttribute() {},
    removeAttribute() {},
    click() {},
    focus() {}
  };
  return node;
}

function makeDocument() {
  const elements = new Map();
  const document = {
    documentElement: makeEl('html'),
    body: makeEl('body'),
    addEventListener() {},
    removeEventListener() {},
    createElement() { return makeEl(); },
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeEl(id));
      return elements.get(id);
    },
    querySelector() { return null; },
    querySelectorAll() { return []; }
  };
  return document;
}

function loadCloud(fetchImpl, storage) {
  const sandbox = {
    console,
    localStorage: storage || memoryStorage(),
    fetch: fetchImpl,
    location: { search: '', pathname: '/', hash: '' },
    history: { replaceState() {} },
    setTimeout() { return 0; },
    clearTimeout() {},
    setInterval() { return 0; },
    clearInterval() {},
    URLSearchParams,
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init && init.detail;
      }
    },
    dispatchEvent() { return true; },
    addEventListener() {},
    removeEventListener() {}
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    fs.readFileSync(new URL('../assets/stellar-sync.js', import.meta.url), 'utf8'),
    sandbox,
    { filename: 'stellar-sync.js' }
  );
  vm.runInContext(
    fs.readFileSync(new URL('../assets/stellar-cloud.js', import.meta.url), 'utf8'),
    sandbox,
    { filename: 'stellar-cloud.js' }
  );
  return sandbox;
}

function loadApp(fetchImpl) {
  const sandbox = loadCloud(fetchImpl);
  sandbox.document = makeDocument();
  sandbox.lucide = { createIcons() {} };
  const html = fs.readFileSync(new URL('../pages/app-v2.html', import.meta.url), 'utf8');
  const start = html.indexOf('// ==================== 数据定义 ====================');
  const end = html.indexOf('loadRidesStatus();\nloadTicketTypes();');
  assert.ok(start > 0 && end > start);
  vm.runInContext(html.slice(start, end), sandbox, { filename: 'app-v2.html' });
  return sandbox;
}

function read(sandbox, code) {
  return vm.runInContext(code, sandbox);
}

function armPurchase(sandbox) {
  sandbox.loadTicketTypes();
  read(sandbox, `purchaseState = {
    ticketId: 'single',
    date: '11/30',
    qty: 1,
    step: 3,
    buyerName: '',
    buyerPhone: '',
    buyerId: '',
    pendingOrderId: null,
    pendingCreatedAt: null,
    pendingSaved: false,
    paidAt: null,
    verifyCode: null,
    rideId: null,
    rideName: null
  };`);
}

function fillLogin(sandbox) {
  sandbox.document.getElementById('login-email').value = 'guest@park.test';
  sandbox.document.getElementById('login-password').value = 'secret1';
}

function orderApi(options) {
  const saveStarted = deferred();
  const releaseSave = deferred();
  let orderPosts = 0;
  const fetchImpl = async (url, init) => {
    const method = (init && init.method) || 'GET';
    const path = String(url);
    if (path.includes('/api/app-auth')) return jsonResponse(200, { accessToken: 'fresh-token' });
    if (path.includes('/api/app-session')) {
      return jsonResponse(200, { user: { id: 'user-1', email: 'guest@park.test' } });
    }
    if (path.includes('/api/park/orders') && method === 'GET') return jsonResponse(200, { orders: [] });
    if (path.includes('/api/park/orders') && method === 'POST') {
      orderPosts += 1;
      const order = JSON.parse(init.body);
      if (options && options.failFirst && orderPosts === 1) {
        return jsonResponse(401, { message: '请先登录' });
      }
      saveStarted.resolve(order);
      await releaseSave.promise;
      return jsonResponse(200, { order });
    }
    return jsonResponse(404, { message: 'missing' });
  };
  return {
    fetchImpl,
    saveStarted,
    releaseSave,
    posts() { return orderPosts; }
  };
}

test('leftover current_user without a token is logged out', async () => {
  const sandbox = loadApp(async () => jsonResponse(401, { message: '请先登录' }));
  sandbox.localStorage.setItem('stellar_park_current_user', 'guest@park.test');
  sandbox.localStorage.setItem('stellar_park_session', JSON.stringify({ id: 'user-1', email: 'guest@park.test' }));
  sandbox.StellarCloud.cache.session = { id: 'user-1', email: 'guest@park.test' };
  sandbox.StellarCloud.cache.orders = [{
    id: 'SP-STALE',
    phone: 'guest@park.test',
    status: 'pending',
    ticketId: 'single',
    ticketName: '成人单次入园票',
    qty: 1,
    total: 399,
    date: '11/30'
  }];

  assert.equal(sandbox.isLoggedIn(), false);
  assert.equal(sandbox.getCurrentUserPhone(), null);
  sandbox.switchTab('home');
  assert.equal(sandbox.document.getElementById('login-overlay').classList.contains('hidden'), true);
  sandbox.renderOrders('all');
  const before = sandbox.document.getElementById('orders-list').innerHTML;
  assert.match(before, /登录后查看订单/);
  assert.doesNotMatch(before, /SP-STALE/);

  await sandbox.StellarCloud.restoreSession();
  assert.equal(sandbox.localStorage.getItem('stellar_park_current_user'), null);
  assert.equal(sandbox.localStorage.getItem('stellar_park_session'), null);
  assert.equal(sandbox.StellarCloud.cache.session, null);
  assert.equal(sandbox.isLoggedIn(), false);
});

test('restoreSession failure clears current_user and the profile shows logged out', async () => {
  let sessionCalls = 0;
  const sandbox = loadApp(async (url) => {
    if (String(url).includes('/api/app-session')) {
      sessionCalls += 1;
      return jsonResponse(401, { message: '请先登录' });
    }
    return jsonResponse(200, { orders: [] });
  });
  sandbox.localStorage.setItem('stellar_park_access_token', 'stale-token');
  sandbox.localStorage.setItem('stellar_park_current_user', 'guest@park.test');
  sandbox.localStorage.setItem('stellar_park_session', JSON.stringify({ id: 'user-1', email: 'guest@park.test' }));

  await sandbox.bootCloud();

  assert.equal(sessionCalls, 1);
  assert.equal(sandbox.localStorage.getItem('stellar_park_access_token'), null);
  assert.equal(sandbox.localStorage.getItem('stellar_park_current_user'), null);
  assert.equal(sandbox.localStorage.getItem('stellar_park_session'), null);
  assert.equal(sandbox.StellarCloud.cache.session, null);
  assert.equal(sandbox.isLoggedIn(), false);
  assert.equal(sandbox.document.getElementById('profile-nav-label').textContent, '未登录');
  assert.equal(sandbox.document.getElementById('profile-nickname').textContent, '游客');
  assert.equal(sandbox.document.getElementById('profile-subtitle').textContent, '未登录');
});

test('checkout requireLogin prompts for login when only current_user remains', () => {
  const sandbox = loadApp(async () => jsonResponse(200, {}));
  sandbox.localStorage.setItem('stellar_park_current_user', 'guest@park.test');
  sandbox.openPurchase('single');
  assert.equal(sandbox.isLoggedIn(), false);
  assert.equal(sandbox.requireLogin('purchase'), false);
  assert.equal(sandbox.document.getElementById('login-overlay').classList.contains('hidden'), false);
  assert.equal(sandbox.document.getElementById('purchase-overlay').classList.contains('hidden'), true);
  assert.equal(read(sandbox, 'pendingLoginAction'), 'purchase');
  assert.equal(read(sandbox, 'lastAttemptedTicketId'), 'single');
});

test('re-login retries the pending save and only then marks it saved', async () => {
  const api = orderApi();
  const sandbox = loadApp(api.fetchImpl);
  sandbox.localStorage.setItem('stellar_park_current_user', 'guest@park.test');
  armPurchase(sandbox);

  await sandbox.beginPendingOrderSave();

  const orderId = read(sandbox, 'purchaseState.pendingOrderId');
  assert.equal(api.posts(), 0);
  assert.equal(read(sandbox, 'purchaseState.pendingSaved'), false);
  assert.equal(sandbox.localStorage.getItem('stellar_park_current_user'), null);
  assert.equal(sandbox.localStorage.getItem('stellar_park_orders'), null);
  assert.equal(sandbox.getOrdersForCurrentUser().length, 0);
  assert.equal(sandbox.document.getElementById('login-overlay').classList.contains('hidden'), false);
  assert.equal(sandbox.document.getElementById('purchase-save-alert').classList.contains('hidden'), true);
  sandbox.renderOrders('all');
  assert.doesNotMatch(sandbox.document.getElementById('orders-list').innerHTML, /SP\d+/);
  assert.match(sandbox.document.getElementById('orders-list').innerHTML, /登录后查看订单/);

  fillLogin(sandbox);
  const loggingIn = sandbox.handleLogin();
  const posted = await api.saveStarted.promise;
  assert.equal(posted.id, orderId);
  assert.equal(posted.status, 'pending');
  assert.equal(read(sandbox, 'purchaseState.pendingSaved'), false);
  sandbox.renderOrders('all');
  const during = sandbox.document.getElementById('orders-list').innerHTML;
  assert.doesNotMatch(during, new RegExp(orderId));
  assert.match(during, /暂无订单/);

  api.releaseSave.resolve();
  await loggingIn;

  assert.equal(read(sandbox, 'purchaseState.pendingSaved'), true);
  assert.equal(api.posts(), 1);
  assert.equal(sandbox.localStorage.getItem('stellar_park_orders'), null);
  const mine = sandbox.getOrdersForCurrentUser();
  assert.equal(mine.length, 1);
  assert.equal(mine[0].id, orderId);
  assert.equal(mine[0].status, 'pending');
  sandbox.renderOrders('all');
  const after = sandbox.document.getElementById('orders-list').innerHTML;
  assert.match(after, new RegExp(orderId));
  assert.match(after, /待支付/);
  assert.equal(sandbox.document.getElementById('login-overlay').classList.contains('hidden'), true);
});

test('a 401 from the order API clears the stale login and retries the same save after re-login', async () => {
  const api = orderApi({ failFirst: true });
  const sandbox = loadApp(api.fetchImpl);
  sandbox.localStorage.setItem('stellar_park_access_token', 'stale-token');
  sandbox.localStorage.setItem('stellar_park_current_user', 'guest@park.test');
  sandbox.localStorage.setItem('stellar_park_session', JSON.stringify({ id: 'user-1', email: 'guest@park.test' }));
  sandbox.StellarCloud.cache.session = { id: 'user-1', email: 'guest@park.test' };
  armPurchase(sandbox);
  assert.equal(sandbox.isLoggedIn(), true);

  await sandbox.beginPendingOrderSave();

  const orderId = read(sandbox, 'purchaseState.pendingOrderId');
  assert.equal(api.posts(), 1);
  assert.equal(read(sandbox, 'purchaseState.pendingSaved'), false);
  assert.equal(sandbox.isLoggedIn(), false);
  assert.equal(sandbox.localStorage.getItem('stellar_park_access_token'), null);
  assert.equal(sandbox.localStorage.getItem('stellar_park_current_user'), null);
  assert.equal(sandbox.getOrdersForCurrentUser().some((order) => order.id === orderId), false);
  assert.equal(sandbox.document.getElementById('login-overlay').classList.contains('hidden'), false);
  assert.equal(sandbox.document.getElementById('purchase-save-alert').classList.contains('hidden'), true);

  fillLogin(sandbox);
  const loggingIn = sandbox.handleLogin();
  const posted = await api.saveStarted.promise;
  assert.equal(posted.id, orderId);
  assert.equal(read(sandbox, 'purchaseState.pendingSaved'), false);
  api.releaseSave.resolve();
  await loggingIn;

  assert.equal(read(sandbox, 'purchaseState.pendingSaved'), true);
  assert.equal(api.posts(), 2);
  const mine = sandbox.getOrdersForCurrentUser();
  assert.equal(mine.length, 1);
  assert.equal(mine[0].id, orderId);
  sandbox.renderOrders('all');
  assert.match(sandbox.document.getElementById('orders-list').innerHTML, new RegExp(orderId));
});

test('a network failure still does not count the order as saved', async () => {
  const sandbox = loadApp(async () => { throw new TypeError('Failed to fetch'); });
  sandbox.localStorage.setItem('stellar_park_access_token', 'token');
  sandbox.localStorage.setItem('stellar_park_current_user', 'guest@park.test');
  sandbox.StellarCloud.cache.session = { id: 'user-1', email: 'guest@park.test' };
  armPurchase(sandbox);

  await sandbox.beginPendingOrderSave();

  assert.equal(read(sandbox, 'purchaseState.pendingSaved'), false);
  assert.equal(sandbox.getOrdersForCurrentUser().length, 0);
  assert.equal(sandbox.localStorage.getItem('stellar_park_orders'), null);
  assert.equal(sandbox.isLoggedIn(), true);
  assert.equal(sandbox.document.getElementById('login-overlay').classList.contains('hidden'), true);
  assert.equal(sandbox.document.getElementById('purchase-save-alert').classList.contains('hidden'), false);
  assert.equal(sandbox.document.getElementById('pay-btn').textContent, '订单未保存');
});

test('a token that cannot be stored is not a successful login', async () => {
  const cloud = loadCloud(async (url) => {
    if (String(url).includes('/api/app-session')) {
      return jsonResponse(200, { user: { id: 'user-1', email: 'guest@park.test' } });
    }
    return jsonResponse(200, {});
  });
  cloud.localStorage.setItem('stellar_park_current_user', 'guest@park.test');
  const realSet = cloud.localStorage.setItem.bind(cloud.localStorage);
  cloud.localStorage.setItem = (key, value) => {
    if (key === 'stellar_park_access_token') throw new Error('QuotaExceededError');
    realSet(key, value);
  };

  let failed = null;
  try {
    await cloud.StellarCloud.applySessionToken({ accessToken: 'fresh-token' });
  } catch (err) {
    failed = err;
  }
  assert.ok(failed);
  assert.match(String(failed.message), /登录状态没有保存/);
  assert.equal(cloud.StellarCloud.getToken(), '');
  assert.equal(cloud.localStorage.getItem('stellar_park_access_token'), null);
  assert.equal(cloud.localStorage.getItem('stellar_park_current_user'), null);
  assert.equal(cloud.StellarCloud.cache.session, null);
});
