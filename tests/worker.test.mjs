import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../dist/worker.js';
import { createMock, FakeKV, makeForecast, makeForecastMulti, defaultTou } from './mock.mjs';

const T = worker.__test;
const ENV = { DEYE_APP_ID: 'a', DEYE_APP_SECRET: 's', DEYE_EMAIL: 'x@y.z', DEYE_PASSWORD: 'p', APP_PASSWORD: 'correct horse', POLL_MS: 0, RETRY_MS: 0, DEVICE_RETRY_MS: 0, TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1' };
// พฤหัสบดี 19 พ.ย. 2569 เวลา 21:30 น. → แผนของวันศุกร์
const EVENING = Date.parse('2026-11-19T14:30:00Z');
const MORNING = Date.parse('2026-11-19T22:00:00Z'); // ศุกร์ 05:00 น.
const FRI_EVE_FOR_SAT = Date.parse('2026-11-20T14:30:00Z');
const RETRY = Date.parse('2026-11-19T16:30:00Z'); // พฤหัสบดี 23:30 น.

async function setup(opts = {}, cfg = { mode: 'auto' }) {
  const mock = createMock({ startDate: '2026-11-19', ...opts });
  globalThis.fetch = mock.handle;
  const env = { ...ENV, KV: new FakeKV() };
  await env.KV.put('config', JSON.stringify(cfg));
  return { mock, env };
}
const lastLog = async (env) => (await env.KV.get('log', 'json'))[0];
async function login(env) {
  const r = await worker.fetch(post('/api/login', { password: 'correct horse' }), env);
  return r.headers.get('set-cookie').split(';')[0];
}
const req = (path, init = {}) => new Request('https://app.test' + path, init);
const post = (path, body, headers = {}) => req(path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-requested-with': 'deye-planner', origin: 'https://app.test', ...headers } });

test('ค่าไฟรวม Ft และ VAT ตรงกับที่คำนวณมือ', () => {
  const c = T.DEFAULT_CONFIG;
  assert.equal(T.peakPrice(c).toFixed(4), ((5.7982 + 0.1623) * 1.07).toFixed(4));
  assert.equal(T.offPeakPrice(c).toFixed(4), ((2.6369 + 0.1623) * 1.07).toFixed(4));
});

test('แสงแดดของชั่วโมง h ใช้ค่าที่ป้ายเวลา h+1 ตามนิยาม Open-Meteo', () => {
  const raw = makeForecast('2026-11-20', 1, 2);
  raw.hourly.global_tilted_irradiance.fill(0);
  raw.hourly.global_tilted_irradiance[11] = 1000; // ป้าย 11:00 = เฉลี่ยช่วง 10:00–11:00
  const d = T.parseForecast(raw, T.DEFAULT_CONFIG)[0];
  assert.ok(d.pv[10] > 7); assert.equal(d.pv[11], 0); assert.equal(d.pv[9], 0);
});

test('จำลองแบตตรงกับการคำนวณมือ', () => {
  const c = T.sanitizeConfig({ capacityKwh: 10, roundTrip: 1, floorSoc: 20, minTarget: 20, dayLoadKw: 1, eveningLoadKw: 1 });
  const none = { pv: Array(24).fill(0) };
  // เริ่ม 50% มีไฟใช้ได้ 3 kWh โหลด 13 kWh จึงต้องซื้อ 10 kWh และจบที่ 20%
  const a = T.simulate(50, none, c);
  assert.ok(Math.abs(a.importKwh - 10) < 1e-9); assert.ok(Math.abs(a.endSoc - 20) < 1e-9);
  // แผงผลิต 3 kW ตลอดช่วง Peak: เหลือ 2 kW ต่อชั่วโมง ชาร์จได้ 5 kWh จนเต็ม ที่เหลือ 21 kWh สูญเปล่า
  const b = T.simulate(50, { pv: Array(24).fill(3) }, c);
  assert.equal(b.importKwh, 0); assert.ok(Math.abs(b.endSoc - 100) < 1e-9); assert.ok(Math.abs(b.curtailedKwh - 21) < 1e-9);
});

test('วันเมฆมากได้เป้าสูงกว่าวันแดดดีเมื่อโหลดเท่ากัน', () => {
  const c = T.sanitizeConfig({ dayLoadKw: 1.5, eveningLoadKw: 2.5 });
  const plan = (k) => T.computePlan(T.parseForecast(makeForecast('2026-11-20', k, 2), c)[0], c, 30);
  const cloudy = plan(0.12), sunny = plan(0.95);
  assert.ok(cloudy.target > sunny.target, `${cloudy.target} > ${sunny.target}`);
  assert.ok(cloudy.target >= c.minTarget && cloudy.target <= c.maxTarget);
  assert.equal(sunny.target, c.minTarget);
});

test('เป้าที่เลือกต้องมีค่าใช้จ่ายคาดหมายไม่แพ้เป้าตายตัวเกิน 1 บาท', () => {
  const c = T.sanitizeConfig({ dayLoadKw: 1.2, eveningLoadKw: 2 });
  for (const k of [0.1, 0.25, 0.4, 0.6, 0.8, 1]) {
    const p = T.computePlan(T.parseForecast(makeForecast('2026-11-20', k, 2), c)[0], c, 35);
    assert.ok(p.savingBaht >= -1.01, `k=${k} saving=${p.savingBaht}`); // ยอมแพงกว่าได้ไม่เกิน 1 บาทเพื่อให้แดดชาร์จก่อน
  }
});

test('วันเสาร์และวันหยุดใช้เป้าต่ำสุด ไม่ซื้อไฟเก็บ', () => {
  const c = T.sanitizeConfig({ holidays: ['2026-11-25'] });
  assert.equal(T.isOffPeakDay('2026-11-21', c), true);
  assert.equal(T.isOffPeakDay('2026-11-22', c), true);
  assert.equal(T.isOffPeakDay('2026-11-23', c), false);
  assert.equal(T.isOffPeakDay('2026-11-25', c), true);
  assert.equal(T.isOffPeakDay('2026-12-10', c), true);
  assert.equal(T.isOffPeakDay('2027-05-04', c), true);
  const p = T.computePlan(T.parseForecast(makeForecast('2026-11-21', 0.1, 2), c)[0], c, 25);
  assert.equal(p.target, c.minTarget); assert.equal(p.offPeakDay, true);
});

test('การตั้งค่าที่ผิดขอบเขตถูกจำกัดไว้', () => {
  const c = T.sanitizeConfig({ floorSoc: 1, minTarget: 2, maxTarget: 500, kwp: 'abc', mode: 'hack', holidays: ['bad', '2027-01-02'] });
  assert.equal(c.floorSoc, 20); assert.equal(c.minTarget, 20); assert.equal(c.maxTarget, 100);
  assert.equal(c.kwp, T.DEFAULT_CONFIG.kwp); assert.equal(c.mode, 'observe'); assert.deepEqual(c.holidays, ['2027-01-02']);
});

test('prepareTou แก้เฉพาะ SOC แถวที่เปิด Grid Charge', () => {
  const src = defaultTou(75), r = T.prepareTou(src, 90, T.DEFAULT_CONFIG);
  assert.equal(r.current, 75); assert.equal(r.items[0].soc, 90); assert.equal(r.items[5].soc, 90);
  [1, 2, 3, 4].forEach((i) => assert.deepEqual(r.items[i], src[i]));
  assert.equal(r.items[0].power, 5000); assert.equal(r.items[0].voltage, 49);
});

test('prepareTou ปฏิเสธตารางที่ชาร์จจากกริดคร่อมเวลา Peak', () => {
  const bad = defaultTou(75); bad[1].enableGridCharge = true;
  assert.throws(() => T.prepareTou(bad, 80, T.DEFAULT_CONFIG), /คร่อมเวลา Peak/);
  assert.throws(() => T.prepareTou(defaultTou().slice(0, 5), 80, T.DEFAULT_CONFIG), /6 ช่วงเวลา/);
  assert.throws(() => T.prepareTou(defaultTou().map((r) => ({ ...r, enableGridCharge: false })), 80, T.DEFAULT_CONFIG), /ไม่มีช่วงเวลา/);
});

test('prepareTou รับตารางที่เริ่มช่วงแรกตอน 22:00 (วนรอบวัน)', () => {
  const mk = (time, g, soc) => ({ time, enableGridCharge: g, soc, power: 10000, voltage: 52 });
  const user = [mk('22:00', true, 25), mk('01:00', true, 25), mk('09:00', false, 20), mk('13:00', false, 20), mk('17:00', false, 20), mk('22:00', true, 25)];
  const r = T.prepareTou(user, 30, T.DEFAULT_CONFIG);
  assert.equal(r.current, 25); assert.deepEqual(r.items.map((x) => x.soc), [30, 30, 20, 20, 20, 30]);
  const bad = user.map((x) => ({ ...x })); bad[3].enableGridCharge = true;
  assert.throws(() => T.prepareTou(bad, 30, T.DEFAULT_CONFIG), /คร่อมเวลา Peak/);
  const shuffled = [mk('09:00', false, 20), mk('01:00', true, 25), mk('13:00', false, 20), mk('22:00', true, 25), mk('17:00', false, 20), mk('00:00', true, 25)];
  assert.throws(() => T.prepareTou(shuffled, 30, T.DEFAULT_CONFIG), /ไม่เรียงลำดับ/);
});

test('prepareTou ไม่ส่ง SOC นอกช่วง 20–100', () => {
  assert.equal(T.prepareTou(defaultTou(), 5, T.DEFAULT_CONFIG).target, 20);
  assert.equal(T.prepareTou(defaultTou(), 180, T.DEFAULT_CONFIG).target, 100);
});

test('โหมดดูอย่างเดียว: ไม่อ่านหรือเขียน TOU', async () => {
  const { mock, env } = await setup({}, { mode: 'observe' });
  const e = await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.equal(e.status, 'observe'); assert.equal(mock.writes.length, 0);
  assert.ok(!mock.calls.includes('/strategy/dynamicControl'));
});

test('โหมดอัตโนมัติ: เขียนและยืนยันด้วยการอ่านกลับ', async () => {
  const { mock, env } = await setup({ k: 0.08 }, { mode: 'auto', dayLoadKw: 1.5, eveningLoadKw: 2.5 });
  const e = await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.equal(e.status, 'applied', e.msg); assert.equal(e.date, '2026-11-20');
  assert.equal(mock.writes.length, 1);
  assert.deepEqual(Object.keys(mock.writes[0]).sort(), ['deviceSn', 'timeUseSettingItems']);
  assert.equal(mock.writes[0].deviceSn, 'INV123');
  assert.equal(mock.tou[0].soc, e.target); assert.equal(mock.tou[1].soc, 20);
  assert.equal(mock.telegram.length, 1);
});

test('ค่าตรงอยู่แล้ว: ไม่เขียนซ้ำ', async () => {
  const { mock, env } = await setup({ k: 0.95, tou: defaultTou(30) });
  const e = await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.equal(e.status, 'unchanged', e.msg); assert.equal(mock.writes.length, 0);
  assert.equal(mock.telegram.length, 1); assert.match(mock.telegram[0], /ตรงกับแผนอยู่แล้ว/);
});

test('อ่านกลับไม่ตรง: รายงานล้มเหลวและแจ้งเตือน', async () => {
  const { mock, env } = await setup({ applyWrites: false, k: 0.95 });
  const e = await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.equal(e.status, 'failed'); assert.equal(mock.writes.length, 2);
  assert.match(mock.telegram[0], /ไม่สำเร็จ/);
});

test('Inverter ปฏิเสธคำสั่ง (สถานะ 500): แจ้งสาเหตุ', async () => {
  const { env } = await setup({ applyWrites: false, orderStatus: 500, k: 0.95 });
  const e = await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.equal(e.status, 'failed'); assert.match(e.msg, /สถานะ 500/);
});

test('คำสั่งชนกันชั่วคราว: ลองใหม่แล้วสำเร็จ', async () => {
  const { mock, env } = await setup({ transientOnce: true, k: 0.95 });
  const e = await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.equal(e.status, 'applied', e.msg); assert.equal(mock.writes.length, 1);
});

test('Token หมดอายุ: ขอใหม่แล้วทำงานต่อ', async () => {
  const { env } = await setup({ tokenExpiredOnce: true, k: 0.95 });
  await env.KV.put('deye:token', 'old');
  const e = await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.equal(e.status, 'applied', e.msg);
});

test('พยากรณ์อากาศล่ม: ไม่แตะ Inverter', async () => {
  const { mock, env } = await setup({ forecastFail: true });
  const e = await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.equal(e.status, 'failed'); assert.equal(mock.writes.length, 0);
  assert.ok(!mock.calls.includes('/strategy/dynamicControl/read'));
});

test('ตาราง TOU ไม่ปลอดภัย: ไม่เขียน', async () => {
  const bad = defaultTou(); bad[2].enableGridCharge = true;
  const { mock, env } = await setup({ tou: bad });
  const e = await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.equal(e.status, 'failed'); assert.equal(mock.writes.length, 0);
});

test('คืนวันศุกร์สำหรับวันเสาร์: ลดเป้าลงต่ำสุด', async () => {
  const { mock, env } = await setup({ k: 0.1 });
  const e = await T.run(env, { trigger: 'evening', nowMs: FRI_EVE_FOR_SAT });
  assert.equal(e.date, '2026-11-21'); assert.equal(e.target, 30); assert.equal(mock.tou[0].soc, 30);
});

test('รอบเช้า: ไม่ลดเป้าต่ำกว่าไฟที่ซื้อไว้แล้ว', async () => {
  const { mock, env } = await setup({ k: 0.95, tou: defaultTou(80), soc: 62 });
  const e = await T.run(env, { trigger: 'morning', nowMs: MORNING });
  assert.equal(e.date, '2026-11-20'); assert.equal(e.target, 65); assert.equal(mock.tou[0].soc, 65);
});

test('ตั้งเองคืนนี้: รอบอัตโนมัติคงค่าที่ผู้ใช้เลือก', async () => {
  const { mock, env } = await setup({ k: 0.95 });
  await env.KV.put('override', JSON.stringify({ date: '2026-11-20', target: 90 }));
  const e = await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.equal(e.target, 90); assert.equal(mock.tou[0].soc, 90);
});

test('รอบ 21:30 บันทึกผลผลิตจริงของวันนี้', async () => {
  const { env } = await setup({ k: 0.95, generation: 28.4 });
  await env.KV.put('log', JSON.stringify([{ ts: 1, date: '2026-11-19', status: 'applied' }]));
  await T.run(env, { trigger: 'evening', nowMs: EVENING });
  const log = await env.KV.get('log', 'json');
  assert.ok(Math.abs(log.find((l) => l.date === '2026-11-19').actualPvKwh - 28.4) <= 0.2);
  const hist = await env.KV.get('hist', 'json');
  assert.equal(hist.length, 1); assert.equal(hist[0].d, '2026-11-19');
});

test('dayRecord: แปลงเฟรมวัตต์เป็น kWh รายชั่วโมงตามเวลาไทย และแบตติดลบคือชาร์จ', () => {
  const t0 = Date.parse('2026-11-19T00:00:00Z') / 1000 - 7 * 3600; // 00:00 น. เวลาไทย
  const frames = [];
  for (let i = 0; i < 24; i++) frames.push({ timeStamp: t0 + 10 * 3600 + i * 300, generationPower: 4000, consumptionPower: 1000, batteryPower: -3000, purchasePower: 0, batterySOC: 50 + i });
  frames.push({ timeStamp: t0 - 600, generationPower: 9999 }); // เฟรมของวันก่อน ต้องไม่ถูกนับ
  const r = T.dayRecord(frames, '2026-11-19');
  assert.equal(r.pv[10], 4); assert.equal(r.pv[11], 4); assert.equal(r.ld[10], 1); assert.equal(r.chg[10], 3);
  assert.equal(r.pv.reduce((s, v) => s + v, 0), 8); assert.equal(r.n[10], 12); assert.equal(r.smax[11], 73);
});

function fakeHist(days, { pvScale = 0.6, full = false, load = 2 } = {}) {
  const fc = T.parsePrevRuns(makePrev('2026-10-20', days));
  const unit = (14 * 0.78) / 1000;
  const hist = Object.keys(fc).slice(0, days).map((d) => {
    const g = fc[d].ecmwf_ifs025;
    return { d, pv: g.map((x) => Math.round((x || 0) * unit * pvScale * 100) / 100), ld: Array(24).fill(load), chg: Array(24).fill(0.2), buy: Array(24).fill(0), smax: Array(24).fill(full ? 100 : 60), n: Array(24).fill(12) };
  });
  hist[0].chg[12] = 3; // ชั่วโมงที่ชาร์จเต็มกำลัง ใช้หาเพดานการชาร์จ
  return { hist, fc };
}
function makePrev(from, days) {
  const one = makeForecast(from, 0.9, days).hourly;
  return { hourly: { time: one.time, global_tilted_irradiance_previous_day1_ecmwf_ifs025: one.global_tilted_irradiance, global_tilted_irradiance_previous_day1_icon_seamless: one.global_tilted_irradiance.map((x) => x * 0.8) } };
}

test('learnStats: เรียนรู้สัดส่วนผลิตจริงต่อพยากรณ์ของแต่ละแบบจำลอง', () => {
  const c = T.sanitizeConfig({ kwp: 14 });
  const { hist, fc } = fakeHist(20);
  const k = T.learnStats(hist, fc, c);
  assert.ok(Math.abs(k.models.ecmwf_ifs025.q[2] - 0.6) < 0.01, JSON.stringify(k.models));
  assert.ok(Math.abs(k.models.icon_seamless.q[2] - 0.75) < 0.01);
  assert.equal(k.days, 20); assert.ok(k.load && k.load.length === 24);
});

test('learnStats: ไม่ใช้ชั่วโมงที่แบตเต็ม (แผงถูกจำกัด) มาคิดสัดส่วน', () => {
  const c = T.sanitizeConfig({ kwp: 14 });
  const { hist, fc } = fakeHist(20, { full: true, load: 0.5 });
  const k = T.learnStats(hist, fc, c);
  assert.deepEqual(k.models, {}); assert.equal(k.pooled, null);
});

test('learnStats: ไฟบ้านใช้ค่าเฉลี่ยหลังตัดวันที่สูงผิดปกติ 20%', () => {
  const c = T.sanitizeConfig({ kwp: 14 });
  const { hist, fc } = fakeHist(20);
  const work = hist.filter((d) => !T.isOffPeakDay(d.d, c));
  work.slice(0, 2).forEach((d) => (d.ld[14] = 12)); // ชาร์จรถกลางวัน 2 วัน
  const k = T.learnStats(hist, fc, c);
  assert.equal(k.load[14], 2);
});

test('แผนใช้สถิติ: คาดผลิตลดตามสัดส่วนจริง และวันแดดดีไม่ซื้อไฟเก็บ', () => {
  const c = T.sanitizeConfig({ kwp: 14, minTarget: 20 });
  const calib = { models: { ecmwf_ifs025: { n: 30, q: [0.45, 0.52, 0.56, 0.6, 0.66] } }, pooled: 0.56, load: Array(24).fill(2.2), chargeKw: 3.3 };
  const raw = makeForecastMulti('2026-12-01', { ecmwf_ifs025: 0.95 });
  const plain = T.parseForecast(raw, c)[0], learned = T.parseForecast(raw, c, calib)[0];
  assert.ok(Math.abs(learned.pvKwh / plain.pvKwh - 0.56) < 0.02, `${learned.pvKwh} / ${plain.pvKwh}`);
  const p = T.computePlan(learned, c, 20, calib);
  assert.equal(p.target, 20); assert.equal(p.sky.key, 'sun'); assert.equal(p.learned, true);
  const dark = T.computePlan(T.parseForecast(makeForecastMulti('2026-12-01', { ecmwf_ifs025: 0.2 }), c, calib)[0], c, 20, calib);
  assert.ok(dark.target >= 60, `วันมืดได้ ${dark.target}%`);
});

test('เลือกเป้าที่ต่ำที่สุดเมื่อค่าใช้จ่ายต่างกันไม่เกิน 1 บาท (ให้แดดชาร์จก่อน)', () => {
  const c = T.sanitizeConfig({ kwp: 14, minTarget: 20 });
  const calib = { pooled: 0.56, load: Array(24).fill(2.2), chargeKw: 3.3 };
  for (const k of [0.25, 0.4, 0.55, 0.7, 0.9]) {
    const day = T.parseForecast(makeForecastMulti('2026-12-01', { ecmwf_ifs025: k }), c, calib)[0];
    const p = T.computePlan(day, c, 20, calib);
    const costs = [];
    for (let t = c.minTarget; t <= c.maxTarget; t += 5) costs.push([t, T.expectedCost(t, day, c, 20, calib)]);
    const low = Math.min(...costs.map(([, e]) => e));
    assert.equal(p.target, costs.find(([, e]) => e <= low + 1)[0], `k=${k}`);
  }
});

test('รอบ 21:30 เรียนรู้จากข้อมูลจริงแล้วใช้กับแผนพรุ่งนี้', async () => {
  const { mock, env } = await setup({ k: 0.9, prevK: 0.9, generation: 30 });
  const days = [];
  for (let i = 25; i >= 1; i--) days.push(new Date(EVENING - i * 86400e3 + 7 * 3600e3).toISOString().slice(0, 10));
  assert.equal((await worker.fetch(post('/api/learn', { date: days[0] }), env)).status, 401);
  const cookie = await login(env);
  // ช่วงที่ /api/learn รับคือ 45 วันก่อน "วันนี้" จึงตรึงนาฬิกาไว้ที่วันทดสอบ ไม่ให้ผลขึ้นกับวันที่รันจริง
  const realNow = Date.now; Date.now = () => EVENING;
  try {
    for (const d of days) assert.equal((await worker.fetch(post('/api/learn', { date: d }, { cookie }), env)).status, 200);
    assert.equal((await worker.fetch(post('/api/learn', { date: '2026-11-19' }, { cookie }), env)).status, 400); // วันนี้ยังไม่จบ ต้องรอรอบ 21:30
  } finally { Date.now = realNow; }
  const e = await T.run(env, { trigger: 'evening', nowMs: EVENING });
  const calib = await env.KV.get('calib', 'json');
  assert.ok(calib && calib.models.ecmwf_ifs025 && calib.load, JSON.stringify(calib).slice(0, 200));
  assert.ok(calib.pooled > 0.3 && calib.pooled < 1.2, String(calib.pooled));
  assert.equal(e.learnError, undefined); assert.equal(e.status === 'applied' || e.status === 'unchanged', true);
  assert.ok(mock.framesAsked.includes('2026-11-19'));
});

test('ดึงพยากรณ์ย้อนหลังไม่ได้: ยังวางแผนและตั้งค่าได้ตามปกติ', async () => {
  const { mock, env } = await setup({ k: 0.3, prevFail: true });
  const e = await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.ok(e.learnError && /ย้อนหลัง/.test(e.learnError));
  assert.equal(e.status, 'applied'); assert.ok(mock.writes.length >= 1);
});

test('กรณีแย่ที่สุดใช้คำขอออกนอกไม่เกินเพดาน 50 ของแผนฟรี', async () => {
  const { mock, env } = await setup({ applyWrites: false, orderStatus: 100, k: 0.95 });
  await T.run(env, { trigger: 'evening', nowMs: EVENING });
  console.log('คำขอออกนอกกรณีแย่ที่สุด:', mock.calls.length);
  assert.ok(mock.calls.length <= 50, `ใช้ ${mock.calls.length} คำขอ`);
});

test('ftReminder เตือนเฉพาะวันที่กำหนด', () => {
  assert.match(T.ftReminder('2026-12-20', 0.1623), /งวด ม\.ค\.–เม\.ย\. 2570 จะเริ่ม 1 ม\.ค\..*0\.1623 บาท\/หน่วย \(16\.23 สตางค์\)/);
  assert.match(T.ftReminder('2027-04-20', 0.2), /งวด พ\.ค\.–ส\.ค\. 2570 จะเริ่ม 1 พ\.ค\./);
  assert.match(T.ftReminder('2027-08-20', 0.2), /งวด ก\.ย\.–ธ\.ค\. 2570/);
  assert.match(T.ftReminder('2027-01-01', 0.2), /วันนี้เริ่มค่า Ft งวด ม\.ค\.–เม\.ย\. 2570/);
  assert.match(T.ftReminder('2027-09-01', 0.2), /วันนี้เริ่มค่า Ft งวด ก\.ย\.–ธ\.ค\. 2570/);
  for (const d of ['2026-12-19', '2026-12-21', '2027-01-02', '2027-03-20', '2027-05-02']) assert.equal(T.ftReminder(d, 0.2), null);
});

test('รอบ 21:30 วันที่ 20 ธ.ค. ส่ง Telegram เตือน Ft ส่วนรอบ 05:00 ไม่ส่ง', async () => {
  const { mock, env } = await setup({ k: 0.95, startDate: '2026-12-20' });
  await T.run(env, { trigger: 'evening', nowMs: Date.parse('2026-12-20T14:30:00Z') });
  assert.equal(mock.telegram.filter((m) => /ค่า Ft/.test(m)).length, 1);
  const before = mock.telegram.length;
  await T.run(env, { trigger: 'morning', nowMs: Date.parse('2026-12-19T22:00:00Z') });
  assert.equal(mock.telegram.slice(before).filter((m) => /ค่า Ft/.test(m)).length, 0);
});

test('liveWarning: ไม่มีข้อมูล / ข้อมูลเก่า / ข้อมูลใหม่', () => {
  const now = Date.parse('2026-11-30T00:00:00Z');
  assert.match(T.liveWarning(null, now), /อ่านค่าสดจาก Inverter ไม่ได้/);
  assert.match(T.liveWarning({ updatedAt: now / 1000 - 3 * 3600 }, now), /ไม่อัปเดตมา 3 ชั่วโมง/);
  assert.match(T.liveWarning({ updatedAt: now - 90 * 60e3 }, now), /ไม่อัปเดตมา 90 นาที/);
  assert.equal(T.liveWarning({ updatedAt: now / 1000 - 600 }, now), null);
  assert.equal(T.liveWarning({ soc: 40, updatedAt: null }, now), null);
});

test('missedRunWarning: รอบหายเกิน 20 ชั่วโมงเท่านั้น', () => {
  const now = Date.parse('2026-11-30T00:00:00Z');
  assert.match(T.missedRunWarning([{ trigger: 'manual', ts: now - 3600e3 }, { trigger: 'evening', ts: now - 31 * 3600e3 }], now), /31 ชั่วโมงก่อน/);
  assert.equal(T.missedRunWarning([{ trigger: 'evening', ts: now - 16.5 * 3600e3 }], now), null);
  assert.equal(T.missedRunWarning([], now), null);
  assert.equal(T.missedRunWarning(null, now), null);
});

test('รอบอัตโนมัติ: อ่านค่าสดไม่ได้ แจ้งเตือนแต่ยังตั้งค่าต่อ', async () => {
  const { mock, env } = await setup({ k: 0.95, latestFail: true });
  const e = await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.equal(e.status, 'applied', e.msg);
  assert.ok(mock.telegram.some((m) => /อ่านค่าสดจาก Inverter ไม่ได้/.test(m)));
});

test('รอบอัตโนมัติ: Logger ข้อมูลเก่า แจ้งเตือน', async () => {
  const { mock, env } = await setup({ k: 0.95, updatedAt: EVENING / 1000 - 5 * 3600 });
  await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.ok(mock.telegram.some((m) => /ไม่อัปเดตมา 5 ชั่วโมง/.test(m)));
});

test('รอบอัตโนมัติ: รอบก่อนหายไป แจ้งเตือน, สั่งเองไม่แจ้ง', async () => {
  const { mock, env } = await setup({ k: 0.95 });
  await env.KV.put('log', JSON.stringify([{ ts: EVENING - 40 * 3600e3, trigger: 'morning', date: '2026-11-18', status: 'applied' }]));
  await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.ok(mock.telegram.some((m) => /รอบอัตโนมัติก่อนหน้าไม่ได้ทำงาน/.test(m)));
  const n = mock.telegram.length;
  await env.KV.put('log', JSON.stringify([{ ts: EVENING - 40 * 3600e3, trigger: 'morning', date: '2026-11-18', status: 'applied' }]));
  await T.run(env, { trigger: 'manual', nowMs: EVENING });
  assert.ok(!mock.telegram.slice(n).some((m) => /รอบอัตโนมัติก่อนหน้า/.test(m)));
});

test('scheduled: run พังนอก try ก็ยังแจ้งเตือน', async () => {
  const { mock, env } = await setup({ k: 0.95 });
  env.KV.get = async () => { throw new Error('KV down'); };
  let p; await worker.scheduled({ scheduledTime: EVENING }, env, { waitUntil: (x) => { p = x; } }); await p;
  assert.ok(mock.telegram.some((m) => /ไม่สำเร็จ|ขัดข้อง/.test(m)), JSON.stringify(mock.telegram));
});

test('ส่งข้อความทดสอบ error ครบ 5 แบบ ไม่แตะ Inverter', async () => {
  const { mock, env } = await setup();
  const login = await worker.fetch(post('/api/login', { password: 'correct horse' }), env);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const r = await worker.fetch(post('/api/test-alert', {}, { cookie }), env);
  const j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.sent, 5);
  assert.equal(mock.telegram.length, 5); assert.ok(mock.telegram.every((m) => m.startsWith('[ทดสอบ] Deye:')));
  assert.equal(mock.writes.length, 0); assert.ok(!mock.calls.some((c) => c.startsWith('/strategy')));
  assert.equal((await worker.fetch(post('/api/test-alert', {}), env)).status, 401);
});

test('พยากรณ์หลายแบบจำลอง: ใช้ค่ากลาง และตัดแบบจำลองที่ไม่มีค่ารังสี', () => {
  const c = T.DEFAULT_CONFIG;
  const d = T.parseForecast(makeForecastMulti('2026-11-30', { ecmwf_ifs025: 1, gfs_seamless: 0.4, icon_seamless: 0.5, jma_seamless: 1 }), c)[0];
  assert.deepEqual(d.models.map((m) => m.name), ['ecmwf_ifs025', 'gfs_seamless', 'icon_seamless']);
  const one = (k) => T.parseForecast(makeForecast('2026-11-30', k, 2), c)[0].pvKwh;
  assert.ok(Math.abs(d.pvKwh - one(0.5)) < 0.01, `${d.pvKwh} vs ${one(0.5)}`);
  assert.ok(Math.abs(d.pvMin - one(0.4)) < 0.01); assert.ok(Math.abs(d.pvMax - one(1)) < 0.01);
});

test('แบบจำลองเห็นไม่ตรงกัน: เป้าสูงกว่าตอนทุกแบบจำลองเห็นตรงกันว่าแดดดี', () => {
  const c = T.sanitizeConfig({ kwp: 14, dayLoadKw: 1.5, eveningLoadKw: 4 });
  const plan = (ks) => T.computePlan(T.parseForecast(makeForecastMulti('2026-12-01', ks), c)[0], c, 30);
  const agree = plan({ ecmwf_ifs025: 0.95, gfs_seamless: 0.95, icon_seamless: 0.95 });
  const dark = plan({ ecmwf_ifs025: 0.25, gfs_seamless: 0.15, icon_seamless: 0.2 });
  assert.equal(agree.target, c.minTarget);
  assert.ok(dark.target > agree.target, `${dark.target} > ${agree.target}`);
});

test('ไม่ล็อกอิน: เรียก API ไม่ได้', async () => {
  const { env } = await setup();
  assert.equal((await worker.fetch(req('/api/state'), env)).status, 401);
  assert.equal((await worker.fetch(post('/api/apply', { target: 100 }), env)).status, 401);
});

test('ไม่ตั้ง APP_PASSWORD: ระบบปิดการเข้าถึง', async () => {
  const { env } = await setup();
  delete env.APP_PASSWORD;
  assert.equal((await worker.fetch(post('/api/login', { password: '' }), env)).status, 503);
  assert.equal((await worker.fetch(req('/api/state'), env)).status, 401);
});

test('ล็อกอินถูก: ใช้งานได้ และคุกกี้ปลอมใช้ไม่ได้', async () => {
  const { env } = await setup();
  const r = await worker.fetch(post('/api/login', { password: 'correct horse' }), env);
  assert.equal(r.status, 200);
  const sc = r.headers.get('set-cookie');
  assert.match(sc, /HttpOnly/); assert.match(sc, /Secure/); assert.match(sc, /SameSite=Strict/);
  const cookie = sc.split(';')[0];
  assert.equal((await worker.fetch(req('/api/state', { headers: { cookie } }), env)).status, 200);
  const forged = cookie.slice(0, -4) + '0000';
  assert.equal((await worker.fetch(req('/api/state', { headers: { cookie: forged } }), env)).status, 401);
});

test('เดารหัสผิด 5 ครั้ง: ถูกล็อกชั่วคราว แม้รหัสถูกก็เข้าไม่ได้', async () => {
  const { env } = await setup();
  for (let i = 0; i < 5; i++) assert.equal((await worker.fetch(post('/api/login', { password: 'x' + i }), env)).status, 401);
  assert.equal((await worker.fetch(post('/api/login', { password: 'correct horse' }), env)).status, 429);
});

test('คำขอข้ามเว็บถูกปฏิเสธ', async () => {
  const { env } = await setup();
  const login = await worker.fetch(post('/api/login', { password: 'correct horse' }), env);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await worker.fetch(post('/api/apply', {}, { cookie, origin: 'https://evil.test' }), env)).status, 403);
  assert.equal((await worker.fetch(req('/api/apply', { method: 'POST', body: '{}', headers: { cookie } }), env)).status, 403);
});

test('หน้าเว็บมี CSP และไม่มีข้อมูลลับ', async () => {
  const { env } = await setup();
  const r = await worker.fetch(req('/'), env), html = await r.text();
  assert.match(r.headers.get('content-security-policy'), /script-src 'nonce-/);
  assert.ok(!html.includes('__NONCE__')); assert.ok(!html.includes('correct horse'));
});

test('state ไม่ส่งรหัสลับกลับไปหน้าเว็บ', async () => {
  const { env } = await setup();
  const login = await worker.fetch(post('/api/login', { password: 'correct horse' }), env);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const text = await (await worker.fetch(req('/api/state', { headers: { cookie } }), env)).text();
  for (const secret of ['correct horse', '"s"', 'x@y.z']) assert.ok(!text.includes(secret), secret);
  assert.ok(!text.includes('tok-'));
});

test('วัน Off-Peak ตามปฏิทิน PEA 2569: วันหยุดในประกาศ ใช่ / วันหยุดชดเชยและวันพืชมงคล ไม่ใช่', () => {
  const c = T.sanitizeConfig({});
  for (const d of ['2026-03-03', '2026-07-29', '2026-07-30', '2026-12-10', '2026-12-31', '2026-05-01']) assert.equal(T.isOffPeakDay(d, c), true, d);
  // 1 มิ.ย. 2569 ชดเชยวิสาขบูชา ส่วน 11 พ.ค. และ 2 ธ.ค. เป็นวันธรรมดาที่ไม่อยู่ในปฏิทิน PEA
  for (const d of ['2026-06-01', '2026-05-11', '2026-12-02']) assert.equal(T.isOffPeakDay(d, c), false, d);
});

test('ปีที่ PEA ยังไม่ประกาศ: ใช้วันที่คงที่ + วันที่ผู้ใช้เพิ่ม ไม่รวมวันหยุดชดเชย', () => {
  const c = T.sanitizeConfig({ holidays: ['2027-05-20'] });
  assert.equal(T.isOffPeakDay('2027-01-01', c), true);
  assert.equal(T.isOffPeakDay('2027-05-20', c), true);
  assert.equal(T.isOffPeakDay('2027-02-22', c), false); // ชดเชยมาฆบูชา
  const up = T.upcomingOffPeak('2026-12-01', 60, c);
  assert.deepEqual(up.map((x) => [x.date, x.source]), [['2026-12-10', 'pea'], ['2026-12-31', 'pea'], ['2027-01-01', 'rule']]);
});

test('เดือน ธ.ค. แจ้ง Telegram ครั้งเดียวเมื่อ PEA ออกปฏิทินปีถัดไป', async () => {
  const kv = new FakeKV();
  let html = '<img src="/files/Off-Peak_Calendar_2569_0.jpg">';
  globalThis.fetch = async () => new Response(html);
  const env = { KV: kv };
  const dec = Date.parse('2026-12-21T14:30:00Z');
  assert.equal(await T.checkPeaCalendar(env, dec), null);
  html += '<img src="/files/Off-Peak_Calendar_2570.jpg">';
  assert.match(await T.checkPeaCalendar(env, dec), /ปฏิทินวัน Off-Peak ปี 2570/);
  assert.equal(await T.checkPeaCalendar(env, dec + 86400e3), null);
  assert.equal(await T.checkPeaCalendar({ KV: new FakeKV() }, Date.parse('2026-11-21T14:30:00Z')), null); // นอกเดือน ธ.ค.–ม.ค. ไม่เช็ก
});

test('รอบถัดไป: 13:18 → 21:30 วันเดียวกัน, 22:00 → 05:00 พรุ่งนี้', () => {
  assert.equal(T.nextRunAt(Date.parse('2026-11-30T06:18:00Z')), Date.parse('2026-11-30T14:30:00Z'));
  assert.equal(T.nextRunAt(Date.parse('2026-11-30T15:00:00Z')), Date.parse('2026-11-30T22:00:00Z'));
  assert.equal(T.nextRunAt(Date.parse('2026-11-30T22:00:00Z')), Date.parse('2026-12-01T14:30:00Z'));
});

test('สรุปรายวัน: รวมเฉพาะช่วง 09–22 สำหรับไฟบ้าน/ซื้อไฟ และข้ามวันที่ข้อมูลขาด', () => {
  const c = T.sanitizeConfig({});
  const day = (d, n = 12) => ({ d, pv: Array(24).fill(1), ld: Array(24).fill(2), buy: Array(24).fill(0.5), chg: Array(24).fill(0), smax: Array(24).fill(50), n: Array(24).fill(n) });
  const out = T.dailySummary([day('2026-11-27'), day('2026-11-28', 3)], c);
  assert.equal(out.length, 1); assert.deepEqual(out[0], { d: '2026-11-27', off: false, pv: 24, load: 26, buy: 6.5 });
});

test('learnStats: สัดส่วนผิดปกติ (Logger หลุด) ไม่ถูกนำไปใช้', () => {
  const c = T.sanitizeConfig({ kwp: 14 });
  const { hist, fc } = fakeHist(20, { pvScale: 0.05 });
  const k = T.learnStats(hist, fc, c);
  assert.deepEqual(k.models, {}); assert.equal(k.pooled, null);
});

test('ติดตั้งเป็นแอปได้: manifest และไอคอนเปิดได้โดยไม่ต้องล็อกอิน และ CSP อนุญาต', async () => {
  const { env } = await setup();
  const m = await worker.fetch(req('/manifest.webmanifest'), env);
  assert.equal(m.status, 200); assert.equal((await m.json()).display, 'standalone');
  const i = await worker.fetch(req('/icon.png'), env);
  const b = new Uint8Array(await i.arrayBuffer());
  assert.equal(i.headers.get('content-type'), 'image/png'); assert.deepEqual([...b.slice(1, 4)], [80, 78, 71]);
  const page = await worker.fetch(req('/'), env);
  assert.match(page.headers.get('content-security-policy'), /manifest-src 'self'/);
  assert.match(await page.text(), /rel="manifest"/);
});

test('ปุ่มทดสอบ Telegram ส่งข้อความเดียว และ state บอกสถานะระบบ', async () => {
  const { mock, env } = await setup();
  const cookie = await login(env);
  const r = await worker.fetch(post('/api/test-alert', { kind: 'ping' }, { cookie }), env);
  assert.equal(r.status, 200); assert.equal(mock.telegram.length, 1); assert.match(mock.telegram[0], /ทดสอบการแจ้งเตือน/);
  const st = await (await worker.fetch(req('/api/state', { headers: { cookie } }), env)).json();
  assert.equal(st.status.telegram, true); assert.ok(st.status.nextRun > Date.now()); assert.ok(Array.isArray(st.daily));
});

test('เก็บข้อมูลจริงล้มเหลว: แจ้ง Telegram ครั้งเดียวใน 3 วัน', async () => {
  const { mock, env } = await setup({ k: 0.9, prevFail: true });
  await T.run(env, { trigger: 'evening', nowMs: EVENING });
  await T.run(env, { trigger: 'evening', nowMs: EVENING + 86400e3 });
  assert.equal(mock.telegram.filter((m) => /เก็บข้อมูลจริงวันนี้ไม่สำเร็จ/.test(m)).length, 1);
});

// ── สั่งงานผ่าน Telegram ── (ใช้เวลาจริง พยากรณ์จึงเริ่มวันนี้)
const TODAY = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
async function tgReq(env, update, secret) {
  return worker.fetch(new Request('https://x.test/tg/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret ?? (await T.tgSecret(env)) }, body: JSON.stringify(update) }), env);
}
let uid = 1000;
const msg = (env, text, chatId) => ({ update_id: ++uid, message: { message_id: uid, chat: { id: chatId ?? Number(env.TELEGRAM_CHAT_ID) }, text } });
const lastTg = (mock, method) => [...(mock.tg || [])].reverse().find((c) => c.method === method);

test('Telegram: แปลงคำสั่งไทย/อังกฤษ และคำสั่งที่มีชื่อบอทต่อท้าย', () => {
  assert.deepEqual(T.parseCommand('/charge@DeyeBot 80'), { cmd: 'charge', n: 80 });
  assert.deepEqual(T.parseCommand('ชาร์จ 75%'), { cmd: 'charge', n: 75 });
  assert.deepEqual(T.parseCommand('ชาร์จ'), { cmd: 'charge', n: null });
  assert.equal(T.parseCommand('สถานะ').cmd, 'status'); assert.equal(T.parseCommand('/plan').cmd, 'plan');
  assert.equal(T.parseCommand('กลับแผนอัตโนมัติ').cmd, 'resume'); assert.equal(T.parseCommand('สวัสดี').cmd, 'unknown');
});

test('Telegram: รหัสลับผิดถูกปฏิเสธ และแชตอื่นไม่ได้รับคำตอบ', async () => {
  const { mock, env } = await setup({ startDate: TODAY });
  assert.equal((await tgReq(env, msg(env, 'สถานะ'), 'wrong')).status, 401);
  assert.equal((await tgReq(env, msg(env, 'สถานะ', 999))).status, 200);
  assert.equal((mock.tg || []).length, 0);
});

test('Telegram: สถานะ แผน และสถิติ ตอบกลับในแชต', async () => {
  const { mock, env } = await setup({ k: 0.3, startDate: TODAY });
  await tgReq(env, msg(env, 'สถานะ'));
  assert.match(lastTg(mock, 'sendMessage').body.text, /แบต \d+% · แผง/);
  await tgReq(env, msg(env, '/plan'));
  assert.match(lastTg(mock, 'sendMessage').body.text, /แผนสำหรับ .*: ชาร์จถึง \d+%/);
  await tgReq(env, msg(env, 'สถิติ'));
  assert.match(lastTg(mock, 'sendMessage').body.text, /ยังไม่มีข้อมูลสถิติ|สถิติ/);
  await tgReq(env, msg(env, 'ช่วยเหลือ'));
  assert.ok(lastTg(mock, 'sendMessage').body.reply_markup.keyboard);
});

test('Telegram: ชาร์จ 80 ต้องกดยืนยันก่อน แล้วจึงแก้ Inverter และไม่ส่งข้อความซ้ำ', async () => {
  const { mock, env } = await setup({ startDate: TODAY });
  await tgReq(env, msg(env, 'ชาร์จ 80'));
  const ask = lastTg(mock, 'sendMessage').body;
  assert.equal(mock.writes.length, 0);
  const yes = ask.reply_markup.inline_keyboard[0][0].callback_data;
  const before = mock.telegram.length;
  await tgReq(env, { update_id: ++uid, callback_query: { id: 'q1', data: yes, message: { message_id: 7, chat: { id: Number(env.TELEGRAM_CHAT_ID) }, text: ask.text } } });
  assert.equal(mock.writes.length, 1);
  assert.equal(Math.max(...mock.writes[0].timeUseSettingItems.filter((i) => i.enableGridCharge).map((i) => i.soc)), 80);
  assert.match(lastTg(mock, 'editMessageText').body.text, /✓ ตั้งเป้าชาร์จ .*→ 80%/);
  assert.equal(mock.telegram.length, before); // ไม่มีแจ้งเตือนซ้ำ
  // กดซ้ำ (Telegram ส่ง update เดิมซ้ำ) ต้องไม่ทำงานซ้ำ
  await tgReq(env, { update_id: uid, callback_query: { id: 'q1', data: yes, message: { message_id: 7, chat: { id: Number(env.TELEGRAM_CHAT_ID) }, text: ask.text } } });
  assert.equal(mock.writes.length, 1);
});

test('Telegram: ปุ่มเกิน 10 นาทีหมดอายุ, ยกเลิกไม่เปลี่ยนอะไร, ค่าเกินช่วงถูกปฏิเสธ', async () => {
  const { mock, env } = await setup({ startDate: TODAY });
  const old = Math.floor(Date.now() / 1000) - 700;
  await tgReq(env, { update_id: ++uid, callback_query: { id: 'q2', data: `c|set|90|${old}`, message: { message_id: 8, chat: { id: Number(env.TELEGRAM_CHAT_ID) }, text: 'x' } } });
  assert.match(lastTg(mock, 'editMessageText').body.text, /หมดอายุ/);
  await tgReq(env, { update_id: ++uid, callback_query: { id: 'q3', data: `c|no|0|${Math.floor(Date.now() / 1000)}`, message: { message_id: 9, chat: { id: Number(env.TELEGRAM_CHAT_ID) }, text: 'x' } } });
  assert.match(lastTg(mock, 'editMessageText').body.text, /ยกเลิกแล้ว/);
  await tgReq(env, msg(env, 'ชาร์จ 5'));
  assert.match(lastTg(mock, 'sendMessage').body.text, /ตัวเลข \d+–100/);
  assert.equal(mock.writes.length, 0);
});

test('Telegram: สลับโหมดด้วยปุ่มยืนยัน และเปิดการสั่งงานจากหน้าแอป', async () => {
  const { mock, env } = await setup({ startDate: TODAY });
  await tgReq(env, msg(env, 'ดูอย่างเดียว'));
  const data = lastTg(mock, 'sendMessage').body.reply_markup.inline_keyboard[0][0].callback_data;
  await tgReq(env, { update_id: ++uid, callback_query: { id: 'q4', data, message: { message_id: 10, chat: { id: Number(env.TELEGRAM_CHAT_ID) }, text: 'x' } } });
  assert.equal((await env.KV.get('config', 'json')).mode, 'observe');
  const cookie = await login(env);
  const r = await worker.fetch(post('/api/telegram/setup', { enable: true }, { cookie }), env);
  assert.equal(r.status, 200);
  const hook = lastTg(mock, 'setWebhook').body;
  assert.match(hook.url, /\/tg\/webhook$/); assert.equal(hook.secret_token, await T.tgSecret(env)); assert.match(hook.secret_token, /^[A-Za-z0-9_-]{1,256}$/);
  assert.ok(lastTg(mock, 'setMyCommands'));
  const st = await (await worker.fetch(req('/api/state', { headers: { cookie } }), env)).json();
  assert.equal(st.status.telegramCommands, true);
});

test('Deye ตอบ device not found ครั้งเดียว: ค้นหา Inverter ใหม่ รอ แล้วสำเร็จ', async () => {
  const { mock, env } = await setup({ k: 0.95, deviceMissing: 1 });
  const e = await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.equal(e.status, 'applied', e.msg);
  assert.equal(mock.calls.filter((c) => c === '/station/device').length, 2);
  assert.ok(!mock.telegram.some((m) => /ไม่ได้|ไม่สำเร็จ/.test(m)), JSON.stringify(mock.telegram));
});

test('SN ที่จำไว้ใช้ไม่ได้แล้ว: ค้นหาใหม่ แล้วสั่งด้วย SN ใหม่', async () => {
  const { mock, env } = await setup({ k: 0.95 });
  await env.KV.put('deye:device', JSON.stringify({ stationId: 77, deviceSn: 'OLD1', stationName: 'บ้าน' }));
  const e = await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.equal(e.status, 'applied', e.msg);
  assert.equal(mock.writes[0].deviceSn, 'INV123');
  assert.equal((await env.KV.get('deye:device', 'json')).deviceSn, 'INV123');
});

test('ติดต่อ Inverter ไม่ได้ แต่ค่าเดิมตรงกับแผน: ไม่ส่ง Telegram และบันทึกว่าไม่กระทบค่าไฟ', async () => {
  const { mock, env } = await setup({ k: 0.95, deviceMissing: 99, tou: defaultTou(30) });
  await env.KV.put('deye:tou', JSON.stringify({ items: defaultTou(30), at: 1 }));
  const e = await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.equal(e.status, 'failed'); assert.equal(e.target, 30);
  assert.match(e.msg, /device not found/); assert.match(e.note, /ไม่กระทบค่าไฟ/);
  assert.deepEqual(mock.telegram, []);
  assert.equal(mock.writes.length, 0);
});

test('ติดต่อ Inverter ไม่ได้และค่าเดิมไม่ตรงแผน: แจ้งค่าปัจจุบันและเวลาที่จะลองใหม่', async () => {
  const { mock, env } = await setup({ k: 0.95, deviceMissing: 99 });
  await env.KV.put('deye:tou', JSON.stringify({ items: defaultTou(75), at: 1 }));
  const e = await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.equal(e.status, 'failed'); assert.equal(e.note, undefined);
  assert.equal(mock.telegram.length, 1);
  assert.match(mock.telegram[0], /ส่งคำสั่งถึง Inverter ไม่ได้ชั่วคราว/);
  assert.match(mock.telegram[0], /ตอนนี้ 75% แผนคือ 30%/);
  assert.match(mock.telegram[0], /ทุก 15 นาทีจนสำเร็จ/);
});

test('รอบ 23:30: ลองใหม่เมื่อรอบ 21:30 ไม่สำเร็จ แจ้งว่าสำเร็จ แล้วรอบซ้ำถูกข้าม', async () => {
  const { mock, env } = await setup({ k: 0.95, deviceMissing: 99 });
  await env.KV.put('deye:tou', JSON.stringify({ items: defaultTou(75), at: 1 }));
  await T.run(env, { trigger: 'evening', nowMs: EVENING });
  mock.deviceMissing = 0;
  const n = mock.telegram.length;
  let p; await worker.scheduled({ scheduledTime: RETRY }, env, { waitUntil: (x) => { p = x; } }); const r = await p;
  assert.equal(r.trigger, 'retry'); assert.equal(r.status, 'applied', r.msg);
  assert.equal(mock.telegram.length, n + 1); assert.match(mock.telegram[n], /ลองใหม่สำเร็จ/);
  const logLen = (await env.KV.get('log', 'json')).length;
  const again = await T.run(env, { trigger: 'retry', nowMs: RETRY + 60e3 });
  assert.equal(again.status, 'skipped');
  assert.equal((await env.KV.get('log', 'json')).length, logLen);
  assert.equal(mock.telegram.length, n + 1);
  const st = await (await worker.fetch(req('/api/state', { headers: { cookie: await login(env) } }), env)).json();
  assert.equal(st.status.lastAuto.trigger, 'retry');
});

test('รอบ 23:30: รอบ 21:30 สำเร็จแล้ว ไม่แตะ Inverter และไม่ส่งข้อความ', async () => {
  const { mock, env } = await setup({ k: 0.95 });
  await T.run(env, { trigger: 'evening', nowMs: EVENING });
  const calls = mock.calls.length, n = mock.telegram.length;
  const r = await T.run(env, { trigger: 'retry', nowMs: RETRY });
  assert.equal(r.status, 'skipped'); assert.equal(mock.calls.length, calls); assert.equal(mock.telegram.length, n);
});

const at = (iso) => Date.parse(iso);
const sched = async (env, scheduledTime, cron) => { let p; await worker.scheduled({ scheduledTime, cron }, env, { waitUntil: (x) => { p = x; } }); return p; };

test('ไม่กระทบค่าไฟแต่ลองไม่สำเร็จเกิน 1 ชั่วโมง: แจ้งครั้งเดียว และรวมเป็นรายการเดียวในประวัติ', async () => {
  const { mock, env } = await setup({ k: 0.95, deviceMissing: 999, tou: defaultTou(30) });
  await env.KV.put('deye:tou', JSON.stringify({ items: defaultTou(30), at: 1 }));
  await T.run(env, { trigger: 'evening', nowMs: EVENING });
  await T.run(env, { trigger: 'retry', nowMs: at('2026-11-19T15:00:00Z') });
  await T.run(env, { trigger: 'retry', nowMs: at('2026-11-19T15:15:00Z') });
  assert.deepEqual(mock.telegram, []);
  const e = await T.run(env, { trigger: 'retry', nowMs: at('2026-11-19T15:30:00Z') });
  assert.equal(e.attempts, 4);
  assert.equal(mock.telegram.length, 1); assert.match(mock.telegram[0], /1 ชั่วโมง.*ไม่กระทบค่าไฟ/s);
  await T.run(env, { trigger: 'retry', nowMs: at('2026-11-19T15:45:00Z') });
  assert.equal(mock.telegram.length, 1);
  const log = await env.KV.get('log', 'json');
  assert.equal(log.length, 1); assert.equal(log[0].attempts, 5); assert.equal(log[0].status, 'failed');
});

test('กระทบค่าไฟ: แจ้งครั้งแรกครั้งเดียว ลองทุก 15 นาทีเงียบ ๆ แล้วแจ้งเมื่อสำเร็จ', async () => {
  const { mock, env } = await setup({ k: 0.95, deviceMissing: 999 });
  await env.KV.put('deye:tou', JSON.stringify({ items: defaultTou(75), at: 1 }));
  await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.equal(mock.telegram.length, 1);
  for (const t of ['15:00', '15:15', '15:30']) assert.equal((await sched(env, at(`2026-11-19T${t}:00Z`), '*/15 15-20,23,0,1 * * *')).status, 'failed');
  assert.equal(mock.telegram.length, 1);
  assert.equal((await env.KV.get('log', 'json')).length, 1);
  mock.deviceMissing = 0;
  const ok = await sched(env, at('2026-11-19T15:45:00Z'), '*/15 15-20,23,0,1 * * *');
  assert.equal(ok.status, 'applied', ok.msg); assert.equal(ok.attempts, 5);
  assert.equal(mock.telegram.length, 2); assert.match(mock.telegram[1], /ลองใหม่สำเร็จ/);
  const skip = await sched(env, at('2026-11-19T16:00:00Z'), '*/15 15-20,23,0,1 * * *');
  assert.equal(skip.status, 'skipped'); assert.equal(mock.telegram.length, 2);
});

test('รอบลองใหม่: ข้ามเมื่อมีคำสั่งอื่นกำลังทำงาน ไม่แจ้งเตือนผิด ๆ', async () => {
  const { mock, env } = await setup({ k: 0.95 });
  await env.KV.put('lock', '1');
  const r = await T.run(env, { trigger: 'retry', nowMs: at('2026-11-19T15:00:00Z') });
  assert.equal(r.status, 'skipped'); assert.deepEqual(mock.telegram, []); assert.equal(mock.calls.length, 0);
});

test('รอบ 21:30 ไม่ได้ทำงานเลย: รอบลองใหม่ 22:00 วางแผนแทน', async () => {
  const { mock, env } = await setup({ k: 0.08 }, { mode: 'auto', dayLoadKw: 1.5, eveningLoadKw: 2.5 });
  const r = await sched(env, at('2026-11-19T15:00:00Z'), '*/15 15-20,23,0,1 * * *');
  assert.equal(r.trigger, 'retry'); assert.equal(r.status, 'applied', r.msg); assert.equal(mock.writes.length, 1);
});

test('พยากรณ์ล่มตอน 21:30: แจ้งครั้งเดียว แล้วรอบลองใหม่ตั้งค่าให้เมื่อกลับมา', async () => {
  const { mock, env } = await setup({ k: 0.08, forecastFail: true }, { mode: 'auto', dayLoadKw: 1.5, eveningLoadKw: 2.5 });
  const e = await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.equal(e.status, 'failed'); assert.equal(mock.writes.length, 0);
  assert.equal(mock.telegram.filter((m) => /ไม่สำเร็จ/.test(m)).length, 1);
  await T.run(env, { trigger: 'retry', nowMs: at('2026-11-19T15:00:00Z') });
  assert.equal(mock.telegram.filter((m) => /ไม่สำเร็จ/.test(m)).length, 1);
  mock.forecastFail = false;
  const ok = await T.run(env, { trigger: 'retry', nowMs: at('2026-11-19T15:15:00Z') });
  assert.equal(ok.status, 'applied', ok.msg); assert.match(mock.telegram.at(-1), /ลองใหม่สำเร็จ/);
});

test('รอบเช้าไม่สำเร็จ: บอกว่าจะลองตั้งแต่ 06:00, ลองแล้วสำเร็จแจ้ง, ถึง 08:45 ยังไม่ได้แจ้งว่าหยุดลอง', async () => {
  const { mock, env } = await setup({ k: 0.95, deviceMissing: 999 });
  await env.KV.put('deye:tou', JSON.stringify({ items: defaultTou(75), at: 1 }));
  const m = await sched(env, MORNING, '0 22 * * *');
  assert.equal(m.trigger, 'morning'); assert.equal(m.phase, 'morning'); assert.equal(m.status, 'failed');
  assert.match(mock.telegram.at(-1), /06:00/);
  const n = mock.telegram.length;
  const r1 = await sched(env, at('2026-11-19T23:00:00Z'), '*/15 15-20,23,0,1 * * *');
  assert.equal(r1.phase, 'morning'); assert.equal(r1.status, 'failed'); assert.equal(mock.telegram.length, n);
  const last = await sched(env, at('2026-11-20T01:45:00Z'), '*/15 15-20,23,0,1 * * *');
  assert.equal(last.status, 'failed'); assert.equal(mock.telegram.length, n + 1); assert.match(mock.telegram.at(-1), /หยุดลอง/);
});

test('รอบลองใหม่ช่วงเช้า: แก้สำเร็จแล้วแจ้ง และไม่ไปยุ่งกับช่วงค่ำที่สำเร็จแล้ว', async () => {
  const { mock, env } = await setup({ k: 0.95 });
  await T.run(env, { trigger: 'evening', nowMs: EVENING });
  mock.deviceMissing = 999;
  await env.KV.put('deye:tou', JSON.stringify({ items: defaultTou(75), at: 1 }));
  mock.tou = defaultTou(75);
  await T.run(env, { trigger: 'morning', nowMs: MORNING });
  mock.deviceMissing = 0;
  const n = mock.telegram.length;
  const r = await T.run(env, { trigger: 'retry', nowMs: at('2026-11-19T23:00:00Z') });
  assert.notEqual(r.status, 'failed', r.msg); assert.notEqual(r.status, 'skipped');
  assert.match(mock.telegram[n], /ลองใหม่สำเร็จ/);
  assert.equal((await T.run(env, { trigger: 'retry', nowMs: at('2026-11-19T23:15:00Z') })).status, 'skipped');
});

test('ติดต่อ Inverter ไม่ได้ กรณีแย่ที่สุดยังใช้คำขอออกนอกไม่เกิน 50', async () => {
  const { mock, env } = await setup({ k: 0.3, deviceMissing: 999 });
  await T.run(env, { trigger: 'evening', nowMs: EVENING });
  assert.ok(mock.calls.length <= 50, `ใช้ ${mock.calls.length} คำขอ`);
});

test('ตรวจการเชื่อมต่อ: บอกรายการอุปกรณ์ และผลการอ่าน TOU', async () => {
  const { mock, env } = await setup({ deviceMissing: 999 });
  const cookie = await login(env);
  const bad = await (await worker.fetch(post('/api/device/check', {}, { cookie }), env)).json();
  assert.equal(bad.ok, false); assert.match(bad.error, /device not found/);
  assert.equal(bad.device.deviceSn, 'INV123'); assert.equal(bad.devices.length, 2);
  mock.deviceMissing = 0;
  const good = await (await worker.fetch(post('/api/device/check', {}, { cookie }), env)).json();
  assert.equal(good.ok, true);
});

test('รอบ 05:00 เก็บข้อมูลเมื่อวานใหม่ให้ครบทั้งวัน แล้วเรียนรู้อีกรอบ', async () => {
  const { mock, env } = await setup({ k: 0.95 });
  // จำลองว่ารอบ 21:30 เก็บไว้แค่ถึง 21:25 (ชั่วโมง 21 มี 5 เฟรม ชั่วโมง 22–23 ว่าง)
  const part = { d: '2026-11-19', pv: Array(24).fill(1), ld: Array(24).fill(1), chg: Array(24).fill(0), buy: Array(24).fill(0), smax: Array(24).fill(50), n: Array(24).fill(12) };
  part.n[21] = 5; part.n[22] = 0; part.n[23] = 0;
  await env.KV.put('hist', JSON.stringify([part]));
  const r = await T.run(env, { trigger: 'morning', nowMs: MORNING });
  assert.notEqual(r.status, 'failed', r.msg); assert.equal(r.learnError, undefined);
  assert.ok(mock.framesAsked.includes('2026-11-19'));
  const rec = (await env.KV.get('hist', 'json')).find((d) => d.d === '2026-11-19');
  assert.ok(rec.n[21] >= 12 && rec.n[23] >= 12, JSON.stringify(rec.n));
  assert.ok(await env.KV.get('calib', 'json'));
});

test('Deye ส่งข้อมูลย้อนหลังมาว่าง: ไม่ทับข้อมูลเดิมที่ครบกว่า', async () => {
  const { mock, env } = await setup({ k: 0.95 });
  const full = { d: '2026-11-19', pv: Array(24).fill(2), ld: Array(24).fill(1), chg: Array(24).fill(0), buy: Array(24).fill(0), smax: Array(24).fill(50), n: Array(24).fill(12) };
  await env.KV.put('hist', JSON.stringify([full]));
  mock.framesEmpty = true;
  const r = await T.run(env, { trigger: 'morning', nowMs: MORNING });
  assert.notEqual(r.status, 'failed', r.msg);
  const rec = (await env.KV.get('hist', 'json')).find((d) => d.d === '2026-11-19');
  assert.equal(rec.pv[12], 2);
});

test('พยากรณ์ใช้เฉพาะ ECMWF และ ICON (GFS แม่นน้อยกว่าในทดสอบย้อนหลัง)', async () => {
  const { mock, env } = await setup({ k: 0.95 });
  await T.run(env, { trigger: 'evening', nowMs: EVENING });
  const urls = mock.urls.filter((u) => /open-meteo|forecast/.test(u));
  assert.ok(urls.length > 0);
  for (const u of urls) { const m = new URL(u).searchParams.get('models'); if (m) assert.equal(m, 'ecmwf_ifs025,icon_seamless'); }
});

test('ประวัติบอกช่วงที่แบตเต็มจนแผงลดกำลัง เพื่อไม่ให้ดูเหมือนพยากรณ์ผิด', async () => {
  const { env } = await setup({ k: 0.95, socFull: true, loadW: 1200 });
  await env.KV.put('log', JSON.stringify([{ ts: 1, trigger: 'evening', date: '2026-11-19', status: 'unchanged', pvKwh: 33 }]));
  await T.run(env, { trigger: 'evening', nowMs: EVENING });
  const e = (await env.KV.get('log', 'json')).find((l) => l.date === '2026-11-19');
  assert.equal(typeof e.actualPvKwh, 'number');
  assert.ok(Array.isArray(e.capped) && e.capped[0] >= 8 && e.capped[1] <= 16, JSON.stringify(e.capped));
  const html = await (await worker.fetch(req('/', { headers: { cookie: await login(env) } }), env)).text();
  assert.match(html, /แบตเต็มช่วง/);
});

test('วันที่แบตไม่เต็ม: ไม่มีหมายเหตุแบตเต็ม', async () => {
  const { env } = await setup({ k: 0.95 });
  await env.KV.put('log', JSON.stringify([{ ts: 1, trigger: 'evening', date: '2026-11-19', status: 'unchanged', pvKwh: 33 }]));
  await T.run(env, { trigger: 'evening', nowMs: EVENING });
  const e = (await env.KV.get('log', 'json')).find((l) => l.date === '2026-11-19');
  assert.equal(e.capped, undefined);
});

test('เก็บข้อมูลย้อนหลังรายวัน: ใส่ผลผลิตจริงและช่วงแบตเต็มในประวัติด้วย', async () => {
  const { env } = await setup({ k: 0.95, socFull: true, loadW: 1200 });
  await env.KV.put('log', JSON.stringify([{ ts: 1, trigger: 'evening', date: '2026-11-18', status: 'unchanged', pvKwh: 33 }]));
  const cookie = await login(env);
  const today = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
  const d = new Date(Date.parse(today) - 2 * 86400e3).toISOString().slice(0, 10);
  await env.KV.put('log', JSON.stringify([{ ts: 1, trigger: 'evening', date: d, status: 'unchanged', pvKwh: 33 }]));
  const r = await (await worker.fetch(post('/api/learn', { date: d }, { cookie }), env)).json();
  assert.equal(r.ok, true); assert.ok(Array.isArray(r.capped));
  const e = (await env.KV.get('log', 'json')).find((l) => l.date === d);
  assert.equal(typeof e.actualPvKwh, 'number'); assert.ok(Array.isArray(e.capped));
});

// ── รอบชาร์จเต็มเพื่อบาลานซ์เซลล์ ─────────────────────────────
const SAT_EVE_FOR_SUN = Date.parse('2026-11-21T14:30:00Z');
const SUN_EVE_FOR_MON = Date.parse('2026-11-22T14:30:00Z');
const SAT_MORNING = Date.parse('2026-11-20T22:00:00Z');
const fullDay = (d, hours = 3) => { const smax = Array(24).fill(60); for (let h = 12; h < 12 + hours; h++) smax[h] = 100; return { d, pv: Array(24).fill(1), ld: Array(24).fill(1), chg: Array(24).fill(0), buy: Array(24).fill(0), smax, n: Array(24).fill(12) }; };

test('ถึงรอบชาร์จเต็ม: เฉพาะวันหยุด และข้ามถ้า 6 วันก่อนหน้าแบตเต็มนานพอแล้ว', () => {
  const cfg = T.sanitizeConfig({});
  assert.equal(cfg.balanceWeekly, true);
  assert.equal(T.balanceDue([], '2026-11-21', cfg), true); // เสาร์
  assert.equal(T.balanceDue([], '2026-11-20', cfg), false); // ศุกร์
  assert.equal(T.balanceDue([fullDay('2026-11-18')], '2026-11-21', cfg), false);
  assert.equal(T.balanceDue([fullDay('2026-11-18', 1)], '2026-11-21', cfg), true); // เต็มแค่ชั่วโมงเดียว ไม่พอ
  assert.equal(T.balanceDue([fullDay('2026-11-14')], '2026-11-21', cfg), true); // เกิน 6 วันแล้ว
  assert.equal(T.balanceDue([], '2026-11-21', T.sanitizeConfig({ balanceWeekly: false })), false);
  assert.equal(T.lastFullDay([fullDay('2026-11-10'), fullDay('2026-11-18')], '2026-11-21'), '2026-11-18');
});

test('คืนวันศุกร์: ตั้งตารางวันเสาร์ให้ชาร์จเต็ม เก็บแดดตอนเช้า เติมจากสายช้า ๆ ตอนบ่าย และเก็บตารางเดิมไว้', async () => {
  const { mock, env } = await setup({ k: 0.95, tou: defaultTou(30) });
  const before = JSON.parse(JSON.stringify(mock.tou));
  const e = await T.run(env, { trigger: 'evening', nowMs: FRI_EVE_FOR_SAT });
  assert.equal(e.status, 'applied', e.msg); assert.ok(e.balance);
  const w = mock.writes.at(-1).timeUseSettingItems;
  const row = (t) => w.find((x) => x.time === t);
  assert.equal(row('09:00').soc, 100); assert.equal(row('09:00').enableGridCharge, false);
  assert.equal(row('12:00').soc, 100); assert.equal(row('12:00').enableGridCharge, true); assert.equal(row('12:00').power, 3000);
  assert.equal(row('17:00').soc, 20); assert.equal(row('17:00').enableGridCharge, false);
  const saved = await env.KV.get('balance:saved', 'json');
  assert.equal(saved.date, '2026-11-21'); assert.deepEqual(saved.items, before);
  assert.match(mock.telegram.at(-1), /บาลานซ์เซลล์/);
});

test('เช้าวันชาร์จเต็ม: รอบ 05:00 คงตารางชาร์จเต็มไว้ ไม่คืนค่า', async () => {
  const { mock, env } = await setup({ k: 0.95, tou: defaultTou(30) });
  await T.run(env, { trigger: 'evening', nowMs: FRI_EVE_FOR_SAT });
  const n = mock.writes.length;
  const m = await T.run(env, { trigger: 'morning', nowMs: SAT_MORNING });
  assert.notEqual(m.status, 'failed', m.msg); assert.ok(m.balance);
  assert.equal(mock.writes.length, n);
  assert.equal(mock.tou.find((x) => x.time === '12:00').enableGridCharge, true);
});

test('วันชาร์จเต็มแบตเต็มแล้ว: คืนวันเสาร์คืนตารางเดิมให้วันอาทิตย์ และบันทึกว่าเต็มกี่ชั่วโมง', async () => {
  const { mock, env } = await setup({ k: 0.95, tou: defaultTou(30) });
  const before = JSON.parse(JSON.stringify(mock.tou));
  await T.run(env, { trigger: 'evening', nowMs: FRI_EVE_FOR_SAT });
  mock.socFull = true; // วันเสาร์แบตเต็มทั้งวัน
  const e = await T.run(env, { trigger: 'evening', nowMs: SAT_EVE_FOR_SUN });
  assert.notEqual(e.status, 'failed', e.msg); assert.equal(e.balance, undefined);
  const now = mock.tou.map((x) => [x.time, x.soc, x.enableGridCharge]);
  assert.deepEqual(now.filter(([t]) => t !== '00:00' && t !== '22:00'), before.map((x) => [x.time, x.soc, x.enableGridCharge]).filter(([t]) => t !== '00:00' && t !== '22:00'));
  assert.equal(await env.KV.get('balance:saved'), null);
  const sat = (await env.KV.get('log', 'json')).find((l) => l.date === '2026-11-21' && l.balance);
  assert.ok(sat.balance.fullHours >= 2, JSON.stringify(sat.balance));
});

test('วันเสาร์แบตไม่เต็ม: ลองชาร์จเต็มอีกวันอาทิตย์ แล้วคืนตารางเดิมก่อนวันจันทร์', async () => {
  const { mock, env } = await setup({ k: 0.95, tou: defaultTou(30) });
  const before = JSON.parse(JSON.stringify(mock.tou));
  await T.run(env, { trigger: 'evening', nowMs: FRI_EVE_FOR_SAT });
  const sun = await T.run(env, { trigger: 'evening', nowMs: SAT_EVE_FOR_SUN });
  assert.ok(sun.balance); assert.equal((await env.KV.get('balance:saved', 'json')).date, '2026-11-22');
  assert.deepEqual((await env.KV.get('balance:saved', 'json')).items, before);
  mock.socFull = true;
  const mon = await T.run(env, { trigger: 'evening', nowMs: SUN_EVE_FOR_MON });
  assert.equal(mon.balance, undefined);
  assert.equal(mock.tou.find((x) => x.time === '12:00').enableGridCharge, false);
  assert.equal(await env.KV.get('balance:saved'), null);
});

test('คืนตารางก่อนวันทำงานไม่สำเร็จ: แจ้งทันทีว่าต้องปิดการชาร์จจากสายช่วงบ่ายเอง แม้เป้ากลางคืนตรงแผน', async () => {
  const { mock, env } = await setup({ k: 0.95, tou: defaultTou(20) });
  await T.run(env, { trigger: 'evening', nowMs: FRI_EVE_FOR_SAT });
  await T.run(env, { trigger: 'evening', nowMs: SAT_EVE_FOR_SUN });
  mock.deviceMissing = 999;
  await env.KV.put('deye:tou', JSON.stringify({ items: mock.tou, at: 1 }));
  const n = mock.telegram.length;
  const mon = await T.run(env, { trigger: 'evening', nowMs: SUN_EVE_FOR_MON });
  assert.equal(mon.status, 'failed'); assert.equal(mon.note, undefined);
  assert.equal(mock.telegram.length, n + 1);
  assert.match(mock.telegram.at(-1), /ปิด Grid Charge ช่วงนั้นเอง/);
  assert.match(mock.telegram.at(-1), /12:00/);
});

test('ปิดรอบชาร์จเต็มในหน้าตั้งค่า: คืนวันศุกร์ไม่แตะช่วงกลางวัน', async () => {
  const { mock, env } = await setup({ k: 0.95, tou: defaultTou(30) }, { mode: 'auto', balanceWeekly: false });
  const e = await T.run(env, { trigger: 'evening', nowMs: FRI_EVE_FOR_SAT });
  assert.equal(e.balance, undefined);
  assert.ok(mock.tou.every((x) => x.time === '00:00' || x.time === '22:00' || x.enableGridCharge === false));
  const cookie = await login(env);
  const html = await (await worker.fetch(req('/', { headers: { cookie } }), env)).text();
  assert.match(html, /balanceBlock/);
  const r = await (await worker.fetch(post('/api/config', { balanceWeekly: true }, { cookie }), env)).json();
  assert.equal(r.cfg.balanceWeekly, true);
  const st = await (await worker.fetch(req('/api/state', { headers: { cookie } }), env)).json();
  assert.equal(st.balance.enabled, true);
});

test('สั่งชาร์จเต็มเอง: บังคับวันเสาร์แม้สัปดาห์นั้นแบตเคยเต็มแล้ว และหมดอายุเมื่อเลยวัน', async () => {
  const { mock, env } = await setup({ k: 0.95, tou: defaultTou(30) });
  await env.KV.put('hist', JSON.stringify([fullDay('2026-11-19')]));
  await env.KV.put('balance:force', '2026-11-21');
  const e = await T.run(env, { trigger: 'evening', nowMs: FRI_EVE_FOR_SAT });
  assert.ok(e.balance, JSON.stringify(e));
  assert.equal(mock.tou.find((x) => x.time === '12:00').enableGridCharge, true);
  mock.socFull = true;
  await T.run(env, { trigger: 'evening', nowMs: SAT_EVE_FOR_SUN });
  await T.run(env, { trigger: 'evening', nowMs: SUN_EVE_FOR_MON });
  assert.equal(await env.KV.get('balance:force'), null);
  assert.equal(mock.tou.find((x) => x.time === '12:00').enableGridCharge, false);
});

test('ปุ่มชาร์จเต็ม: รับเฉพาะวันหยุดใน 14 วันข้างหน้า และยกเลิกได้', async () => {
  const { env } = await setup({ k: 0.95 });
  const cookie = await login(env);
  const realNow = Date.now; Date.now = () => EVENING; // พฤหัส 19 พ.ย. 21:30
  try {
    const bad = await worker.fetch(post('/api/balance', { date: '2026-11-20' }, { cookie }), env);
    assert.equal(bad.status, 400); assert.match((await bad.json()).error, /Off-Peak/);
    assert.equal((await worker.fetch(post('/api/balance', { date: '2026-12-26' }, { cookie }), env)).status, 400);
    const ok = await (await worker.fetch(post('/api/balance', { date: '2026-11-21' }, { cookie }), env)).json();
    assert.equal(ok.forced, '2026-11-21'); assert.equal(await env.KV.get('balance:force'), '2026-11-21');
    const st = await (await worker.fetch(req('/api/state', { headers: { cookie } }), env)).json();
    assert.equal(st.balance.forced, '2026-11-21'); assert.equal(st.balance.next, '2026-11-21'); assert.equal(st.balance.nextOffPeak, '2026-11-21');
    await worker.fetch(post('/api/balance', { cancel: true }, { cookie }), env);
    assert.equal(await env.KV.get('balance:force'), null);
  } finally { Date.now = realNow; }
  assert.equal((await worker.fetch(post('/api/balance', { date: '2026-11-21' }), env)).status, 401);
});
