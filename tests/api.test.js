import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { addDays } from '../src/time.js';
import { materialize } from '../src/services/orders.js';
import { D, makeWorld } from './helpers.js';

const D1 = addDays(D, 1);

async function boot(w) {
  const server = createApp(w.ctx).listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, path, { token, body } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* csv */ }
    return { status: res.status, json, text };
  };
  const login = async (phone) => (await call('POST', '/auth/login', { body: { phone, otp: '123456' } })).json.token;
  return { call, login, close: () => server.close() };
}

test('auth: mock OTP, new numbers become customers, wrong OTP refused', async () => {
  const w = makeWorld();
  const api = await boot(w);
  try {
    assert.equal((await api.call('POST', '/auth/login', { body: { phone: '9000000001', otp: '000000' } })).status, 401);
    const ok = await api.call('POST', '/auth/login', { body: { phone: '9000000001', otp: '123456' } });
    assert.equal(ok.json.user.role, 'consumer');
    const fresh = await api.call('POST', '/auth/login', { body: { phone: '9123456789', otp: '123456' } });
    assert.equal(fresh.json.user.role, 'consumer');
    assert.equal((await api.call('POST', '/auth/login', { body: { phone: '12', otp: '123456' } })).status, 400);
  } finally { api.close(); }
});

test('roles: each role can only reach its own endpoints', async () => {
  const w = makeWorld();
  const api = await boot(w);
  try {
    const consumer = await api.login('9000000001');
    const rider = await api.login('9100000001');
    const admin = await api.login('9999999999');
    assert.equal((await api.call('GET', '/consumer/me')).status, 401);
    assert.equal((await api.call('GET', '/admin/products', { token: consumer })).status, 403);
    assert.equal((await api.call('GET', '/rider/route', { token: consumer })).status, 403);
    assert.equal((await api.call('GET', '/consumer/me', { token: rider })).status, 403);
    assert.equal((await api.call('GET', '/admin/products', { token: admin })).status, 200);
  } finally { api.close(); }
});

test('end to end: consumer skips -> rider route and admin demand follow; after cutoff the API says it is locked', async () => {
  const w = makeWorld();
  const aliceSub = w.subscribe(w.ids.alice, w.ids.milk, 2, D);
  w.subscribe(w.ids.bob, w.ids.milk, 1, D);
  w.at(D, '19:00');
  const api = await boot(w);
  try {
    const alice = await api.login('9000000001');
    const admin = await api.login('9999999999');
    const rider = await api.login('9100000001');

    assert.equal((await api.call('GET', `/admin/demand?date=${D1}`, { token: admin })).json.rows[0].qty, 3);
    const skip = await api.call('POST', `/consumer/subscriptions/${aliceSub}/skip`, { token: alice, body: { date: D1 } });
    assert.equal(skip.status, 200);
    const demand = (await api.call('GET', `/admin/demand?date=${D1}`, { token: admin })).json;
    assert.equal(demand.rows[0].qty, 1);
    assert.equal(demand.locked, false);

    w.at(D, '20:05');
    const late = await api.call('POST', `/consumer/subscriptions/${aliceSub}/skip`, { token: alice, body: { date: addDays(D, 2) } });
    assert.equal(late.status, 200); // the day after tomorrow is still open
    const locked = await api.call('POST', `/consumer/subscriptions/${aliceSub}/skip`, { token: alice, body: { date: D1 } });
    assert.equal(locked.status, 409);
    assert.equal(locked.json.error.code, 'ORDER_LOCKED');
    assert.equal(locked.json.error.earliest_editable_date, addDays(D, 2));
    const csv = await api.call('GET', `/admin/demand?date=${D1}&format=csv`, { token: admin });
    assert.match(csv.text, /Product,Unit,Quantity\n"Cow Milk","500 ml",1/);
    assert.equal((await api.call('GET', `/admin/demand?date=${D1}`, { token: admin })).json.locked, true);

    w.at(D1, '05:30');
    const route = (await api.call('GET', '/rider/route', { token: rider })).json;
    assert.equal(route.stops.length, 1);
    assert.equal(route.stops[0].customer.name, 'Bob');
    assert.ok(route.time_anchor);
  } finally { api.close(); }
});

test('end to end: rider delivers over the sync API, the wallet is charged once, admin status updates', async () => {
  const w = makeWorld();
  w.fund(w.ids.bob, 100_000);
  w.subscribe(w.ids.bob, w.ids.milk, 1, D);
  w.at(D1, '05:30');
  materialize(w.ctx, D1);
  const api = await boot(w);
  try {
    const rider = await api.login('9100000001');
    const admin = await api.login('9999999999');
    const bob = await api.login('9000000002');
    const route = (await api.call('GET', '/rider/route', { token: rider })).json;
    const stop = route.stops[0];
    const action = { client_action_id: 'act-1', delivery_id: stop.delivery_id, outcome: 'delivered', proof: { type: 'gps', lat: 12.9, lng: 77.6, gps_ms: w.ctx.now() }, empties_collected: 1 };

    const first = await api.call('POST', '/rider/sync', { token: rider, body: { actions: [action] } });
    assert.equal(first.json.results[0].status, 'applied');
    const again = await api.call('POST', '/rider/sync', { token: rider, body: { actions: [action] } });
    assert.equal(again.json.results[0].status, 'duplicate');

    const wallet = (await api.call('GET', '/consumer/wallet', { token: bob })).json;
    assert.equal(wallet.balance_paise, 100_000 - 6000);
    assert.equal(wallet.transactions.filter((t) => t.type === 'delivery').length, 1);
    const status = (await api.call('GET', `/admin/status?date=${D1}`, { token: admin })).json;
    assert.deepEqual([status.totals.delivered, status.totals.pending], [1, 0]);
    const me = (await api.call('GET', '/consumer/me', { token: bob })).json;
    assert.equal(me.streak, 1);
    assert.equal(me.bottles_due, 0); // 1 delivered, 1 empty collected
    const cal = (await api.call('GET', `/consumer/calendar?month=${D1.slice(0, 7)}`, { token: bob })).json.days;
    assert.equal(cal.find((d) => d.date === D1).status, 'delivered');
    const notifs = (await api.call('GET', '/consumer/notifications', { token: bob })).json.notifications;
    assert.ok(notifs.some((n) => n.type === 'delivered'));
  } finally { api.close(); }
});

test('settings: admin can change the cutoff and lockout, and the change takes effect immediately', async () => {
  const w = makeWorld();
  const sub = w.subscribe(w.ids.alice, w.ids.milk, 1, D);
  w.at(D, '19:00');
  const api = await boot(w);
  try {
    const admin = await api.login('9999999999');
    const alice = await api.login('9000000001');
    assert.equal((await api.call('PUT', '/admin/settings', { token: admin, body: { cutoffTime: '25:00' } })).status, 400);
    assert.equal((await api.call('PUT', '/admin/settings', { token: admin, body: { cutoffTime: '18:00', lockoutTime: '08:30' } })).status, 200);
    const locked = await api.call('POST', `/consumer/subscriptions/${sub}/skip`, { token: alice, body: { date: D1 } });
    assert.equal(locked.status, 409); // 19:00 is after the new 18:00 cutoff
  } finally { api.close(); }
});

test('admin: products, customers, wallet adjustment (reason required), rider assignment', async () => {
  const w = makeWorld();
  const api = await boot(w);
  try {
    const admin = await api.login('9999999999');
    const created = await api.call('POST', '/admin/products', { token: admin, body: { name: 'Ghee', unit: '500 ml', price_paise: 35000, category: 'dairy' } });
    assert.equal(created.status, 201);
    const patched = await api.call('PATCH', `/admin/products/${created.json.id}`, { token: admin, body: { active: false, price_paise: 36000 } });
    assert.equal(patched.json.active, false);
    assert.equal(patched.json.price_paise, 36000);

    const noReason = await api.call('POST', `/admin/customers/${w.ids.alice}/wallet`, { token: admin, body: { type: 'credit', amount_paise: 1000, reason: '' } });
    assert.equal(noReason.status, 400);
    const ok = await api.call('POST', `/admin/customers/${w.ids.alice}/wallet`, { token: admin, body: { type: 'credit', amount_paise: 1000, reason: 'Late delivery goodwill', key: 'k1' } });
    assert.equal(ok.json.balance_paise, 1000);
    const customers = (await api.call('GET', '/admin/customers', { token: admin })).json.customers;
    assert.equal(customers.find((c) => c.id === w.ids.alice).balance_paise, 1000);

    const newRider = await api.call('POST', '/admin/riders', { token: admin, body: { name: 'New Rider', phone: '9100000009' } });
    assert.equal(newRider.status, 201);
    assert.equal((await api.call('PUT', `/admin/riders/${newRider.json.id}/route`, { token: admin, body: { customer_ids: [w.ids.bob, w.ids.alice] } })).status, 200);
    const after = (await api.call('GET', '/admin/customers', { token: admin })).json.customers;
    assert.equal(after.find((c) => c.id === w.ids.bob).route_seq, 1);
    assert.equal(after.find((c) => c.id === w.ids.alice).rider_id, newRider.json.id);
  } finally { api.close(); }
});

test('admin offers: create, switch off, and see usage stats', async () => {
  const w = makeWorld();
  w.fund(w.ids.alice, 50_000);
  w.subscribe(w.ids.alice, w.ids.milk, 1, D1);
  const api = await boot(w);
  try {
    const admin = await api.login('9999999999');
    const bad = await api.call('POST', '/admin/offers', { token: admin, body: { name: 'x', type: 'percent_off', value: 150, start_date: '2026-03-01', end_date: '2026-03-31', usage_limit_per_customer: 1 } });
    assert.equal(bad.status, 400);
    const made = await api.call('POST', '/admin/offers', { token: admin, body: { name: '20% off milk', type: 'percent_off', value: 20, category: 'milk', start_date: '2026-03-01', end_date: '2026-03-31', usage_limit_per_customer: 3 } });
    assert.equal(made.status, 201);
    w.at(D1, '06:00');
    materialize(w.ctx, D1);
    const rider = await api.login('9100000001');
    const stop = (await api.call('GET', '/rider/route', { token: rider })).json.stops[0];
    await api.call('POST', '/rider/sync', { token: rider, body: { actions: [{ client_action_id: 'o1', delivery_id: stop.delivery_id, outcome: 'delivered', proof: { type: 'gps', lat: 1, lng: 1, gps_ms: w.ctx.now() } }] } });
    const stats = (await api.call('GET', '/admin/offers', { token: admin })).json.offers.find((o) => o.id === made.json.id);
    assert.deepEqual([stats.customers, stats.redemptions, stats.total_discount_paise], [1, 1, 1200]);
    const off = await api.call('PATCH', `/admin/offers/${made.json.id}`, { token: admin, body: { active: false } });
    assert.equal(off.json.active, 0);
  } finally { api.close(); }
});
