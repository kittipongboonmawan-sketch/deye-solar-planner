// ─────────────────────────────────────────────────────────────
// ตัวคำนวณเป้าชาร์จ: ไม่พึ่งเครือข่าย ทดสอบได้ และใช้ร่วมกับหน้าตัวอย่าง
// ─────────────────────────────────────────────────────────────

const DEFAULT_CONFIG = {
  mode: 'observe', // observe = คำนวณอย่างเดียว, auto = สั่ง Inverter เอง
  lat: 13.7563, lon: 100.5018, // ค่าเริ่มต้นกรุงเทพฯ ผู้ใช้กดใช้ตำแหน่งบ้านในหน้าตั้งค่า
  kwp: 10, tilt: 15, azimuth: 0, pr: 0.78, maxPvKw: 10,
  dayLoadKw: 0.8, eveningLoadKw: 1.5,
  capacityKwh: 16.08, floorSoc: 20, minTarget: 30, maxTarget: 95, baselineTarget: 75,
  maxChargeA: 50, batteryV: 51.2, roundTrip: 0.9,
  peakBase: 5.7982, offPeakBase: 2.6369, ft: 0.1623, wearCost: 0.5,
  peakStart: 9, peakEnd: 22,
  holidays: [],
  balanceWeekly: true, // ชาร์จเต็มสัปดาห์ละครั้งในวันหยุดเพื่อให้ BMS บาลานซ์เซลล์
  balanceChargeW: 3000, // กำลังเติมจากสายช่วงบ่ายของวันบาลานซ์ (W) ยิ่งต่ำยิ่งถนอมแบต
};

// [ค่าต่ำสุด, ค่าสูงสุด] ของค่าตัวเลขที่รับจากหน้าตั้งค่า
const CONFIG_LIMITS = {
  lat: [-90, 90], lon: [-180, 180],
  kwp: [0.5, 60], tilt: [0, 90], azimuth: [-180, 180], pr: [0.4, 1], maxPvKw: [1, 60],
  dayLoadKw: [0, 30], eveningLoadKw: [0, 30],
  capacityKwh: [1, 200], floorSoc: [20, 60], minTarget: [20, 100], maxTarget: [20, 100], baselineTarget: [20, 100],
  maxChargeA: [5, 240], batteryV: [40, 60], roundTrip: [0.7, 1],
  peakBase: [0, 20], offPeakBase: [0, 20], ft: [-2, 5], wearCost: [0, 5],
  balanceChargeW: [500, 10000],
};

// ปฏิทินวัน Off-Peak อัตรา TOU ตามประกาศ PEA (นอกจากเสาร์–อาทิตย์) แยกตามปี ค.ศ.
// ที่มา: https://www.pea.co.th/announcements/off-peak-calendar ฉบับลงวันที่ 24 ธ.ค. 2568
// กติกาของ PEA: วันแรงงานเป็น Off-Peak แทนวันพืชมงคล, วันหยุดชดเชยและวันหยุดพิเศษตามมติ ครม. คิดเป็น Peak ปกติ
const PEA_OFFPEAK = {
  2026: ['01-01', '03-03', '04-06', '04-13', '04-14', '04-15', '05-01', '05-04', '06-03', '07-28', '07-29', '07-30', '08-12', '10-13', '10-23', '12-10', '12-31'],
};
// ปีที่ PEA ยังไม่ออกปฏิทิน: ใช้วันหยุดราชการที่วันที่คงที่ตามกติกาเดียวกัน ส่วนวันหยุดทางจันทรคติให้เพิ่มเองในหน้าตั้งค่า
const FIXED_HOLIDAYS = ['01-01', '04-06', '04-13', '04-14', '04-15', '05-01', '05-04', '06-03', '07-28', '08-12', '10-13', '10-23', '12-05', '12-10', '12-31'];

const SOC_STEP = 5;
const VAT = 1.07;
// พยากรณ์แดดคลาดเคลื่อนได้ จึงคิดค่าใช้จ่ายเฉลี่ยจากทุกแบบจำลอง แต่ละแบบจำลองมี 3 กรณี: แดดน้อยกว่าคาดมาก, ตามคาด, มากกว่าคาด
const PV_SCENARIOS = [[0.5, 0.25], [1, 0.5], [1.2, 0.25]];

function sanitizeConfig(input, base = DEFAULT_CONFIG) {
  const out = { ...DEFAULT_CONFIG, ...base };
  const src = input && typeof input === 'object' ? input : {};
  for (const [key, [lo, hi]] of Object.entries(CONFIG_LIMITS)) {
    if (src[key] === undefined || src[key] === '' || src[key] === null) continue;
    const n = Number(src[key]);
    if (Number.isFinite(n)) out[key] = Math.min(hi, Math.max(lo, n));
  }
  if (src.mode === 'observe' || src.mode === 'auto') out.mode = src.mode;
  if (typeof src.balanceWeekly === 'boolean') out.balanceWeekly = src.balanceWeekly;
  if (Array.isArray(src.holidays)) {
    out.holidays = [...new Set(src.holidays.map(String).map((s) => s.trim()).filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s)))].sort().slice(0, 60);
  }
  out.minTarget = Math.max(out.minTarget, out.floorSoc);
  out.maxTarget = Math.max(out.maxTarget, out.minTarget);
  return out;
}

const peakPrice = (c) => (c.peakBase + c.ft) * VAT;
const offPeakPrice = (c) => (c.offPeakBase + c.ft) * VAT;

function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function isOffPeakDay(dateStr, cfg) {
  const dow = new Date(dateStr + 'T00:00:00Z').getUTCDay();
  if (dow === 0 || dow === 6 || (cfg.holidays || []).includes(dateStr)) return true;
  const official = PEA_OFFPEAK[Number(dateStr.slice(0, 4))];
  return (official || FIXED_HOLIDAYS).includes(dateStr.slice(5));
}

// วันจันทร์–ศุกร์ที่เป็น Off-Peak ทั้งวันในช่วงข้างหน้า และบอกว่ามาจากปฏิทิน PEA หรือจากกติกาทั่วไป
function upcomingOffPeak(fromDate, days, cfg) {
  const out = [];
  for (let i = 0; i < days; i++) {
    const d = addDays(fromDate, i), dow = new Date(d + 'T00:00:00Z').getUTCDay();
    if (dow === 0 || dow === 6 || !isOffPeakDay(d, cfg)) continue;
    out.push({ date: d, source: (cfg.holidays || []).includes(d) ? 'user' : PEA_OFFPEAK[Number(d.slice(0, 4))] ? 'pea' : 'rule' });
  }
  return out;
}

// เตือนเช็กค่า Ft: วันที่ 20 ก่อนงวดใหม่ และวันแรกของงวด (งวดเริ่ม 1 ม.ค., 1 พ.ค., 1 ก.ย.)
function ftReminder(dateStr, ft) {
  const md = dateStr.slice(5), y = Number(dateStr.slice(0, 4));
  const periods = { '01': ['ม.ค.–เม.ย.', 'ม.ค.'], '05': ['พ.ค.–ส.ค.', 'พ.ค.'], '09': ['ก.ย.–ธ.ค.', 'ก.ย.'] };
  const ahead = { '12-20': ['01', y + 1], '04-20': ['05', y], '08-20': ['09', y] }[md];
  const start = { '01-01': '01', '05-01': '05', '09-01': '09' }[md];
  const now = `ค่าในแอปตอนนี้ ${ft} บาท/หน่วย (${Math.round(ft * 10000) / 100} สตางค์)`;
  const todo = 'เช็กประกาศ กกพ. ถ้าค่าเปลี่ยน ให้แก้ในแท็บตั้งค่าของแอป';
  if (ahead) {
    const [name, short] = periods[ahead[0]];
    return `Deye: ค่า Ft งวด ${name} ${ahead[1] + 543} จะเริ่ม 1 ${short} ${now} ${todo}`;
  }
  if (start) return `Deye: วันนี้เริ่มค่า Ft งวด ${periods[start][0]} ${y + 543} ${now} ${todo}`;
  return null;
}

// เตือนเมื่ออ่านค่าจาก Inverter ไม่ได้ หรือข้อมูลไม่อัปเดตเกิน 1 ชั่วโมง
function liveWarning(live, nowMs) {
  if (!live || live.error) return 'Deye: อ่านค่าสดจาก Inverter ไม่ได้ ระบบวางแผนต่อโดยถือว่าแบตอยู่ที่ SOC ต่ำสุด เช็กว่า Logger ออนไลน์อยู่ในแอป Deye Cloud';
  if (typeof live.updatedAt !== 'number' || live.updatedAt <= 0) return null;
  const t = live.updatedAt > 1e12 ? live.updatedAt / 1000 : live.updatedAt;
  const mins = Math.round((nowMs / 1000 - t) / 60);
  if (mins <= 60) return null;
  const ago = mins >= 120 ? `${Math.round(mins / 60)} ชั่วโมง` : `${mins} นาที`;
  return `Deye: ข้อมูลจาก Inverter ไม่อัปเดตมา ${ago} Logger อาจหลุด Wi-Fi คำสั่งตั้งค่าอาจไปไม่ถึง Inverter เช็กไฟสถานะที่ Logger`;
}

// เตือนเมื่อรอบอัตโนมัติก่อนหน้าหายไป (ห่างกันปกติไม่เกิน 16.5 ชั่วโมง)
function missedRunWarning(log, nowMs) {
  const last = (log || []).find((l) => l.trigger === 'evening' || l.trigger === 'morning');
  if (!last || nowMs - last.ts <= 20 * 3600e3) return null;
  return `Deye: รอบอัตโนมัติก่อนหน้าไม่ได้ทำงาน รอบล่าสุดที่ทำงานคือ ${Math.round((nowMs - last.ts) / 3600e3)} ชั่วโมงก่อน เช็ก Cron Triggers ใน Cloudflare`;
}

// แปลงผล Open-Meteo เป็นข้อมูลรายวัน รองรับหลายแบบจำลองพร้อมกัน (ชื่อตัวแปรต่อท้ายด้วยชื่อแบบจำลอง)
// ค่ารังสีที่ป้ายเวลา T คือค่าเฉลี่ยของชั่วโมงก่อนหน้า จึงใช้ป้าย h+1 แทนชั่วโมง h→h+1
const median = (a) => { const v = a.filter((x) => typeof x === 'number').sort((x, y) => x - y); if (!v.length) return null; const m = v.length >> 1; return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };
// ตัวคูณจากสถิติของแบบจำลองหนึ่ง: ค่ากลาง และการกระจาย 5 ระดับเทียบค่ากลาง
function modelCalib(calib, name) {
  const m = calib && calib.models && calib.models[name];
  if (m && Array.isArray(m.q) && m.q.length === 5 && m.q[2] > 0) return { mid: m.q[2], spread: m.q.map((x) => x / m.q[2]) };
  if (calib && calib.pooled > 0) return { mid: calib.pooled, spread: null };
  return { mid: 1, spread: null };
}

function parseForecast(raw, cfg, calib) {
  const H = raw && raw.hourly, t = H && H.time;
  if (!Array.isArray(t) || !t.length) throw new Error('ข้อมูลพยากรณ์อากาศไม่ครบ');
  const gtiKeys = Object.keys(H).filter((k) => k.startsWith('global_tilted_irradiance') && Array.isArray(H[k]));
  const cloudKeys = Object.keys(H).filter((k) => k.startsWith('cloud_cover') && Array.isArray(H[k]));
  const rainKeys = Object.keys(H).filter((k) => k.startsWith('precipitation_probability') && Array.isArray(H[k]));
  if (!gtiKeys.length) throw new Error('ไม่มีข้อมูลความเข้มแสงแดด');
  const name = (k) => k.replace(/^global_tilted_irradiance_?/, '') || 'default';
  const days = {};
  t.forEach((iso, i) => {
    const date = iso.slice(0, 10), h = Number(iso.slice(11, 13));
    const d = (days[date] = days[date] || { date, byModel: {}, cloud: Array(24).fill(null), rain: Array(24).fill(null) });
    for (const k of gtiKeys) {
      const n = name(k), c = modelCalib(calib, n);
      const m = (d.byModel[n] = d.byModel[n] || { pv: Array(24).fill(0), hours: 0, spread: c.spread });
      const g = H[k][i + 1];
      if (typeof g === 'number') { m.pv[h] = Math.min((g / 1000) * cfg.kwp * cfg.pr * c.mid, cfg.maxPvKw); m.hours += 1; }
    }
    d.cloud[h] = median(cloudKeys.map((k) => H[k][i]));
    d.rain[h] = median(rainKeys.map((k) => H[k][i + 1]));
  });
  return Object.values(days).map((d) => {
    // ใช้เฉพาะแบบจำลองที่มีข้อมูลครบวัน และมีค่ารังสีจริง (บางแบบจำลองไม่ส่งค่ารังสีมา)
    const models = Object.entries(d.byModel)
      .filter(([, m]) => m.hours >= 20 && m.pv.reduce((s, v) => s + v, 0) > 0.1)
      .map(([n, m]) => ({ name: n, pv: m.pv, spread: m.spread, kwh: m.pv.reduce((s, v) => s + v, 0) }));
    if (!models.length) return null;
    const pv = Array.from({ length: 24 }, (_, h) => median(models.map((m) => m.pv[h])));
    const daylight = (a) => { const v = a.slice(8, 17).filter((x) => x !== null); return v.length ? v : [0]; };
    const c = daylight(d.cloud), r = daylight(d.rain);
    return {
      date: d.date, pv, models, pvKwh: pv.reduce((s, v) => s + v, 0),
      pvMin: Math.min(...models.map((m) => m.kwh)), pvMax: Math.max(...models.map((m) => m.kwh)),
      cloudAvg: c.reduce((s, v) => s + v, 0) / c.length, rainMax: Math.max(...r),
    };
  }).filter(Boolean);
}

// ─────────────────────────────────────────────────────────────
// เรียนรู้จากสถิติจริงของ Inverter
// ─────────────────────────────────────────────────────────────
const LEARN_DAYS = 35;
const RATIO_OK = [0.2, 1.4]; // ช่วงสัดส่วนผลิตจริงต่อพยากรณ์ที่ยอมรับได้
const r2 = (v) => Math.round(v * 100) / 100;
const qtl = (sorted, p) => { const i = (sorted.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i); return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo); };

// รวมเฟรม ~5 นาทีของ Deye เป็นรายชั่วโมงตามเวลาไทย (kWh) คิดจากช่วงห่างจริงของเฟรม ไม่เกิน 15 นาที
function dayRecord(frames, date) {
  const rows = (frames || []).map((f) => {
    const raw = Number(f.timeStamp);
    return { f, t: raw > 1e12 ? raw / 1000 : raw };
  }).filter((r) => Number.isFinite(r.t) && r.t > 0).sort((a, b) => a.t - b.t);
  const z = () => Array(24).fill(0);
  const rec = { d: date, pv: z(), ld: z(), chg: z(), buy: z(), smax: Array(24).fill(null), n: z() };
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  rows.forEach(({ f, t }, i) => {
    const iso = new Date((t + 7 * 3600) * 1000).toISOString();
    if (iso.slice(0, 10) !== date) return;
    const h = Number(iso.slice(11, 13));
    const dt = Math.min(rows[i + 1] ? rows[i + 1].t - t : 300, 900) / 3600 / 1000;
    rec.n[h] += 1;
    rec.pv[h] += Math.max(0, num(f.generationPower)) * dt;
    rec.ld[h] += Math.max(0, num(f.consumptionPower)) * dt;
    rec.buy[h] += Math.max(0, num(f.purchasePower)) * dt;
    rec.chg[h] += Math.max(0, -num(f.batteryPower)) * dt; // batteryPower ติดลบ = กำลังชาร์จ
    if (typeof f.batterySOC === 'number') rec.smax[h] = Math.max(rec.smax[h] ?? 0, f.batterySOC);
  });
  for (const k of ['pv', 'ld', 'chg', 'buy']) rec[k] = rec[k].map(r2);
  return rec;
}

// แปลงผลพยากรณ์ย้อนหลัง (previous runs) เป็น { วันที่: { แบบจำลอง: รังสีรายชั่วโมง h→h+1 } }
function parsePrevRuns(raw) {
  const H = raw && raw.hourly, t = H && H.time, out = {};
  if (!Array.isArray(t)) return out;
  const keys = Object.keys(H).filter((k) => k.startsWith('global_tilted_irradiance_previous_day1') && Array.isArray(H[k]));
  t.forEach((iso, i) => {
    const date = iso.slice(0, 10), h = Number(iso.slice(11, 13));
    for (const k of keys) {
      const n = k.replace(/^global_tilted_irradiance_previous_day1_?/, '') || 'default';
      const day = (out[date] = out[date] || {});
      (day[n] = day[n] || Array(24).fill(null))[h] = typeof H[k][i + 1] === 'number' ? H[k][i + 1] : null;
    }
  });
  return out;
}

// สรุปสถิติจากข้อมูลจริง: ผลิตจริงเทียบพยากรณ์ (เฉพาะชั่วโมงที่แผงไม่ถูกจำกัดเพราะแบตเต็ม), ไฟบ้านรายชั่วโมง, อัตราชาร์จจากแผง
function learnStats(hist, fcPrev, cfg) {
  const days = (hist || []).filter((d) => d && Array.isArray(d.pv) && d.pv.length === 24)
    .sort((a, b) => (a.d < b.d ? -1 : 1)).slice(-LEARN_DAYS);
  if (!days.length) return null;
  const unit = (cfg.kwp * cfg.pr) / 1000;
  const good = (d, h) => d.n[h] >= 6;
  let chargeKw = 0;
  days.forEach((d) => { for (let h = 9; h <= 15; h++) if (good(d, h)) chargeKw = Math.max(chargeKw, Math.min(d.chg[h], d.pv[h] - d.ld[h] + 0.1)); });
  chargeKw = r2(Math.max(chargeKw, 0));
  const free = (d, h) => good(d, h) && d.smax[h] !== null && (d.smax[h] < 97 || d.pv[h] + 0.15 < d.ld[h]) && d.chg[h] < 0.85 * chargeKw;
  const ratios = {}, pooledA = {}, pooledF = {};
  for (const d of days) {
    const fc = fcPrev && fcPrev[d.d];
    if (!fc) continue;
    for (const [name, gti] of Object.entries(fc)) {
      let a = 0, f = 0;
      for (let h = 7; h <= 17; h++) if (typeof gti[h] === 'number' && free(d, h)) { a += d.pv[h]; f += gti[h] * unit; }
      if (f < 3) continue;
      (ratios[name] = ratios[name] || []).push(a / f);
      pooledA[name] = (pooledA[name] || 0) + a; pooledF[name] = (pooledF[name] || 0) + f;
    }
  }
  const models = {};
  let sumA = 0, sumF = 0;
  for (const [name, list] of Object.entries(ratios)) {
    if (list.length < 8) continue;
    const s = [...list].sort((x, y) => x - y);
    const q = [0.1, 0.3, 0.5, 0.7, 0.9].map((p) => Math.round(qtl(s, p) * 1000) / 1000);
    if (q[2] < RATIO_OK[0] || q[2] > RATIO_OK[1]) continue; // ค่าผิดปกติ (เช่น Logger หลุดหลายวัน) ไม่เอามาใช้
    models[name] = { n: s.length, q };
    sumA += pooledA[name]; sumF += pooledF[name];
  }
  // ไฟบ้านรายชั่วโมงของวันทำงาน: ค่าเฉลี่ยหลังตัดค่าสูงสุด 20% (กันวันชาร์จรถกลางวันดึงค่าขึ้น)
  const workdays = days.filter((d) => !isOffPeakDay(d.d, cfg) && d.n.slice(9, 22).every((n) => n >= 6)).slice(-28);
  const load = workdays.length >= 7 ? Array.from({ length: 24 }, (_, h) => {
    const v = workdays.map((d) => d.ld[h]).sort((x, y) => x - y);
    const keep = v.slice(0, v.length - Math.floor(v.length * 0.2));
    return r2(Math.min(30, keep.reduce((s, x) => s + x, 0) / keep.length));
  }) : null;
  // ตัวเลขสรุปสำหรับหน้าแอป
  const recent = days.slice(-14);
  const byDate = Object.fromEntries(days.map((d) => [d.d, d]));
  const nightGrid = recent.filter((d) => !isOffPeakDay(d.d, cfg) && byDate[addDays(d.d, -1)]).map((d) => {
    const p = byDate[addDays(d.d, -1)];
    return p.chg[22] + p.chg[23] + d.chg.slice(0, 7).reduce((s, x) => s + x, 0);
  });
  const mid = sumF ? sumA / sumF : null;
  const wasted = recent.map((d) => {
    const fc = fcPrev && fcPrev[d.d];
    if (!fc || !mid) return null;
    let w = 0;
    for (let h = 8; h <= 16; h++) {
      if (!good(d, h) || free(d, h) || d.smax[h] === null || d.smax[h] < 97) continue;
      const g = median(Object.values(fc).map((a) => a[h]));
      if (typeof g === 'number') w += Math.max(0, g * unit * mid - d.pv[h]);
    }
    return w;
  }).filter((x) => x !== null);
  const avg = (a) => (a.length ? r2(a.reduce((s, x) => s + x, 0) / a.length) : null);
  return {
    at: Date.now(), days: days.length, from: days[0].d, to: days[days.length - 1].d,
    chargeKw: chargeKw >= 0.5 ? Math.min(chargeKw, 15) : null, models, pooled: mid ? Math.round(mid * 1000) / 1000 : null, load,
    stats: {
      pvKwh: avg(recent.filter((d) => d.n.slice(7, 18).every((n) => n >= 6)).map((d) => d.pv.reduce((s, x) => s + x, 0))),
      peakLoadKwh: avg(workdays.slice(-14).map((d) => d.ld.slice(9, 22).reduce((s, x) => s + x, 0))),
      nightGridKwh: avg(nightGrid), wastedKwh: avg(wasted),
    },
  };
}

// สรุปรายวันสำหรับกราฟ: แผงผลิต, ไฟบ้าน และไฟที่ซื้อช่วง 09:00–22:00 (ข้ามวันที่ข้อมูลขาด)
function dailySummary(hist, cfg, days = 14) {
  const sum = (a, from, to) => r2(a.slice(from, to).reduce((s, x) => s + x, 0));
  return (hist || []).filter((d) => d && Array.isArray(d.pv) && d.n.slice(7, 22).every((n) => n >= 6)).slice(-days).map((d) => ({
    d: d.d, off: isOffPeakDay(d.d, cfg), pv: sum(d.pv, 0, 24), load: sum(d.ld, cfg.peakStart, cfg.peakEnd), buy: sum(d.buy, cfg.peakStart, cfg.peakEnd),
  }));
}

function skyLabel(pvKwh, kwp, calib) {
  // ใช้สภาพฟ้าก่อนปรับด้วยสถิติ เพื่อให้ป้ายแดดดี/เมฆมากเทียบกับพยากรณ์ปกติ
  const y = pvKwh / kwp / (calib && calib.pooled ? calib.pooled : 1);
  if (y >= 3.6) return { key: 'sun', text: 'แดดดี' };
  if (y >= 2.2) return { key: 'part', text: 'มีเมฆบางส่วน' };
  return { key: 'cloud', text: 'เมฆมาก' };
}

const loadAt = (h, cfg, calib) => (calib && calib.load ? calib.load[h] : h < 17 ? cfg.dayLoadKw : cfg.eveningLoadKw);

// จำลองแบตเตอรี่ทีละชั่วโมงในช่วง Peak เริ่มจาก SOC ที่กำหนด
function simulate(target, day, cfg, calib) {
  const cap = cfg.capacityKwh, eta = Math.sqrt(cfg.roundTrip);
  const floorE = (cap * cfg.floorSoc) / 100;
  const maxChargeKw = calib && calib.chargeKw ? calib.chargeKw : (cfg.maxChargeA * cfg.batteryV) / 1000;
  let e = (cap * target) / 100, importKwh = 0, curtailedKwh = 0;
  const series = [];
  for (let h = cfg.peakStart; h < cfg.peakEnd; h++) {
    const pv = day.pv[h], load = loadAt(h, cfg, calib), net = pv - load;
    let imp = 0;
    if (net >= 0) {
      const charge = Math.min(net, maxChargeKw, Math.max(0, cap - e) / eta);
      e += charge * eta;
      curtailedKwh += net - charge;
    } else {
      const need = -net;
      const discharge = Math.min(need, Math.max(0, e - floorE) * eta);
      e -= discharge / eta;
      imp = need - discharge;
      importKwh += imp;
    }
    series.push({ h, pv, load, soc: (e / cap) * 100, imp });
  }
  return { importKwh, curtailedKwh, endE: e, endSoc: (e / cap) * 100, series };
}

// ค่าใช้จ่ายรวมของการเลือกเป้า SOC หนึ่งค่า (บาท)
function costOf(target, day, cfg, startSoc, calib) {
  const eta = Math.sqrt(cfg.roundTrip), cap = cfg.capacityKwh;
  const off = offPeakPrice(cfg), peak = peakPrice(cfg);
  const sim = simulate(target, day, cfg, calib);
  const deltaKwh = ((target - startSoc) / 100) * cap;
  const buyKwh = deltaKwh > 0 ? deltaKwh / eta : 0;
  const nightCredit = deltaKwh < 0 ? -deltaKwh * eta * off : 0; // แบตจ่ายแทนไฟ Off-Peak ตอนกลางคืน
  const leftover = Math.max(0, sim.endE - (cap * cfg.floorSoc) / 100);
  const total = buyKwh * off + buyKwh * cfg.wearCost + sim.importKwh * peak - nightCredit - (leftover / eta) * off;
  return { total, buyKwh, buyCost: buyKwh * off, sim };
}

// ค่าใช้จ่ายเฉลี่ยจากทุกแบบจำลอง แต่ละแบบจำลองใช้การกระจายความคลาดเคลื่อนจากสถิติจริง (ถ้ามี) ไม่งั้นใช้ 3 กรณีมาตรฐาน
function expectedCost(target, day, cfg, startSoc, calib) {
  const runs = day.models && day.models.length ? day.models : [{ pv: day.pv }];
  return runs.reduce((all, m) => {
    const cases = m.spread ? m.spread.map((f) => [f, 1 / m.spread.length]) : PV_SCENARIOS;
    return all + cases.reduce((sum, [factor, weight]) => {
      const scaled = { ...day, pv: m.pv.map((v) => Math.min(v * factor, cfg.maxPvKw)) };
      return sum + weight * costOf(target, scaled, cfg, startSoc, calib).total;
    }, 0) / runs.length;
  }, 0);
}

// เลือกเป้าที่ต่ำที่สุดในกลุ่มที่ค่าใช้จ่ายห่างจากดีที่สุดไม่เกินค่านี้ (บาท) เพื่อเว้นที่ให้แดดชาร์จก่อน
const SOLAR_FIRST_BAHT = 1;

function computePlan(day, cfg, startSocInput, calib) {
  const startSoc = typeof startSocInput === 'number' ? startSocInput : cfg.floorSoc;
  const sky = skyLabel(day.pvKwh, cfg.kwp, calib);
  const offPeakDay = isOffPeakDay(day.date, cfg);
  let best = null;
  if (offPeakDay) {
    best = { target: cfg.minTarget, expected: expectedCost(cfg.minTarget, day, cfg, startSoc, calib), ...costOf(cfg.minTarget, day, cfg, startSoc, calib) };
  } else {
    const options = [];
    for (let s = cfg.minTarget; s <= cfg.maxTarget + 0.001; s += SOC_STEP) {
      const target = Math.min(100, Math.round(s));
      options.push({ target, expected: expectedCost(target, day, cfg, startSoc, calib) });
    }
    const low = Math.min(...options.map((o) => o.expected));
    const pick = options.find((o) => o.expected <= low + SOLAR_FIRST_BAHT);
    best = { ...pick, ...costOf(pick.target, day, cfg, startSoc, calib) };
  }
  const baseExpected = expectedCost(cfg.baselineTarget, day, cfg, startSoc, calib);
  const maxChargeKw = (cfg.maxChargeA * cfg.batteryV) / 1000;
  return {
    date: day.date, offPeakDay, target: best.target, startSoc,
    sky, pvKwh: day.pvKwh, pvMin: day.pvMin ?? day.pvKwh, pvMax: day.pvMax ?? day.pvKwh, cloudAvg: day.cloudAvg, rainMax: day.rainMax,
    loadKwh: best.sim.series.reduce((s, x) => s + x.load, 0),
    importKwh: best.sim.importKwh, curtailedKwh: best.sim.curtailedKwh, endSoc: best.sim.endSoc,
    buyKwh: best.buyKwh, buyCost: best.buyCost, chargeHours: best.buyKwh / maxChargeKw,
    savingBaht: offPeakDay ? null : baseExpected - best.expected, learned: Boolean(calib && (calib.load || calib.pooled)),
    baselineTarget: cfg.baselineTarget,
    series: best.sim.series, pvHours: day.pv.slice(6, 19),
  };
}

// ตรวจตาราง TOU ก่อนเขียน: แก้เฉพาะ SOC ของแถวที่เปิด Grid Charge
function prepareTou(items, target, cfg, opts = {}) {
  if (!Array.isArray(items) || items.length !== 6) throw new Error('ตาราง TOU ต้องมี 6 ช่วงเวลา');
  const mins = touMinutes(items);
  // base: ตารางปกติที่เก็บไว้ก่อนวันบาลานซ์ ใช้คืนค่าช่วงกลางวันให้เหมือนเดิม (ช่วงเวลาต้องตรงกัน)
  const base = Array.isArray(opts.base) && opts.base.length === 6 && sameTimes(opts.base, items) ? opts.base : items;
  const gridRows = base.map((it, i) => (it.enableGridCharge ? i : -1)).filter((i) => i >= 0);
  if (!gridRows.length) throw new Error('ไม่มีช่วงเวลาที่เปิด Grid Charge ในตาราง TOU');
  const pS = cfg.peakStart * 60, pE = cfg.peakEnd * 60;
  for (const i of gridRows) {
    const start = mins[i];
    const dur = (mins[(i + 1) % 6] - start + 1440) % 1440; if (dur === 0) continue; const end = start + dur;
    const overlaps = (a, b) => start < b && end > a;
    if (overlaps(pS, pE) || overlaps(pS + 1440, pE + 1440)) {
      throw new Error(`ช่วง ${base[i].time} เปิด Grid Charge คร่อมเวลา Peak จึงไม่แก้ค่าให้ กรุณาแก้ตาราง TOU ก่อน`);
    }
  }
  const safe = Math.min(100, Math.max(20, Math.round(target)));
  let out = base.map((it) => (it.enableGridCharge ? { ...it, soc: safe } : { ...it }));
  let balance = null;
  if (opts.balance) {
    balance = balanceRows(out, mins, cfg);
    if (balance.ok) out = balance.items;
  }
  const cur = items.map((it, i) => (gridRows.includes(i) ? Number(it.soc) || 0 : null)).filter((x) => x !== null);
  return { current: Math.max(...cur), items: out, target: safe, balance };
}

function touMinutes(items) {
  const mins = items.map((it) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(it.time || ''));
    if (!m) throw new Error('อ่านเวลาในตาราง TOU ไม่ได้: ' + it.time);
    return Number(m[1]) * 60 + Number(m[2]);
  });
  if (mins.filter((m, i) => mins[(i + 1) % 6] < m).length > 1) throw new Error('เวลาในตาราง TOU ไม่เรียงลำดับ');
  return mins;
}

const sameTimes = (a, b) => a.every((x, i) => String(x.time).slice(0, 5) === String(b[i].time).slice(0, 5));

// วันบาลานซ์ (วันหยุดที่ไฟราคา Off-Peak ทั้งวัน): ช่วงกลางวันก่อน 17:00 ห้ามจ่ายไฟออกจากแบต (SOC 100)
// ให้แดดเติมก่อน แล้วช่วงสุดท้ายก่อน 17:00 เปิดเติมจากสายด้วยกำลังต่ำจนเต็ม ค้างไว้ให้ BMS บาลานซ์ แล้วใช้ไฟช่วงค่ำตามปกติ
function balanceRows(items, mins, cfg) {
  const day = [];
  for (let i = 0; i < 6; i++) if (mins[i] >= cfg.peakStart * 60 && mins[i] < 17 * 60) day.push(i);
  if (!day.length) return { ok: false, reason: 'ตาราง TOU ไม่มีช่วงเวลาระหว่าง 09:00–17:00 จึงทำรอบชาร์จเต็มไม่ได้' };
  const top = [...day].reverse().find((i) => mins[i] >= 12 * 60) ?? day[day.length - 1];
  const out = items.map((it, i) => {
    if (!day.includes(i)) return { ...it };
    if (i === top) return { ...it, soc: 100, enableGridCharge: true, power: cfg.balanceChargeW };
    return { ...it, soc: 100, enableGridCharge: false };
  });
  return { ok: true, items: out, holdFrom: items[day[0]].time, topUpFrom: items[top].time };
}

// วันที่แบตเต็ม (SOC ≥ 99%) อย่างน้อย 2 ชั่วโมง ล่าสุดก่อนวันที่กำหนด
function lastFullDay(hist, before) {
  const days = (hist || []).filter((d) => d.d < before && Array.isArray(d.smax))
    .filter((d) => d.smax.filter((x) => typeof x === 'number' && x >= 99).length >= 2).map((d) => d.d).sort();
  return days.length ? days[days.length - 1] : null;
}

// ถึงรอบชาร์จเต็มหรือยัง: เปิดใช้, เป็นวัน Off-Peak ทั้งวัน และ 6 วันก่อนหน้าแบตไม่เคยเต็มนานพอ
function balanceDue(hist, date, cfg) {
  if (!cfg.balanceWeekly || !isOffPeakDay(date, cfg)) return false;
  const last = lastFullDay(hist, date);
  return !last || last < addDays(date, -6);
}

// รอบเช้า: ไม่ลดเป้าต่ำกว่าไฟที่ซื้อเข้าแบตไปแล้ว
function morningTarget(planTarget, currentTarget, soc, cfg) {
  if (typeof soc !== 'number') return planTarget;
  const held = Math.ceil(Math.min(currentTarget, soc) / SOC_STEP) * SOC_STEP;
  return Math.min(cfg.maxTarget, Math.max(planTarget, held));
}
