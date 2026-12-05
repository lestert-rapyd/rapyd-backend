import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/config.js';
import { validateEngine, ENGINE_LIMITS } from '../utils/engine-config.js';
import { engineEnv, engineStore } from '../handlers/config/engine.js';
import { KEY as TAGS_KEY } from '../handlers/config/tags.js';
import { useCleanEnv, fakeReq, fakeRes } from './_helpers.js';

const ADMIN = 'test-admin-token-0123456789';

/* In-memory Upstash stand-in — the commands handlers/config/*.js send. */
function fakeKv() {
  const db = new Map();
  const fetch = async (_url, init) => {
    const [cmd, key, ...args] = JSON.parse(init.body);
    let result = null;
    switch (cmd) {
      case 'GET': result = db.has(key) ? db.get(key) : null; break;
      case 'SET': {
        if (args.includes('NX') && db.has(key)) { result = null; break; }
        db.set(key, args[0]); result = 'OK'; break;
      }
      case 'DEL': result = db.delete(key) ? 1 : 0; break;
      case 'LPUSH': { const l = db.get(key) || []; l.unshift(args[0]); db.set(key, l); result = l.length; break; }
      case 'LTRIM': { const l = db.get(key) || []; db.set(key, l.slice(Number(args[0]), Number(args[1]) + 1)); result = 'OK'; break; }
      case 'LRANGE': { const l = db.get(key) || []; result = l.slice(Number(args[0]), Number(args[1]) + 1); break; }
      default: throw new Error(`fakeKv: unexpected ${cmd}`);
    }
    return { ok: true, json: async () => ({ result }) };
  };
  return { db, fetch };
}

const call = async (op, { method = 'GET', token, body } = {}) => {
  const res = fakeRes();
  await handler(fakeReq({ method, query: { op }, body, headers: token ? { 'x-paybridge-admin-token': token } : {} }), res);
  return res;
};

// The frontend registry's EXPECT / ASYNC shape (paybridge/js/tags/registry.js), plus one beat.
const PAY_LINKS = { 'data.id': 'payment', 'data.customer_token': 'customer' };
const GOOD = {
  calls: {
    pay: [{
      success: {
        criteria: [{ path: 'data.status', op: 'eq', value: 'CLO' }, { path: 'data.paid', op: 'eq', value: true }],
        sync: [{ type: 'PAYMENT_SUCCEEDED', links: PAY_LINKS, updates: 'Updates nothing' }, { type: 'PAYMENT_COMPLETED', links: PAY_LINKS, updates: 'P08 status · B01 order' }],
      },
      action: {
        criteria: [{ path: 'data.status', op: 'eq', value: 'ACT' }, { path: 'data.redirect_url', op: 'exists' }],
        sync: [{ type: 'PAYMENT_SUCCEEDED', links: PAY_LINKS }],
        async: 'pay-3ds',
      },
      failure: { criteria: [], sync: [{ type: 'PAYMENT_FAILED', links: PAY_LINKS, confirm: true }] },
    }],
    'ac-1': [
      { path: '/hosted/', label: 'Hosted page (redirect or card toolkit)', success: { criteria: [{ path: 'data.id', op: 'exists' }], sync: [], async: 'ac-hosted' } },
      { path: '/v1/payments', success: { criteria: [{ path: 'data.status', op: 'in', value: ['CLO', 'ACT'] }], sync: [], confirm: true } },
    ],
  },
  async: {
    'po-settle': { title: 'Payout settles', trigger: 'Rapyd completes (or fails) the payout', sync: [{ anyOf: ['PAYOUT_COMPLETED', 'PAYOUT_FAILED'], links: { 'data.id': 'payout' } }] },
  },
  beats: { 'U04:4': { call: 'pay', routes: { success: 'P08 · Payment confirmed', action: 'Rapyd 3DS · data.redirect_url', failure: 'P07 · error message' } } },
};
const clone = (o) => JSON.parse(JSON.stringify(o));
const withPay = (fn) => { const d = clone(GOOD); fn(d.calls.pay[0]); return d; };
const UNKNOWN_OP = withPay((p) => { p.success.criteria[0].op = 'regex'; });

describe('validateEngine', () => {
  test('accepts a registry-shaped doc and drops unknown properties', () => {
    const d = clone(GOOD);
    d.calls.pay[0].success.extra = 1;
    d.template = { amount: '@cart.total' };
    const v = validateEngine(d);
    assert.equal(v.ok, true, JSON.stringify(v.errors));
    assert.equal(v.doc.calls.pay[0].success.extra, undefined);
    assert.equal(v.doc.template, undefined, 'request templates are deferred');
    assert.deepEqual(v.doc.calls.pay[0].action.criteria, GOOD.calls.pay[0].action.criteria);
    assert.deepEqual(v.doc.beats['U04:4'], GOOD.beats['U04:4']);
    assert.deepEqual(v.doc.async['po-settle'].sync[0].anyOf, ['PAYOUT_COMPLETED', 'PAYOUT_FAILED']);
  });
  test('accepts an empty doc', () => {
    assert.deepEqual(validateEngine({}), { ok: true, doc: { calls: {}, async: {}, beats: {} } });
  });
  const bad = {
    'unknown op': UNKNOWN_OP,
    'between is a pill op, not a criteria op': withPay((p) => { p.success.criteria[0] = { path: 'data.amount', op: 'between', value: [1, 2] }; }),
    'bad field path': withPay((p) => { p.success.criteria[0].path = 'data..status'; }),
    'unknown outcome': withPay((p) => { p.pending = { criteria: [] }; }),
    'unknown link target': withPay((p) => { p.success.sync[0].links['data.id'] = 'secret'; }),
    'lower-case webhook type': withPay((p) => { p.success.sync[0].type = 'payment_completed'; }),
    'type and anyOf': withPay((p) => { p.success.sync[0].anyOf = ['PAYMENT_FAILED']; }),
    'in with no values': withPay((p) => { p.success.criteria[0] = { path: 'data.status', op: 'in', value: [] }; }),
    'object value': withPay((p) => { p.success.criteria[0].value = { a: 1 }; }),
    'control characters in a value': withPay((p) => { p.success.criteria[0].value = 'CL\u0000O'; }),
    'control characters in a route': (() => { const d = clone(GOOD); d.beats['U04:4'].routes.success = 'P08\u2028x'; return d; })(),
    'control characters in an async title': (() => { const d = clone(GOOD); d.async['po-settle'].title = 'a\nb'; return d; })(),
    'route too long': (() => { const d = clone(GOOD); d.beats['U04:4'].routes.success = 'x'.repeat(ENGINE_LIMITS.text + 1); return d; })(),
    'bad beat key': (() => { const d = clone(GOOD); d.beats['u04 beat 4'] = { routes: {} }; return d; })(),
    'bad call id': (() => { const d = clone(GOOD); d.calls['Pay Now'] = d.calls.pay; return d; })(),
    'variant without an outcome': (() => { const d = clone(GOOD); d.calls.pay = [{ path: '/v1/payments' }]; return d; })(),
    'too many criteria': withPay((p) => { p.success.criteria = Array.from({ length: ENGINE_LIMITS.criteria + 1 }, () => ({ path: 'data.id', op: 'exists' })); }),
    'too many webhooks': withPay((p) => { p.success.sync = Array.from({ length: ENGINE_LIMITS.webhooks + 1 }, () => ({ type: 'PAYMENT_COMPLETED', links: {} })); }),
    'not an object': 'doc',
  };
  for (const [name, doc] of Object.entries(bad)) {
    test(`rejects: ${name}`, () => assert.equal(validateEngine(doc).ok, false));
  }
  test('rejects an oversized doc', () => {
    const calls = {};
    for (let i = 0; i < 60; i++) {
      calls[`c${i}`] = [{ success: { criteria: Array.from({ length: 8 }, () => ({ path: 'data.status', op: 'eq', value: 'x'.repeat(99) })) } }];
    }
    const v = validateEngine({ calls });
    assert.equal(v.ok, false);
    assert.match(v.errors[0], /larger than/);
  });
});

describe('engineEnv — staging and prod never share a key', () => {
  test('maps Vercel env vars to an environment name', () => {
    assert.equal(engineEnv({ VERCEL_ENV: 'production', VERCEL_GIT_COMMIT_REF: 'main' }), 'production');
    assert.equal(engineEnv({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'staging' }), 'staging');
    assert.equal(engineEnv({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'feat/Engine_Config' }), 'feat-engine-config');
    assert.equal(engineEnv({ VERCEL_ENV: 'preview' }), 'preview');
    assert.equal(engineEnv({ VERCEL_ENV: 'staging' }), 'staging', 'a custom Vercel environment');
    assert.equal(engineEnv({ VERCEL_ENV: 'development' }), 'local');
    assert.equal(engineEnv({}), 'local');
  });
  test('only Vercel production gets the production key', () => {
    assert.equal(engineEnv({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'production' }), 'preview-production');
    assert.equal(engineStore({ VERCEL_ENV: 'production' }).key, 'cfg:engine:v1:production');
    assert.equal(engineStore({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'staging' }).key, 'cfg:engine:v1:staging');
    assert.notEqual(engineStore({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'staging' }).key, TAGS_KEY);
  });
});

describe('/api/config?op=engine', () => {
  useCleanEnv();
  let store;
  let realFetch;
  beforeEach(() => {
    store = fakeKv();
    realFetch = globalThis.fetch;
    globalThis.fetch = store.fetch;
    process.env.KV_REST_API_URL = 'https://kv.invalid';
    process.env.KV_REST_API_TOKEN = 'kv-token';
    process.env.PAYBRIDGE_ADMIN_TOKEN = ADMIN;
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_GIT_COMMIT_REF = 'staging';
  });
  afterEach(() => { globalThis.fetch = realFetch; });

  test('GET is public: version 0, configured, the env, no-store', async () => {
    const res = await call('engine');
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.version, 0);
    assert.equal(res.body.configured, true);
    assert.equal(res.body.env, 'staging');
    assert.deepEqual(res.body.calls, {});
    assert.equal(res.headers['cache-control'], 'no-store');
  });

  test('GET without KV → configured false', async () => {
    delete process.env.KV_REST_API_URL;
    assert.equal((await call('engine')).body.configured, false);
  });

  test('PUT without / with a wrong token → 401, nothing written', async () => {
    assert.equal((await call('engine', { method: 'PUT', body: { baseVersion: 0, ...GOOD } })).statusCode, 401);
    assert.equal((await call('engine', { method: 'PUT', token: 'wrong-token-but-long-enough', body: { baseVersion: 0, ...GOOD } })).statusCode, 401);
    assert.equal(store.db.size, 0);
  });

  test('PUT publishes to the staging key only; cfg:tags:v1 is untouched', async () => {
    store.db.set(TAGS_KEY, JSON.stringify({ version: 4, slots: {} }));
    const r1 = await call('engine', { method: 'PUT', token: ADMIN, body: { baseVersion: 0, ...GOOD, updatedBy: 'Lester', note: 'first' } });
    assert.equal(r1.statusCode, 200, JSON.stringify(r1.body));
    assert.equal(r1.body.version, 1);
    assert.equal(r1.body.env, 'staging');
    assert.ok(store.db.has('cfg:engine:v1:staging'));
    assert.equal(store.db.has('cfg:engine:v1:production'), false);
    assert.equal(store.db.get(TAGS_KEY), JSON.stringify({ version: 4, slots: {} }));
    assert.equal(store.db.has('cfg:engine:lock:staging'), false, 'lock released');
    const g = await call('engine');
    assert.equal(g.body.version, 1);
    assert.deepEqual(g.body.beats, GOOD.beats);
    // Prod reads its own (empty) key.
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_GIT_COMMIT_REF = 'main';
    const p = await call('engine');
    assert.equal(p.body.env, 'production');
    assert.equal(p.body.version, 0);
  });

  test('stale baseVersion → 409 VERSION_CONFLICT', async () => {
    await call('engine', { method: 'PUT', token: ADMIN, body: { baseVersion: 0, ...GOOD } });
    const res = await call('engine', { method: 'PUT', token: ADMIN, body: { baseVersion: 0, calls: {} } });
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.error, 'VERSION_CONFLICT');
    assert.equal(res.body.current.version, 1);
  });

  test('invalid doc → 400 INVALID_ENGINE_CONFIG', async () => {
    const res = await call('engine', { method: 'PUT', token: ADMIN, body: { baseVersion: 0, ...UNKNOWN_OP } });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'INVALID_ENGINE_CONFIG');
    assert.ok(res.body.errors.length);
  });

  test('history + rollback republish an old version as a new one', async () => {
    await call('engine', { method: 'PUT', token: ADMIN, body: { baseVersion: 0, ...GOOD } });
    await call('engine', { method: 'PUT', token: ADMIN, body: { baseVersion: 1 } });
    assert.equal((await call('engine-history')).statusCode, 401);
    const h = await call('engine-history', { token: ADMIN });
    assert.equal(h.statusCode, 200);
    assert.deepEqual(h.body.history.map((x) => x.version), [1]);
    assert.equal(h.body.history[0].calls, undefined, 'metadata only');
    const rb = await call('engine-rollback', { method: 'POST', token: ADMIN, body: { version: 1, baseVersion: 2 } });
    assert.equal(rb.statusCode, 200);
    assert.equal(rb.body.version, 3);
    assert.equal(rb.body.note, 'Rollback to v1');
    assert.deepEqual(rb.body.calls, (await call('engine')).body.calls);
    assert.equal((await call('engine-rollback', { method: 'POST', token: ADMIN, body: { version: 99, baseVersion: 3 } })).statusCode, 404);
  });
});
