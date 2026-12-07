import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createClock } from './clock.js';
import { createContext } from './app.js';
import { loadConfig } from './config.js';
import { addDays, istDate, istInstant } from './time.js';
import { completeDelivery } from './services/delivery.js';
import { materialize, materializeDueDates } from './services/orders.js';
import { postTxn } from './services/wallet.js';

// Small deterministic random generator so every fresh seed produces the same history.
function mulberry32(seed) {
  let a = seed;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PRODUCTS = [
  ['Cow Milk', '500 ml', 6000, 'milk', 1],
  ['Cow Milk', '1 L', 11500, 'milk', 1],
  ['Buffalo Milk', '500 ml', 7000, 'milk', 1],
  ['Curd', '400 g', 4500, 'dairy', 0],
  ['Paneer', '200 g', 9000, 'dairy', 0],
  ['Desi Ghee', '500 ml', 35000, 'dairy', 0],
  ['Butter', '100 g', 5800, 'dairy', 0],
  ['Flavoured Milk (retired)', '200 ml', 3000, 'milk', 0, 0],
];

const AREAS = [
  ['Indiranagar', 12.9784, 77.6408, '560038'], ['Koramangala', 12.9352, 77.6245, '560034'],
  ['HSR Layout', 12.9116, 77.6474, '560102'], ['BTM Layout', 12.9166, 77.6101, '560076'],
  ['Jayanagar', 12.925, 77.5938, '560041'], ['JP Nagar', 12.9063, 77.5857, '560078'],
  ['Malleshwaram', 13.0035, 77.5646, '560003'], ['Whitefield', 12.9698, 77.75, '560066'],
  ['Marathahalli', 12.9569, 77.7011, '560037'], ['Banashankari', 12.9255, 77.5468, '560070'],
];

const NAMES = [
  'Anita Rao', 'Vikram Shetty', 'Meera Iyer', 'Rahul Menon', 'Divya Nair', 'Arjun Reddy', 'Kavya Gowda', 'Sanjay Kulkarni',
  'Pooja Hegde', 'Nikhil Joshi', 'Sneha Patil', 'Karthik Subramanian', 'Lakshmi Narayan', 'Rohit Bhat', 'Ayesha Khan',
  'Manoj Prabhu', 'Shruti Desai', 'Aditya Murthy', 'Neha Kapoor', 'Imran Sheikh',
];

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export function seedIfEmpty(ctx) {
  if (ctx.db.get('SELECT COUNT(*) AS n FROM users').n > 0) return false;
  runSeed(ctx);
  return true;
}

export function runSeed(ctx) {
  const { db, clock } = ctx;
  const rnd = mulberry32(2026);
  const realToday = istDate(Date.now());
  const historyStart = addDays(realToday, -7);
  const at = (date, hhmm) => clock.setTo(istInstant(date, hhmm));
  at(addDays(historyStart, -1), '12:00'); // everything below is "created" the day before the history starts

  db.tx(() => {
    for (const [name, unit, price, category, returnable, active = 1] of PRODUCTS) {
      db.run('INSERT INTO products (name, unit, price_paise, category, returnable, active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', name, unit, price, category, returnable, active, ctx.now());
    }
    const addUser = (phone, role, name, extra = {}) => db.run(
      'INSERT INTO users (phone, role, name, address, address_key, lat, lng, instructions, rider_id, route_seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      phone, role, name, extra.address ?? null, extra.address ? slug(extra.address) : null, extra.lat ?? null, extra.lng ?? null, extra.instructions ?? null, extra.rider_id ?? null, extra.route_seq ?? 0, ctx.now(),
    ).lastInsertRowid;

    addUser('9999999999', 'admin', 'Dairy Admin');
    const rider1 = Number(addUser('9100000001', 'rider', 'Ravi Kumar'));
    const rider2 = Number(addUser('9100000002', 'rider', 'Suresh Gowda'));

    const instructions = ['Ring the bell twice', 'Leave at the door', 'Hang the bag on the gate', 'Do not ring — baby sleeping, leave at door', 'Call on arrival', 'Leave with security guard'];
    // Customers 1-10 live in the south-east areas (rider 1), 11-20 elsewhere (rider 2).
    for (let i = 1; i <= 20; i += 1) {
      const rider = i <= 10 ? rider1 : rider2;
      const area = i <= 10 ? AREAS[(i - 1) % 4] : AREAS[4 + ((i - 11) % 6)];
      const flat = `Flat ${100 + i * 7}, ${['Sunrise', 'Green Park', 'Lakeview', 'Maple', 'Orchid'][i % 5]} Apartments, ${i + 2}th Main, ${area[0]}, Bengaluru ${area[3]}`;
      const id = Number(addUser(`90000000${String(i).padStart(2, '0')}`, 'consumer', NAMES[i - 1], {
        address: flat, lat: area[1] + (rnd() - 0.5) * 0.01, lng: area[2] + (rnd() - 0.5) * 0.01,
        instructions: instructions[i % instructions.length], rider_id: rider, route_seq: i <= 10 ? i : i - 10,
      }));
      const isNew = i >= 19; // two brand-new customers so the intro offer has real redemptions
      const start = isNew ? addDays(realToday, -3) : historyStart;
      const addSub = (productId, qty, frequency, weekdays = []) => db.run(
        'INSERT INTO subscriptions (user_id, product_id, qty, frequency, weekdays, start_date, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        id, productId, qty, frequency, JSON.stringify(weekdays), start, 'active', ctx.now(),
      );
      addSub(1 + (i % 3), 1 + (i % 2), i % 7 === 3 ? 'weekdays' : i % 9 === 4 ? 'alternate' : 'daily', i % 7 === 3 ? [1, 2, 3, 4, 5] : []);
      if (i % 2 === 0) addSub(4, 1, i % 4 === 0 ? 'alternate' : 'daily');
      if (i % 5 === 0) addSub(5, 1, 'weekdays', [6]);
      if (i % 7 === 0) addSub(7, 1, 'weekdays', [0, 3]);

      const topUp = i === 20 ? 20_000 : i === 19 ? 60_000 : 150_000 + (i % 4) * 50_000;
      db.run("INSERT INTO payments (user_id, razorpay_order_id, razorpay_payment_id, amount_paise, status, mode, created_at, paid_at) VALUES (?, ?, ?, ?, 'paid', 'mock', ?, ?)", id, `order_seed_${i}`, `pay_seed_${i}`, topUp, ctx.now(), ctx.now());
      postTxn(ctx, { userId: id, amount: topUp, type: 'recharge', key: `recharge:pay_seed_${i}`, description: 'Wallet recharge via Razorpay (test)', refType: 'payment', refId: `seed_${i}` });
    }

    // Offers
    const offerRow = (name, description, type, value, min, category, newOnly, limit, startOffset = -30) => db.run(
      `INSERT INTO offers (name, description, type, value, min_amount_paise, category, new_customers_only, start_date, end_date, usage_limit_per_customer, active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      name, description, type, value, min, category, newOnly, addDays(realToday, startOffset), addDays(realToday, 120), limit, ctx.now(),
    );
    offerRow('Welcome offer: milk at ₹1', 'New customers pay ₹1 per milk pack for their first 7 deliveries.', 'intro_price', 100, 0, 'milk', 1, 7, -3); // campaign launched 3 days ago, so only the two newest customers qualify
    offerRow('Recharge ₹2,000, get ₹100 free', 'Add ₹2,000 or more to your wallet and get ₹100 bonus credit.', 'recharge_bonus', 10_000, 200_000, null, 0, 3);
    offerRow('10% off dairy products', 'Curd, paneer, ghee and butter at 10% off, on your next 5 deliveries.', 'percent_off', 10, 0, 'dairy', 0, 5);

    // A couple of customers skip / go on holiday during the history.
    const sub = (userId) => db.get('SELECT id FROM subscriptions WHERE user_id = ? ORDER BY id LIMIT 1', userId);
    const customerId = (n) => db.get('SELECT id FROM users WHERE phone = ?', `90000000${String(n).padStart(2, '0')}`).id;
    db.run('INSERT INTO sub_skips (subscription_id, date, created_at) VALUES (?, ?, ?)', sub(customerId(3)).id, addDays(realToday, -3), ctx.now());
    db.run('INSERT INTO sub_pauses (subscription_id, from_date, to_date, created_at) VALUES (?, ?, ?, ?)', sub(customerId(7)).id, addDays(realToday, -5), addDays(realToday, -4), ctx.now());
  });

  // Seven days of real history, produced by the real delivery engine at the real (simulated) times.
  const riders = db.all("SELECT id FROM users WHERE role = 'rider' ORDER BY id").map((r) => r.id);
  for (let offset = -7; offset <= -1; offset += 1) {
    const date = addDays(realToday, offset);
    at(date, '04:30');
    materialize(ctx, date);
    riders.forEach((riderId, ri) => {
      const slowDay = ri === 1 && (offset === -5 || offset === -2); // rider 2 finishes late on two days
      const startMinutes = slowDay ? 6 * 60 + 30 : ri === 0 ? 5 * 60 + 20 : 5 * 60 + 40;
      const stops = db.all("SELECT * FROM deliveries WHERE date = ? AND rider_id = ? ORDER BY seq", date, riderId);
      stops.forEach((stop, idx) => {
        const minute = startMinutes + idx * 3;
        at(date, `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`);
        const fail = rnd() < 0.07;
        const lat = 12.9 + rnd() * 0.1;
        const lng = 77.55 + rnd() * 0.2;
        const returnable = db.get('SELECT COALESCE(SUM(qty), 0) AS n FROM delivery_items WHERE delivery_id = ? AND returnable = 1', stop.id).n;
        completeDelivery(ctx, {
          deliveryId: stop.id, riderId,
          outcome: fail ? 'not_delivered' : 'delivered',
          reason: fail ? ['customer_unavailable', 'gate_locked', 'address_not_found'][Math.floor(rnd() * 3)] : undefined,
          proof: fail ? undefined : { type: 'gps', lat, lng, gps_ms: ctx.now() },
          empties: rnd() < 0.7 ? returnable : 0,
        });
      });
    });
  }

  // A few open complaints for the admin queue.
  at(addDays(realToday, -1), '08:30');
  const c = (n) => db.get('SELECT id FROM users WHERE phone = ?', `90000000${String(n).padStart(2, '0')}`).id;
  db.run("INSERT INTO complaints (user_id, delivery_date, type, note, created_at) VALUES (?, ?, 'spoilt', 'Milk had turned sour this morning.', ?)", c(5), addDays(realToday, -1), ctx.now());
  db.run("INSERT INTO complaints (user_id, delivery_date, type, note, created_at) VALUES (?, ?, 'leaked', 'Bottle leaked inside the bag.', ?)", c(12), addDays(realToday, -2), ctx.now());

  clock.reset();
  materializeDueDates(ctx);
}

// `npm run seed` rebuilds the database from scratch.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const config = loadConfig();
  if (process.argv.includes('--reset')) {
    for (const f of [config.dbPath, `${config.dbPath}-wal`, `${config.dbPath}-shm`]) fs.rmSync(f, { force: true });
  }
  const ctx = createContext({ config, clock: createClock() });
  console.log(seedIfEmpty(ctx) ? 'Database seeded.' : 'Database already has data (use --reset to rebuild).');
}
