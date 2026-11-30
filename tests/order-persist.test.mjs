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

function loadCloud(fetchImpl) {
  const sandbox = {
    console,
    localStorage: memoryStorage(),
    fetch: fetchImpl
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    fs.readFileSync(new URL('../assets/stellar-cloud.js', import.meta.url), 'utf8'),
    sandbox,
    { filename: 'stellar-cloud.js' }
  );
  return sandbox;
}

const demoOrder = {
  id: 'SP-DEMO-1',
  status: 'paid',
  email: 'stellar-park-demo@example.com',
  phone: 'stellar-park-demo@example.com',
  buyer: '演示',
  ticketName: '演示票'
};

test('a failed customer save is not treated as a stored order', async () => {
  const calls = [];
  const cloud = loadCloud(async (url, init) => {
    calls.push({ url: String(url), method: (init && init.method) || 'GET', keepalive: !!(init && init.keepalive) });
    if ((init && init.method) === 'POST') return jsonResponse(500, { message: '保存订单失败' });
    return jsonResponse(200, { orders: [demoOrder] });
  });
  cloud.localStorage.setItem('stellar_park_access_token', 'token');
  await assert.rejects(
    () => cloud.StellarCloud.upsert({ id: 'SP-NOON', status: 'paid', ticketName: '午间票' }),
    /保存订单失败/
  );
  const listed = await cloud.StellarCloud.fetchMyOrders();
  assert.equal(JSON.stringify(listed.orders.map((order) => order.id)), JSON.stringify(['SP-DEMO-1']));
  assert.equal(listed.orders.some((order) => order.id === 'SP-NOON'), false);
  assert.equal(calls.some((call) => call.method === 'POST' && call.keepalive), true);
});

test('a confirmed order survives a stale list and a later server copy wins', async () => {
  let releaseGet;
  let getStarted;
  const resetGate = () => {
    getStarted = deferred();
    releaseGet = deferred();
  };
  resetGate();
  let mode = 'stale-empty';
  const cloud = loadCloud(async (url, init) => {
    const method = (init && init.method) || 'GET';
    if (method === 'POST') {
      const order = JSON.parse(init.body);
      return jsonResponse(200, { order });
    }
    if (mode === 'hold-pending') {
      getStarted.resolve();
      await releaseGet.promise;
      return jsonResponse(200, { orders: [{ id: 'SP-1', status: 'pending', ticketId: 'single' }, demoOrder] });
    }
    if (mode === 'server-refunded') {
      return jsonResponse(200, { orders: [{ id: 'SP-NOON', status: 'refunded', ticketName: '午间票' }, demoOrder] });
    }
    return jsonResponse(200, { orders: [demoOrder] });
  });
  cloud.localStorage.setItem('stellar_park_access_token', 'token');

  await cloud.StellarCloud.upsert({ id: 'SP-NOON', status: 'paid', ticketId: 'single', ticketName: '午间票' });
  const stale = await cloud.StellarCloud.fetchMyOrders();
  assert.equal(JSON.stringify(stale.orders.map((order) => order.id).sort()), JSON.stringify(['SP-DEMO-1', 'SP-NOON']));
  assert.equal(stale.orders.find((order) => order.id === 'SP-NOON').status, 'paid');

  mode = 'server-refunded';
  const refunded = await cloud.StellarCloud.fetchMyOrders();
  assert.equal(refunded.orders.find((order) => order.id === 'SP-NOON').status, 'refunded');
  assert.equal(refunded.orders.some((order) => order.id === 'SP-DEMO-1'), true);

  mode = 'hold-pending';
  const fetching = cloud.StellarCloud.fetchMyOrders();
  await getStarted.promise;
  await cloud.StellarCloud.upsert({ id: 'SP-1', status: 'paid', ticketId: 'single', ticketName: '日间票' });
  releaseGet.resolve();
  const merged = await fetching;
  assert.equal(merged.orders.find((order) => order.id === 'SP-1').status, 'paid');
  assert.equal(merged.orders.some((order) => order.id === 'SP-DEMO-1'), true);

  cloud.StellarCloud.logout();
  mode = 'stale-empty';
  const afterLogout = await cloud.StellarCloud.fetchMyOrders();
  assert.equal(JSON.stringify(afterLogout.orders.map((order) => order.id)), JSON.stringify(['SP-DEMO-1']));
});

test('customer checkout waits for the server before announcing success', () => {
  const html = fs.readFileSync(new URL('../pages/app-v2.html', import.meta.url), 'utf8');
  assert.match(html, /async function commitCustomerOrder/);
  assert.match(html, /async function savePaidPurchase/);
  assert.doesNotMatch(html, /StellarCloud\.upsert\([^)]*\)\.catch/);
  assert.doesNotMatch(html, /cache\.orders = orders\.slice\(\)/);
  const paid = html.slice(html.indexOf('async function savePaidPurchase'), html.indexOf('function processPayment'));
  const awaitAt = paid.indexOf('await commitCustomerOrder');
  const successAt = paid.indexOf('finishPurchaseSuccess');
  assert.ok(awaitAt >= 0 && successAt > awaitAt);
  assert.doesNotMatch(html.slice(html.indexOf('function processPayment'), html.indexOf('// ==================== 订单渲染')), /finishPurchaseSuccess|showLoginToast\('支付成功/);
  assert.match(html, /id="purchase-save-alert"/);
  assert.match(html, /id="order-save-failure"/);
  assert.match(html, /重试保存/);
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
