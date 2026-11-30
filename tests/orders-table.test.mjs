import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { handleApi } from '../lib/park-api.mjs';

const MISSING = {
  code: '42P01',
  details: null,
  hint: null,
  message: 'relation "p_ce3e003dc4bb42289b6cf8e937e12fb9_app.park_orders" does not exist'
};

const DEMO_ROW = {
  order_no: 'SP-DEMO-1',
  user_id: '9e051e68-fa81-4d47-8147-d5ca574fac7e',
  email: 'stellar-park-demo@example.com',
  buyer: '演示游客',
  status: 'paid',
  kind: 'ticket',
  payload: {
    id: 'SP-DEMO-1',
    qty: 1,
    buyer: '演示游客',
    email: 'stellar-park-demo@example.com',
    phone: 'stellar-park-demo@example.com',
    total: 399,
    status: 'paid',
    userId: '9e051e68-fa81-4d47-8147-d5ca574fac7e',
    ticketId: 'single',
    createdAt: '2026-11-06T03:10:00.000Z',
    ticketName: '成人单次入园票'
  }
};

function mockResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function callApi(method, pathname, body) {
  const res = {
    status: 0,
    body: '',
    writeHead(status) { this.status = status; },
    end(payload) { this.body = payload; }
  };
  await handleApi(
    { method, headers: {}, body },
    res,
    new URL('http://127.0.0.1' + pathname)
  );
  return res;
}

function queryOf(href) {
  return new URL(href).searchParams;
}

async function withFetch(handler, fn) {
  const previousKey = process.env.VECTOREE_API_KEY;
  process.env.VECTOREE_API_KEY = 'test-key-not-a-secret';
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    const method = (init && init.method) || 'GET';
    const body = init && init.body ? JSON.parse(init.body) : null;
    const call = {
      href,
      method,
      body,
      authorization: init && init.headers && init.headers.Authorization
    };
    calls.push(call);
    return handler(call, calls);
  };
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousKey == null) delete process.env.VECTOREE_API_KEY;
    else process.env.VECTOREE_API_KEY = previousKey;
  }
}

function assertProjectKey(calls) {
  for (const call of calls) {
    assert.equal(call.authorization, 'Bearer test-key-not-a-secret');
  }
  assert.equal(calls.some((call) => /api\/auth\/users/.test(call.href) && call.method !== 'GET'), false);
}

describe('park_orders recovery', { concurrency: false }, () => {

test('a missing park_orders table is created, seeded once, and the list is retried', async () => {
  let created = false;
  await withFetch((call) => {
    const { href, method, body } = call;
    if (method === 'POST' && href.includes('/api/database/tables')) {
      assert.equal(body.tableName, 'park_orders');
      assert.equal(body.rlsEnabled, false);
      assert.deepEqual(body.columns, [
        { columnName: 'user_id', type: 'uuid', isNullable: false, isUnique: false },
        { columnName: 'order_no', type: 'string', isNullable: false, isUnique: true },
        { columnName: 'kind', type: 'string', isNullable: false, isUnique: false },
        { columnName: 'status', type: 'string', isNullable: false, isUnique: false },
        { columnName: 'email', type: 'string', isNullable: true, isUnique: false },
        { columnName: 'buyer', type: 'string', isNullable: true, isUnique: false },
        { columnName: 'payload', type: 'json', isNullable: true, isUnique: false }
      ]);
      created = true;
      return mockResponse(201, { message: 'table created successfully', tableName: 'park_orders' });
    }
    if (method === 'GET' && href.includes('/api/database/records/park_orders')) {
      if (!created) return mockResponse(404, MISSING);
      const query = queryOf(href);
      if (query.get('limit') === '1' && !query.get('order_no')) return mockResponse(200, []);
      if (query.get('limit') === '1000') return mockResponse(200, [DEMO_ROW]);
      return mockResponse(404, MISSING);
    }
    if (method === 'POST' && href.includes('/api/database/records/park_orders')) {
      assert.deepEqual(body, [DEMO_ROW]);
      return mockResponse(201, body);
    }
    return mockResponse(500, { message: 'unexpected ' + method + ' ' + href });
  }, async (calls) => {
    const orders = await callApi('GET', '/api/park/admin/orders');
    assert.equal(orders.status, 200);
    const listed = JSON.parse(orders.body).orders;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, 'SP-DEMO-1');
    assert.equal(listed[0].buyer, '演示游客');
    assert.equal(listed[0].ticketName, '成人单次入园票');
    assert.equal(listed[0].total, 399);
    assert.equal(listed[0].status, 'paid');
    assert.equal(listed[0].email, 'stellar-park-demo@example.com');
    assert.equal(listed[0].userId, '9e051e68-fa81-4d47-8147-d5ca574fac7e');
    assert.equal(calls.filter((call) => call.method === 'POST' && call.href.includes('/api/database/tables')).length, 1);
    assert.equal(calls.filter((call) => call.method === 'POST' && call.href.includes('/api/database/records/park_orders')).length, 1);
    assertProjectKey(calls);
  });
});

test('relation-missing text without a code still rebuilds the table', async () => {
  let created = false;
  await withFetch((call) => {
    const { href, method } = call;
    if (method === 'POST' && href.includes('/api/database/tables')) {
      created = true;
      return mockResponse(201, { tableName: 'park_orders' });
    }
    if (method === 'GET' && href.includes('/api/database/records/park_orders')) {
      if (!created) {
        return mockResponse(404, { message: 'relation "app.park_orders" does not exist' });
      }
      if (queryOf(href).get('limit') === '1') return mockResponse(200, []);
      return mockResponse(200, [DEMO_ROW]);
    }
    if (method === 'POST' && href.includes('/api/database/records/park_orders')) return mockResponse(201, [{}]);
    return mockResponse(500, { message: 'unexpected' });
  }, async () => {
    const orders = await callApi('GET', '/api/park/admin/orders');
    assert.equal(orders.status, 200);
    assert.equal(created, true);
    assert.equal(JSON.parse(orders.body).orders[0].id, 'SP-DEMO-1');
  });
});

test('an unrelated 404 does not create a table', async () => {
  await withFetch((call) => {
    if (call.href.includes('/api/database/records/park_orders')) {
      return mockResponse(404, { error: 'TABLE_NOT_FOUND', message: 'table not found', statusCode: 404 });
    }
    return mockResponse(500, { message: 'unexpected ' + call.method + ' ' + call.href });
  }, async (calls) => {
    const orders = await callApi('GET', '/api/park/admin/orders');
    assert.equal(orders.status, 404);
    assert.equal(calls.some((call) => call.href.includes('/api/database/tables')), false);
    assert.equal(calls.some((call) => call.method === 'POST'), false);
  });
});

test('a table that already exists is not seeded again', async () => {
  let reads = 0;
  await withFetch((call) => {
    const { href, method } = call;
    if (method === 'POST' && href.includes('/api/database/tables')) {
      return mockResponse(400, { error: 'DATABASE_DUPLICATE', message: 'table park_orders already exists', statusCode: 400 });
    }
    if (method === 'GET' && href.includes('/api/database/records/park_orders')) {
      reads += 1;
      if (reads === 1) return mockResponse(404, MISSING);
      return mockResponse(200, []);
    }
    return mockResponse(500, { message: 'unexpected ' + method });
  }, async (calls) => {
    const orders = await callApi('GET', '/api/park/admin/orders');
    assert.equal(orders.status, 200);
    assert.deepEqual(JSON.parse(orders.body).orders, []);
    assert.equal(calls.some((call) => call.method === 'POST' && call.href.includes('/api/database/records/park_orders')), false);
  });
});

test('a newly created table that already has rows is left alone', async () => {
  const other = {
    order_no: 'SP-KEEP',
    user_id: 'user-1',
    email: 'guest@park.test',
    buyer: '游客',
    status: 'paid',
    kind: 'ticket',
    payload: { id: 'SP-KEEP', status: 'paid', buyer: '游客', ticketName: '日间票' }
  };
  let created = false;
  await withFetch((call) => {
    const { href, method } = call;
    if (method === 'POST' && href.includes('/api/database/tables')) {
      created = true;
      return mockResponse(201, { tableName: 'park_orders' });
    }
    if (method === 'GET' && href.includes('/api/database/records/park_orders')) {
      if (!created) return mockResponse(404, MISSING);
      return mockResponse(200, [other]);
    }
    return mockResponse(500, { message: 'unexpected ' + method });
  }, async (calls) => {
    const orders = await callApi('GET', '/api/park/admin/orders');
    assert.equal(orders.status, 200);
    assert.equal(JSON.parse(orders.body).orders[0].id, 'SP-KEEP');
    assert.equal(calls.some((call) => call.method === 'POST' && call.href.includes('/api/database/records/park_orders')), false);
  });
});

test('saving an order recreates the table and then writes the new row', async () => {
  let created = false;
  await withFetch((call) => {
    const { href, method, body } = call;
    if (method === 'POST' && href.includes('/api/database/tables')) {
      created = true;
      return mockResponse(201, { tableName: 'park_orders' });
    }
    if (method === 'GET' && href.includes('/api/database/records/park_orders')) {
      if (!created) return mockResponse(404, MISSING);
      if (!queryOf(href).get('order_no')) return mockResponse(200, []);
      return mockResponse(200, []);
    }
    if (method === 'POST' && href.includes('/api/database/records/park_orders')) {
      return mockResponse(201, body);
    }
    return mockResponse(500, { message: 'unexpected ' + method + ' ' + href });
  }, async (calls) => {
    const saved = await callApi('POST', '/api/park/admin/orders', JSON.stringify({
      id: 'SP-NEW',
      userId: 'user-9',
      email: 'guest@park.test',
      buyer: '新游客',
      status: 'paid',
      ticketId: 'single',
      ticketName: '成人单次入园票',
      total: 399
    }));
    assert.equal(saved.status, 200);
    const writes = calls.filter((call) => call.method === 'POST' && call.href.includes('/api/database/records/park_orders'));
    assert.equal(writes.length, 2);
    assert.equal(writes[0].body[0].order_no, 'SP-DEMO-1');
    assert.equal(writes[1].body[0].order_no, 'SP-NEW');
    assert.equal(writes[1].body[0].user_id, 'user-9');
    assert.equal(writes[1].body[0].status, 'paid');
    assertProjectKey(calls);
  });
});

test('create failure is returned and the missing table is not reported as an empty list', async () => {
  await withFetch((call) => {
    if (call.method === 'POST' && call.href.includes('/api/database/tables')) {
      return mockResponse(403, { error: 'FORBIDDEN', message: 'database scope required' });
    }
    if (call.method === 'GET' && call.href.includes('/api/database/records/park_orders')) {
      return mockResponse(404, MISSING);
    }
    return mockResponse(500, { message: 'unexpected' });
  }, async (calls) => {
    const orders = await callApi('GET', '/api/park/admin/orders');
    assert.equal(orders.status, 403);
    assert.match(orders.body, /database scope required/);
    assert.equal(calls.filter((call) => call.href.includes('/api/database/tables')).length, 1);
  });
});

});
