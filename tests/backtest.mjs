// ทดสอบย้อนหลัง: เทียบสูตรเดิม สูตรใหม่ (เรียนรู้จากสถิติ) และไม่ชาร์จจากกริดเลย บนข้อมูลจริงของบ้านคุณ
// รูปแบบไฟล์: { "days": [{ "d": "YYYY-MM-DD", "w": 0|1 (วันหยุด), "soc9": SOC 09:00, "gc": ชาร์จจากกริดคืนก่อน kWh,
//   "pv": [kWh ชั่วโมง 6..18], "ld": [kWh ชั่วโมง 0..23], "m": "1101..." (1 = ชั่วโมงนั้นแผงไม่ถูกจำกัด, ชั่วโมง 6..18),
//   "f": [[ecmwf 6..18], [gfs 6..18], [icon 6..18]] (= รังสีพยากรณ์ล่วงหน้า 1 วัน /1000 × 10 × 0.78), "buyPk": kWh ที่ซื้อ 09–22 }]}
import { readFileSync } from 'node:fs';
const src = readFileSync(new URL('../src/planner.js', import.meta.url), 'utf8');
const P = new Function(src + '\nreturn { DEFAULT_CONFIG, sanitizeConfig, learnStats, computePlan, costOf, simulate, isOffPeakDay, offPeakPrice, peakPrice, median };')();
// ใช้ข้อมูลของบ้านคุณเอง: node tests/backtest.mjs path/to/history.json (รูปแบบดูหัวไฟล์นี้)
const file = process.argv[2];
if (!file) { console.log('ใส่ไฟล์ข้อมูลย้อนหลัง: node tests/backtest.mjs path/to/history.json'); process.exit(0); }
const data = JSON.parse(readFileSync(file, 'utf8')).days;
const MODELS = ['ecmwf_ifs025', 'gfs_seamless', 'icon_seamless'];
const CHARGE_KW = 3.3;

const userCfg = P.sanitizeConfig({ kwp: 14, pr: 0.78, dayLoadKw: 1.5, eveningLoadKw: 4, minTarget: 30, maxTarget: 95, maxChargeA: 50, mode: 'auto' });
const newCfg = P.sanitizeConfig({ ...userCfg, minTarget: 20 });
const unit = (c) => (c.kwp * c.pr) / 1000;

const hist = [], fcPrev = {};
for (const d of data) {
  const z = () => Array(24).fill(0);
  const rec = { d: d.d, pv: z(), ld: d.ld.slice(), chg: z(), buy: z(), smax: Array(24).fill(50), n: Array(24).fill(12) };
  fcPrev[d.d] = {};
  MODELS.forEach((m) => (fcPrev[d.d][m] = Array(24).fill(0)));
  for (let i = 0; i < 13; i++) {
    const h = i + 6;
    rec.pv[h] = d.pv[i];
    if (d.m[i] === '0') { rec.smax[h] = 100; rec.chg[h] = 99; }
    MODELS.forEach((m, k) => (fcPrev[d.d][m][h] = (d.f[k][i] / 7.8) * 1000));
  }
  hist.push(rec);
}

function forecastDay(date, cfg, calib) {
  const models = MODELS.map((name) => {
    const c = calib && calib.models[name];
    const mid = c ? c.q[2] : calib && calib.pooled ? calib.pooled : 1;
    const pv = fcPrev[date][name].map((g) => Math.min((g / 1000) * cfg.kwp * cfg.pr * mid, cfg.maxPvKw));
    return { name, pv, spread: c ? c.q.map((x) => x / c.q[2]) : null, kwh: pv.reduce((s, v) => s + v, 0) };
  });
  const pv = Array.from({ length: 24 }, (_, h) => P.median(models.map((m) => m.pv[h])));
  return { date, pv, models, pvKwh: pv.reduce((s, v) => s + v, 0), pvMin: Math.min(...models.map((m) => m.kwh)), pvMax: Math.max(...models.map((m) => m.kwh)), cloudAvg: 0, rainMax: 0 };
}

function truth(d) {
  const gmed = Array.from({ length: 24 }, (_, h) => P.median(MODELS.map((m) => fcPrev[d.d][m][h])));
  let a = 0, f = 0;
  for (let i = 0; i < 13; i++) if (d.m[i] === '1' && i + 6 >= 7 && i + 6 <= 17) { a += d.pv[i]; f += gmed[i + 6] * unit(userCfg); }
  const ratio = f >= 3 ? a / f : 0.56;
  const pv = Array(24).fill(0);
  for (let i = 0; i < 13; i++) pv[i + 6] = d.m[i] === '1' ? d.pv[i] : Math.max(d.pv[i], gmed[i + 6] * unit(userCfg) * ratio);
  return { day: { date: d.d, pv }, calib: { load: d.ld, chargeKw: CHARGE_KW } };
}

const rows = [];
const policies = ['actual', 'old', 'new', 'solar20'];
const sum = Object.fromEntries(policies.map((p) => [p, { night: 0, peak: 0, cost: 0, wasted: 0 }]));
for (const d of data) {
  if (d.d < '2026-10-28' || P.isOffPeakDay(d.d, userCfg)) continue;
  const past = hist.filter((h) => h.d < d.d);
  const calib = P.learnStats(past, fcPrev, newCfg);
  calib.chargeKw = CHARGE_KW;
  const targets = {
    actual: Math.max(20, Math.min(100, d.soc9)),
    old: P.computePlan(forecastDay(d.d, userCfg, null), userCfg, 20, null).target,
    new: P.computePlan(forecastDay(d.d, newCfg, calib), newCfg, 20, calib).target,
    solar20: 20,
  };
  const t = truth(d);
  const row = { d: d.d.slice(5), fc: +forecastDay(d.d, newCfg, calib).pvKwh.toFixed(1), real: +t.day.pv.reduce((s, v) => s + v, 0).toFixed(1) };
  for (const p of policies) {
    const c = P.costOf(targets[p], t.day, newCfg, 20, t.calib);
    sum[p].night += c.buyKwh; sum[p].peak += c.sim.importKwh; sum[p].cost += c.total; sum[p].wasted += c.sim.curtailedKwh;
    row[p] = targets[p];
  }
  rows.push(row);
}
console.table(rows);
const n = rows.length;
console.log(`วันทำงานที่ทดสอบ ${n} วัน (เริ่มแบต 20% ตอน 22:00)`);
console.table(Object.fromEntries(policies.map((p) => [p, {
  'ชาร์จกริดกลางคืน kWh/วัน': +(sum[p].night / n).toFixed(1),
  'ซื้อไฟ Peak kWh/วัน': +(sum[p].peak / n).toFixed(1),
  'ไฟกริดรวม kWh/วัน': +((sum[p].night + sum[p].peak) / n).toFixed(1),
  'แดดล้นทิ้ง kWh/วัน': +(sum[p].wasted / n).toFixed(1),
  'ค่าไฟส่วนนี้ บาท/วัน': +(sum[p].cost / n).toFixed(1),
}])));
const last = P.learnStats(hist, fcPrev, newCfg);
console.log('calib', JSON.stringify({ pooled: last.pooled, models: last.models, stats: last.stats, load: last.load }));
