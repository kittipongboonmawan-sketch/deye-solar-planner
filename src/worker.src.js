// ─────────────────────────────────────────────────────────────
// Deye Cloud client
// ─────────────────────────────────────────────────────────────
const DEFAULT_BASE = 'https://eu1-developer.deyecloud.com/v1.0';
const TRANSIENT = ['2104004', '2104013']; // คำสั่งก่อนหน้ายังทำงานอยู่ / กำลังส่งคำสั่ง
const POLL_TRIES = 6;
const sleepMs = (env) => Number(env.POLL_MS ?? 4000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Deye Cloud ตอบว่าไม่พบ Inverter: มักเกิดชั่วคราวตอน Logger ต่อคลาวด์ใหม่ ระบบค้นหา Inverter ใหม่แล้วลองอีกครั้ง
const isDeviceMissing = (msg) => /device\s*(is\s*)?(not\s*found|not\s*exist|offline)|ไม่พบอุปกรณ์/i.test(String(msg || ''));
const deviceRetryMs = (env) => Number(env.DEVICE_RETRY_MS ?? 30000);

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

class DeyeError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

class Deye {
  constructor(env) {
    this.env = env;
    this.base = String(env.DEYE_BASE_URL || DEFAULT_BASE).replace(/\/$/, '');
  }

  async login() {
    const { DEYE_APP_ID: appId, DEYE_APP_SECRET: appSecret, DEYE_EMAIL: login, DEYE_PASSWORD: pw } = this.env;
    if (!appId || !appSecret || !login || !pw) throw new DeyeError('ยังไม่ได้ใส่ข้อมูลบัญชี Deye Cloud ใน Secrets');
    const body = { appSecret, password: await sha256Hex(pw) };
    body[String(login).includes('@') ? 'email' : 'username'] = login;
    if (this.env.DEYE_COMPANY_ID) body.companyId = Number(this.env.DEYE_COMPANY_ID);
    const res = await fetch(`${this.base}/account/token?appId=${encodeURIComponent(appId)}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const j = await res.json().catch(() => ({}));
    if (!j.success || !j.accessToken) throw new DeyeError(`เข้าสู่ระบบ Deye Cloud ไม่สำเร็จ: ${j.msg || res.status}`, j.code);
    const ttl = Math.max(120, Math.min(Number(j.expiresIn) || 3600, 86400 * 30));
    await this.env.KV.put('deye:token', j.accessToken, { expirationTtl: ttl - 60 });
    return j.accessToken;
  }

  async token(force) {
    if (!force) { const t = await this.env.KV.get('deye:token'); if (t) return t; }
    return this.login();
  }

  async call(path, body, method = 'POST') {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.token(attempt > 0);
      const res = await fetch(this.base + path, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: method === 'GET' ? undefined : JSON.stringify(body || {}),
      });
      if (res.status === 401 && attempt === 0) continue;
      if (!res.ok) throw new DeyeError(`Deye Cloud ตอบกลับ HTTP ${res.status}`, String(res.status));
      return res.json();
    }
    throw new DeyeError('Deye Cloud ไม่อนุญาตให้เข้าถึง');
  }

  async ok(path, body, method) {
    const j = await this.call(path, body, method);
    if (j.success === false) throw new DeyeError(j.msg || `คำสั่ง ${path} ไม่สำเร็จ`, j.code);
    return j;
  }

  async device(force) {
    const cached = force ? null : await this.env.KV.get('deye:device', 'json');
    if (cached) return cached;
    const st = await this.ok('/station/list', { page: 1, size: 20 });
    const station = (st.stationList || [])[0];
    if (!station) throw new DeyeError('ไม่พบระบบโซลาร์ในบัญชี Deye Cloud นี้');
    const stationId = station.id ?? station.stationId;
    const dv = await this.ok('/station/device', { page: 1, size: 50, stationIds: [stationId] });
    const list = dv.deviceListItems || [];
    this.devices = list;
    const wanted = this.env.DEYE_DEVICE_SN;
    const inv = wanted ? list.find((d) => d.deviceSn === wanted) : list.find((d) => d.deviceType === 'INVERTER');
    if (!inv) throw new DeyeError('ไม่พบ Inverter ในระบบนี้');
    const info = { stationId, deviceSn: inv.deviceSn, stationName: station.name || '' };
    await this.env.KV.put('deye:device', JSON.stringify(info), { expirationTtl: 86400 * 7 });
    return info;
  }

  async latest() {
    const { stationId } = await this.device();
    const j = await this.ok('/station/latest', { stationId });
    return {
      soc: typeof j.batterySOC === 'number' ? j.batterySOC : null,
      pvW: j.generationPower ?? null, loadW: j.consumptionPower ?? null,
      gridW: j.wirePower ?? null, batteryW: j.batteryPower ?? null,
      updatedAt: j.lastUpdateTime ?? null,
    };
  }

  async frames(date) {
    const { stationId } = await this.device();
    const j = await this.ok('/station/history', { stationId, granularity: 1, startAt: date, endAt: addDays(date, 1) });
    return j.stationDataItems || [];
  }

  // ส่งคำสั่งถึง Inverter ถ้าตอบว่าไม่พบอุปกรณ์ ค้นหา Inverter ในบัญชีใหม่ รอสักครู่ แล้วลองอีกครั้ง
  async command(path, extra = {}, raw = false) {
    const send = async (deviceSn) => {
      const j = await this.call(path, { deviceSn, ...extra });
      if (j.success === false && (!raw || isDeviceMissing(j.msg))) throw new DeyeError(j.msg || `คำสั่ง ${path} ไม่สำเร็จ`, j.code);
      return j;
    };
    const { deviceSn } = await this.device();
    try {
      return await send(deviceSn);
    } catch (e) {
      if (!isDeviceMissing(e.message)) throw e;
      const found = await this.device(true).catch(() => null);
      const sn = (found && found.deviceSn) || deviceSn;
      if (sn === deviceSn) await sleep(deviceRetryMs(this.env));
      try {
        return await send(sn);
      } catch (e2) {
        if (!isDeviceMissing(e2.message)) throw e2;
        throw new DeyeError(`Deye Cloud ส่งคำสั่งถึง Inverter ไม่ได้ชั่วคราว (${e2.message})`, e2.code);
      }
    }
  }

  async readTou() {
    const r = await this.command('/strategy/dynamicControl/read');
    for (let i = 0; i < POLL_TRIES; i++) {
      await sleep(sleepMs(this.env));
      const j = await this.call('/strategy/dynamicControl/readResult', { orderId: r.orderId });
      if (j.success && Array.isArray(j.timeUseSettingItems) && j.timeUseSettingItems.length) {
        const items = j.timeUseSettingItems;
        await this.env.KV.put('deye:tou', JSON.stringify({ items, at: Date.now() }));
        return items;
      }
    }
    throw new DeyeError('Inverter ไม่ตอบกลับการอ่านตาราง TOU');
  }

  // เขียนแล้วอ่านกลับจาก Inverter ทุกครั้ง ถือว่าสำเร็จเมื่อค่าที่อ่านได้ตรงกันเท่านั้น
  async writeTou(items) {
    let lastError = 'Inverter ไม่ยืนยันการเปลี่ยนค่า';
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await this.command('/strategy/dynamicControl', { timeUseSettingItems: items }, true);
        if (r.success === false && !TRANSIENT.includes(String(r.code))) throw new DeyeError(r.msg || 'Deye Cloud ปฏิเสธคำสั่ง', r.code);
        if (r.orderId) {
          for (let i = 0; i < POLL_TRIES; i++) {
            await sleep(sleepMs(this.env));
            const o = await this.call(`/order/${r.orderId}`, null, 'GET');
            if (o.status !== 0 && o.status !== 100 && o.status !== undefined) {
              if (o.status !== 666) lastError = `Inverter ปฏิเสธคำสั่ง (สถานะ ${o.status}${o.error ? ', ' + o.error : ''})`;
              break;
            }
          }
        }
      } catch (e) {
        if (isDeviceMissing(e.message)) throw e;
        if (e instanceof DeyeError && e.code && !TRANSIENT.includes(String(e.code)) && !/^5\d\d$/.test(String(e.code))) throw e;
        lastError = e.message;
      }
      const back = await this.readTou();
      if (sameTou(back, items)) return true;
    }
    throw new DeyeError(lastError);
  }
}

function sameTou(a, b) {
  const t = (s) => String(s).slice(0, 5).padStart(5, '0');
  return a.length === b.length && a.every((x, i) => t(x.time) === t(b[i].time)
    && Number(x.soc) === Number(b[i].soc) && Boolean(x.enableGridCharge) === Boolean(b[i].enableGridCharge));
}

// ─────────────────────────────────────────────────────────────
// ข้อมูลและการตัดสินใจ
// ─────────────────────────────────────────────────────────────
const bangkokNow = (ms = Date.now()) => new Date(ms + 7 * 3600e3).toISOString();
const localDate = (ms) => bangkokNow(ms).slice(0, 10);
const localHour = (ms) => Number(bangkokNow(ms).slice(11, 13));
const planDate = (ms) => (localHour(ms) < 9 ? localDate(ms) : addDays(localDate(ms), 1));

async function loadConfig(env) {
  return sanitizeConfig((await env.KV.get('config', 'json')) || {});
}

// ใช้ 3 แบบจำลองแล้วเอาค่ากลาง: ECMWF, NOAA GFS, DWD ICON
// ทดสอบย้อนหลัง 40 วันกับข้อมูลจริง (ต.ค.–พ.ย. 2569): ECMWF+ICON คลาดเฉลี่ย 15.9% ส่วน GFS คลาด 24% แย่กว่าการเดาจากค่าปกติ จึงไม่ใช้
const FORECAST_MODELS = 'ecmwf_ifs025,icon_seamless';

async function getForecast(env, cfg, calib) {
  const key = `fc2:${cfg.lat},${cfg.lon},${cfg.tilt},${cfg.azimuth}`;
  let raw = await env.KV.get(key, 'json');
  if (!raw) {
    const params = new URLSearchParams({
      latitude: cfg.lat, longitude: cfg.lon, tilt: cfg.tilt, azimuth: cfg.azimuth,
      hourly: 'global_tilted_irradiance,cloud_cover,precipitation_probability',
      timezone: 'Asia/Bangkok', forecast_days: '7', models: FORECAST_MODELS,
    });
    const url = `${env.OPEN_METEO_URL || 'https://api.open-meteo.com/v1/forecast'}?${params}`;
    let lastStatus = 0;
    for (let i = 0; i < 3 && !raw; i++) {
      if (i) await sleep(Number(env.RETRY_MS ?? 3000));
      const res = await fetch(url).catch(() => null);
      lastStatus = res ? res.status : 0;
      if (res && res.ok) raw = await res.json().catch(() => null);
    }
    if (!raw) throw new Error(`ดึงพยากรณ์อากาศไม่สำเร็จ (${lastStatus || 'เครือข่าย'})`);
    await env.KV.put(key, JSON.stringify(raw), { expirationTtl: 1800 });
  }
  return parseForecast(raw, cfg, calib);
}

// พยากรณ์ที่ออกล่วงหน้า 1 วันของวันที่ผ่านมา ใช้เทียบกับผลผลิตจริง
async function getPrevRuns(env, cfg, from, to) {
  const key = `fcprev:${cfg.lat},${cfg.lon},${cfg.tilt},${cfg.azimuth}:${from}:${to}`;
  let raw = await env.KV.get(key, 'json');
  if (!raw) {
    const params = new URLSearchParams({
      latitude: cfg.lat, longitude: cfg.lon, tilt: cfg.tilt, azimuth: cfg.azimuth,
      hourly: 'global_tilted_irradiance_previous_day1', models: FORECAST_MODELS,
      timezone: 'Asia/Bangkok', start_date: from, end_date: addDays(to, 1),
    });
    const res = await fetch(`${env.OPEN_METEO_PREV_URL || 'https://previous-runs-api.open-meteo.com/v1/forecast'}?${params}`).catch(() => null);
    if (!res || !res.ok) throw new Error(`ดึงพยากรณ์ย้อนหลังไม่สำเร็จ (${res ? res.status : 'เครือข่าย'})`);
    raw = await res.json();
    await env.KV.put(key, JSON.stringify(raw), { expirationTtl: 43200 });
  }
  return parsePrevRuns(raw);
}

// เดือน ธ.ค.–ม.ค. เช็กหน้าเว็บ PEA วันละครั้งว่าออกปฏิทิน Off-Peak ของปีถัดไปแล้วหรือยัง แจ้ง Telegram ครั้งเดียว
const PEA_CAL_URL = 'https://www.pea.co.th/announcements/off-peak-calendar';
async function checkPeaCalendar(env, nowMs) {
  const today = localDate(nowMs), m = Number(today.slice(5, 7)), y = Number(today.slice(0, 4));
  if (m !== 12 && m !== 1) return null;
  const year = m === 12 ? y + 1 : y;
  if (PEA_OFFPEAK[year] || (await env.KV.get(`peacal:${year}`))) return null;
  const res = await fetch(env.PEA_CAL_URL || PEA_CAL_URL).catch(() => null);
  if (!res || !res.ok) return null;
  const html = await res.text();
  if (!new RegExp(`off-?peak[^"'\\s]*${year + 543}`, 'i').test(html)) return null;
  await env.KV.put(`peacal:${year}`, '1', { expirationTtl: 86400 * 400 });
  return `Deye: PEA ประกาศปฏิทินวัน Off-Peak ปี ${year + 543} แล้ว ${PEA_CAL_URL} ใส่วันหยุดที่ตรงวันจันทร์–ศุกร์ในแท็บตั้งค่า (ไม่ต้องใส่วันหยุดชดเชยหรือวันหยุดพิเศษ เพราะ PEA คิดเป็น Peak)`;
}

const HIST_KEEP = 45;

// เก็บข้อมูลจริงรายชั่วโมงของวันหนึ่งจาก Inverter
async function recordDay(env, deye, date) {
  const rec = dayRecord(await deye.frames(date), date);
  const all = (await env.KV.get('hist', 'json')) || [];
  // ถ้า Deye ส่งข้อมูลมาน้อยกว่าที่เก็บไว้แล้ว (เช่นคลาวด์ขัดข้อง) เก็บของเดิมไว้
  const frames = (r) => r.n.reduce((s, x) => s + x, 0);
  const old = all.find((d) => d.d === date);
  if (old && Array.isArray(old.n) && frames(old) > frames(rec)) return old;
  const hist = all.filter((d) => d.d !== date);
  hist.push(rec);
  hist.sort((a, b) => (a.d < b.d ? -1 : 1));
  await env.KV.put('hist', JSON.stringify(hist.slice(-HIST_KEEP)));
  return rec;
}

// ชั่วโมงที่แบตเต็มแล้วแผงถูกลดกำลังให้เท่ากับที่บ้านใช้ (ไม่ได้ขายไฟคืน) ผลิตจริงวันนั้นจึงต่ำกว่าที่แผงทำได้
function cappedRange(rec) {
  const hs = [];
  for (let h = 8; h <= 16; h++) if (rec.n[h] >= 6 && typeof rec.smax[h] === 'number' && rec.smax[h] >= 97 && rec.pv[h] <= rec.ld[h] + 0.3) hs.push(h);
  return hs.length ? [hs[0], hs[hs.length - 1]] : null;
}

// ใส่ผลผลิตจริงลงในประวัติของวันนั้น พร้อมบอกช่วงที่แบตเต็ม เพื่อไม่ให้ดูเหมือนพยากรณ์ผิด
async function markActual(env, date, rec) {
  const actual = Math.round(rec.pv.reduce((s, v) => s + v, 0) * 10) / 10;
  const capped = cappedRange(rec);
  const log = (await env.KV.get('log', 'json')) || [];
  let touched = false;
  log.forEach((l) => {
    if (l.date !== date) return;
    l.actualPvKwh = actual;
    if (capped) l.capped = capped; else delete l.capped;
    if (l.balance) l.balance.fullHours = rec.smax.filter((x) => typeof x === 'number' && x >= 99).length;
    touched = true;
  });
  if (touched) await env.KV.put('log', JSON.stringify(log));
}

// คำนวณสถิติใหม่จากข้อมูลที่เก็บไว้ทั้งหมด
async function relearn(env, cfg) {
  const hist = (await env.KV.get('hist', 'json')) || [];
  if (!hist.length) return null;
  const fc = await getPrevRuns(env, cfg, hist[Math.max(0, hist.length - LEARN_DAYS)].d, hist[hist.length - 1].d);
  const calib = learnStats(hist, fc, cfg);
  if (calib) await env.KV.put('calib', JSON.stringify(calib));
  return calib;
}

async function notify(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return false;
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text }),
  }).catch(() => null);
  return Boolean(res && res.ok);
}

async function addLog(env, entry) {
  const log = (await env.KV.get('log', 'json')) || [];
  log.unshift({ ts: Date.now(), ...entry });
  await env.KV.put('log', JSON.stringify(log.slice(0, 90)));
}

// คำสั่งเดียวต่อครั้ง ป้องกันรอบอัตโนมัติชนกับการกดเอง
async function withLock(env, fn) {
  if (await env.KV.get('lock')) throw new DeyeError('มีคำสั่งอื่นกำลังทำงาน ลองใหม่อีกครั้งใน 1 นาที');
  await env.KV.put('lock', '1', { expirationTtl: 300 });
  try { return await fn(); } finally { await env.KV.delete('lock'); }
}

// ข้อความสรุปผลหนึ่งรอบ (ใช้ทั้งแจ้งเตือนและตอบในแชต)
function runMessage(entry) {
  const d = entry.date, head = entry.status === 'applied' && entry.prev !== entry.target ? `ตั้งเป้าชาร์จ ${entry.prev}% → ${entry.target}%`
    : entry.status === 'applied' ? `ปรับตาราง TOU แล้ว เป้าชาร์จกลางคืน ${entry.target}%`
    : entry.status === 'observe' ? `โหมดดูอย่างเดียว: แผนแนะนำเป้า ${entry.target}% (ยังไม่ได้แก้ Inverter)`
    : `เป้าชาร์จ ${entry.target}% ตรงกับแผนอยู่แล้ว`;
  const pv = typeof entry.pvKwh === 'number' ? ` (${entry.sky}, คาดผลิต ${entry.pvKwh.toFixed(1)} kWh, ช่วง ${(entry.pvMin ?? entry.pvKwh).toFixed(0)}–${(entry.pvMax ?? entry.pvKwh).toFixed(0)} kWh)` : '';
  const bal = entry.balance ? `\nวันนี้ไฟราคา Off-Peak ทั้งวัน จึงชาร์จแบตให้เต็ม 100% เพื่อบาลานซ์เซลล์: ตั้งแต่ ${entry.balance.holdFrom} เก็บไฟแดดไว้ในแบต ช่วง ${entry.balance.topUpFrom}–17:00 เติมจากสายช้า ๆ ${(entry.balance.chargeW / 1000).toFixed(1)} kW ถ้าแดดไม่พอ แล้วใช้ไฟจากแบตตามปกติหลัง 17:00` : '';
  return `${head} สำหรับ ${d}${pv}${bal}`;
}

// ช่วงของแผน: ช่วงค่ำ (21:30 จนถึงตี 4) ตั้งเป้าของคืนนี้ ช่วงเช้า (05:00–09:00) ปรับเป้าก่อนหมด Off-Peak
const phaseOf = (trigger, nowMs) => (trigger === 'morning' || trigger === 'evening' ? trigger
  : (localHour(nowMs) >= 5 && localHour(nowMs) < 9 ? 'morning' : 'evening'));
const entryPhase = (l) => l.phase || (l.trigger === 'morning' ? 'morning' : 'evening');
const phaseEntry = (log, date, phase) => (log || []).find((l) => l.date === date && entryPhase(l) === phase) || null;
const alertKey = (date, phase) => `warn:fail:${date}:${phase}`;

// รอบลองใหม่ (ทุก 15 นาที) ทำเฉพาะเมื่อช่วงนี้ยังตั้งค่าไม่สำเร็จ และไม่มีคำสั่งอื่นกำลังทำงาน
async function needsRetry(env, date, phase) {
  if (await env.KV.get('lock')) return false;
  const last = phaseEntry(await env.KV.get('log', 'json'), date, phase);
  return !last || last.status === 'failed';
}

// ค่าเป้าที่อ่านจาก Inverter ครั้งล่าสุด (ใช้ตัดสินว่าความล้มเหลวกระทบค่าไฟหรือไม่)
async function lastKnownTarget(env, target, cfg) {
  const t = await env.KV.get('deye:tou', 'json');
  if (!t || !Array.isArray(t.items)) return null;
  return prepareTou(t.items, target, cfg).current;
}

const NEXT_TRY = {
  evening: 'ระบบจะลองใหม่เองทุก 15 นาทีจนสำเร็จ ไม่ต้องทำอะไร สำเร็จแล้วจะแจ้งอีกครั้ง',
  morning: 'ระบบจะลองใหม่เองทุก 15 นาทีตั้งแต่ 06:00 น. จนสำเร็จ ไม่ต้องทำอะไร สำเร็จแล้วจะแจ้งอีกครั้ง',
};

function failureMessage(entry, phase, known, manual, restorePending) {
  const next = (manual ? '' : '\n' + NEXT_TRY[phase])
    + (restorePending ? `\nสำคัญ: ตาราง TOU ยังเป็นแบบชาร์จเต็มของวันหยุด (ช่วง ${restorePending} เปิดชาร์จจากสาย) ถ้าระบบแก้ไม่ทันก่อน ${restorePending} ให้ปิด Grid Charge ช่วงนั้นเองในแอป Deye` : '');
  const now = typeof known === 'number' ? `\nค่าใน Inverter ตอนนี้ ${known}% แผนคือ ${entry.target}%` : '';
  const head = isDeviceMissing(entry.msg)
    ? 'Deye: ส่งคำสั่งถึง Inverter ไม่ได้ชั่วคราว (Deye Cloud ตอบ device not found) ค่าเดิมใน Inverter ยังคงอยู่'
    : `Deye: ตั้งค่าไม่สำเร็จ ค่าเดิมใน Inverter ยังคงอยู่\n${entry.msg}`;
  return head + now + next;
}

async function run(env, { trigger, manualTarget, nowMs = Date.now(), quiet = false }) {
  const manual = trigger === 'manual';
  const retry = trigger === 'retry';
  const date = planDate(nowMs);
  const phase = phaseOf(trigger, nowMs);
  const entry = { trigger, phase, date, status: 'failed' };
  let cfg = null;
  try {
    if (retry && !(await needsRetry(env, date, phase))) return { trigger, phase, date, status: 'skipped' };
    cfg = await loadConfig(env);
    const reminder = trigger === 'evening' ? ftReminder(localDate(nowMs), cfg.ft) : null;
    if (reminder) await notify(env, reminder);
    const peaCal = trigger === 'evening' ? await checkPeaCalendar(env, nowMs).catch(() => null) : null;
    if (peaCal) await notify(env, peaCal);
    const missed = trigger === 'manual' || trigger === 'retry' ? null : missedRunWarning(await env.KV.get('log', 'json'), nowMs);
    if (missed) await notify(env, missed);
    const deye = new Deye(env);
    let calib = await env.KV.get('calib', 'json');
    if (trigger === 'evening') {
      // เก็บผลผลิตจริงของวันนี้ แล้วเรียนรู้ใหม่ก่อนวางแผนพรุ่งนี้ ถ้าขั้นนี้พังยังวางแผนต่อด้วยสถิติเดิม
      const today = localDate(nowMs);
      try {
        await markActual(env, today, await recordDay(env, deye, today));
        calib = (await relearn(env, cfg)) || calib;
      } catch (e) {
        entry.learnError = String(e.message || e).slice(0, 160);
        if (!(await env.KV.get('warn:learn'))) {
          await env.KV.put('warn:learn', '1', { expirationTtl: 3 * 86400 });
          await notify(env, `Deye: เก็บข้อมูลจริงวันนี้ไม่สำเร็จ ระบบยังวางแผนต่อด้วยสถิติเดิม\n${entry.learnError}`);
        }
      }
    }
    if (trigger === 'morning') {
      // รอบ 21:30 เก็บข้อมูลเมื่อวานไม่ครบชั่วโมงสุดท้าย วันนั้นจึงถูกตัดออกจากสถิติ เก็บใหม่ให้ครบแล้วเรียนรู้อีกรอบ
      try {
        const y = addDays(localDate(nowMs), -1);
        await markActual(env, y, await recordDay(env, deye, y));
        calib = (await relearn(env, cfg)) || calib;
      } catch (e) {
        entry.learnError = String(e.message || e).slice(0, 160);
      }
    }
    const days = await getForecast(env, cfg, calib);
    const day = days.find((d) => d.date === date);
    if (!day) throw new Error(`ไม่มีพยากรณ์ของวันที่ ${date}`);
    const live = await deye.latest().catch(() => null);
    const liveWarn = trigger === 'manual' || trigger === 'retry' ? null : liveWarning(live, nowMs);
    if (liveWarn) await notify(env, liveWarn);
    const plan = computePlan(day, cfg, live ? live.soc : undefined, calib);
    Object.assign(entry, { pvKwh: plan.pvKwh, pvMin: plan.pvMin, pvMax: plan.pvMax, sky: plan.sky.text, soc: live ? live.soc : null, savingBaht: plan.savingBaht, target: plan.target });

    const override = await env.KV.get('override', 'json');
    let target = plan.target;
    if (typeof manualTarget === 'number') target = manualTarget;
    else if (override && override.date === date) target = override.target;
    target = Math.min(100, Math.max(cfg.floorSoc, Math.round(target)));
    entry.target = target;

    if (cfg.mode !== 'auto' && !manual) {
      entry.status = 'observe';
      await addLog(env, entry);
      return entry;
    }

    // รอบชาร์จเต็มเพื่อบาลานซ์เซลล์ (สัปดาห์ละครั้งในวันหยุด) และตารางปกติที่เก็บไว้เพื่อคืนค่าหลังวันนั้น
    const saved = await env.KV.get('balance:saved', 'json');
    // วันที่ผู้ใช้สั่งชาร์จเต็มเอง (ปุ่มในแอป) ใช้ได้แม้ปิดรอบอัตโนมัติ และหมดอายุเมื่อเลยวันนั้น
    const force = await env.KV.get('balance:force');
    if (force && force < date) await env.KV.delete('balance:force');
    const balanceToday = isOffPeakDay(date, cfg)
      && ((saved && saved.date === date) || force === date || balanceDue((await env.KV.get('hist', 'json')) || [], date, cfg));
    await withLock(env, async () => {
      const current = await deye.readTou();
      const opts = { base: saved && saved.items, balance: balanceToday };
      let prep = prepareTou(current, target, cfg, opts);
      if (phase === 'morning' && !manual && !(override && override.date === date)) {
        const t = morningTarget(target, prep.current, live ? live.soc : null, cfg);
        prep = prepareTou(current, t, cfg, opts);
      }
      entry.target = prep.target;
      entry.prev = prep.current;
      if (prep.balance && prep.balance.ok) entry.balance = { holdFrom: prep.balance.holdFrom, topUpFrom: prep.balance.topUpFrom, chargeW: cfg.balanceChargeW };
      else if (prep.balance) entry.balanceSkipped = prep.balance.reason;
      // เก็บตารางปกติไว้ก่อนเปลี่ยนเป็นแบบชาร์จเต็ม เพื่อคืนค่าได้แม้คลาวด์ขัดข้องกลางทาง
      if (entry.balance && !(saved && saved.date === date)) {
        await env.KV.put('balance:saved', JSON.stringify({ date, items: (saved && saved.items) || current, topUpFrom: prep.balance.topUpFrom }));
      }
      if (sameTou(current, prep.items)) entry.status = 'unchanged';
      else { await deye.writeTou(prep.items); entry.status = 'applied'; }
      if (!entry.balance && saved) await env.KV.delete('balance:saved');
    });
    const before = retry ? phaseEntry(await env.KV.get('log', 'json'), date, phase) : null;
    if (before && before.status === 'failed') entry.attempts = (before.attempts || 1) + 1;
    await addLog(env, entry);
    const alerted = await env.KV.get(alertKey(date, phase));
    if (alerted) await env.KV.delete(alertKey(date, phase));
    // รอบลองใหม่แจ้งเฉพาะเมื่อเปลี่ยนค่า หรือเคยแจ้งว่าไม่สำเร็จไว้
    const say = !retry || entry.status === 'applied' || alerted;
    if (!quiet && say) await notify(env, 'Deye: ' + (retry || alerted ? 'ลองใหม่สำเร็จ ' : '') + runMessage(entry));
    return entry;
  } catch (e) {
    entry.status = 'failed';
    entry.msg = String(e.message || e).slice(0, 240);
    if (e && e.code) entry.code = String(e.code);
    let known = null;
    if (cfg && typeof entry.target === 'number') known = await lastKnownTarget(env, entry.target, cfg).catch(() => null);
    // ตั้งค่าไม่ได้ แต่ค่าที่อ่านจาก Inverter ล่าสุดตรงกับแผนอยู่แล้ว: ไม่กระทบค่าไฟ จึงไม่ปลุกผู้ใช้
    const savedBal = cfg ? await env.KV.get('balance:saved', 'json').catch(() => null) : null;
    const restorePending = savedBal && savedBal.date !== date && !isOffPeakDay(date, cfg) ? (savedBal.topUpFrom || '12:00') : false;
    const harmless = !manual && known === entry.target && !restorePending;
    if (harmless) entry.note = 'ค่าใน Inverter ตรงกับแผนอยู่แล้ว ไม่กระทบค่าไฟ';
    // รอบลองใหม่ที่ยังไม่สำเร็จ: นับจำนวนครั้งในรายการเดิม ไม่เพิ่มรายการใหม่
    const log = (await env.KV.get('log', 'json').catch(() => null)) || [];
    const prev = retry ? phaseEntry(log, date, phase) : null;
    let attempts = 1;
    if (prev && prev.status === 'failed') {
      attempts = (prev.attempts || 1) + 1;
      Object.assign(prev, { attempts, lastTry: nowMs, msg: entry.msg, code: entry.code, target: entry.target ?? prev.target });
      if (harmless) prev.note = entry.note; else delete prev.note;
      await env.KV.put('log', JSON.stringify(log)).catch(() => {});
    } else {
      await addLog(env, entry).catch(() => {});
    }
    entry.attempts = attempts;
    if (!quiet) await failureAlerts(env, { entry, phase, date, known, harmless, manual, attempts, nowMs, restorePending }).catch(() => {});
    return entry;
  }
}

// แจ้งเตือนเมื่อไม่สำเร็จ: กระทบค่าไฟแจ้งทันทีครั้งเดียวต่อช่วง, ไม่กระทบค่าไฟแจ้งเมื่อลองแล้วเกิน 1 ชั่วโมง
async function failureAlerts(env, { entry, phase, date, known, harmless, manual, attempts, nowMs, restorePending }) {
  if (manual) return void (await notify(env, failureMessage(entry, phase, known, true, restorePending)));
  const key = alertKey(date, phase);
  if (!harmless) {
    if (!(await env.KV.get(key).catch(() => null))) {
      await env.KV.put(key, '1', { expirationTtl: 86400 }).catch(() => {});
      await notify(env, failureMessage(entry, phase, known, false, restorePending));
    } else if (phase === 'morning' && localHour(nowMs) === 8 && Number(bangkokNow(nowMs).slice(14, 16)) >= 45) {
      await notify(env, `Deye: ยังตั้งค่าไม่สำเร็จ และกำลังจะหมดช่วง Off-Peak ระบบหยุดลองแล้ว\n${entry.msg}\nลองปิดเปิด Logger หรือเช็กในแอป Deye Cloud ว่า Inverter ออนไลน์${restorePending ? `\nสำคัญ: ปิด Grid Charge ช่วง ${restorePending} ในแอป Deye เองก่อนถึงเวลานั้น ไม่อย่างนั้นแบตจะชาร์จจากสายในราคา Peak` : ''}`);
    }
    return;
  }
  if (attempts >= 4 && !(await env.KV.get('warn:device'))) {
    await env.KV.put('warn:device', '1', { expirationTtl: 3 * 86400 });
    await notify(env, `Deye: ตั้งค่าไม่สำเร็จมาประมาณ 1 ชั่วโมงแล้ว (${entry.msg}) แต่ค่าใน Inverter ${known}% ตรงกับแผนอยู่แล้ว จึงไม่กระทบค่าไฟ ระบบยังลองต่อทุก 15 นาที ถ้าเป็นบ่อยลองปิดเปิด Logger`);
  }
}

// Cron: 21:30 ตั้งเป้าคืนนี้, 05:00 ปรับรอบเช้า, ทุก 15 นาทีช่วงกลางคืนและเช้าเป็นรอบลองใหม่ (ทำงานเฉพาะเมื่อยังไม่สำเร็จ)
const CRON_TRIGGER = { '30 14 * * *': 'evening', '0 22 * * *': 'morning' };

// เวลารอบอัตโนมัติถัดไป (21:30 และ 05:00 เวลาไทย)
function nextRunAt(nowMs) {
  const base = Date.parse(localDate(nowMs) + 'T00:00:00Z') - 7 * 3600e3;
  const slots = [-1, 0, 1].flatMap((d) => [base + d * 86400e3 + 5 * 3600e3, base + d * 86400e3 + 21.5 * 3600e3]);
  return slots.filter((t) => t > nowMs).sort((a, b) => a - b)[0];
}

// รอบชาร์จเต็มเพื่อบาลานซ์: เต็มครั้งล่าสุด และวันหยุดถัดไปที่จะชาร์จเต็มถ้าแดดไม่เติมให้เต็มเองก่อน
function balanceInfo(hist, cfg, fromDate, saved, force) {
  const lastFull = lastFullDay(hist || [], '9999-12-31');
  let next = force && force >= fromDate ? force : null, nextOffPeak = null;
  for (let i = 0; i < 21 && !nextOffPeak; i++) { const d = addDays(fromDate, i); if (isOffPeakDay(d, cfg)) nextOffPeak = d; }
  if (cfg.balanceWeekly && !next) {
    for (let i = 0; i < 21 && !next; i++) {
      const d = addDays(fromDate, i);
      if (isOffPeakDay(d, cfg) && (!lastFull || lastFull < addDays(d, -6))) next = d;
    }
  }
  return { enabled: !!cfg.balanceWeekly, lastFull, next, scheduled: saved ? saved.date : null, forced: force && force >= fromDate ? force : null, nextOffPeak };
}

async function buildState(env) {
  const cfg = await loadConfig(env);
  const nowMs = Date.now();
  const deye = new Deye(env);
  const [live, log, override, tou, device, calib, hist, tgHook, balSaved, balForce] = await Promise.all([
    deye.latest().catch((e) => ({ error: e.message })),
    env.KV.get('log', 'json'),
    env.KV.get('override', 'json'),
    env.KV.get('deye:tou', 'json'),
    env.KV.get('deye:device', 'json'),
    env.KV.get('calib', 'json'),
    env.KV.get('hist', 'json'),
    env.KV.get('tg:webhook'),
    env.KV.get('balance:saved', 'json'),
    env.KV.get('balance:force'),
  ]);
  let plans = [], forecastError = null;
  try {
    const date = planDate(nowMs);
    const days = (await getForecast(env, cfg, calib)).filter((d) => d.date >= date).slice(0, 5);
    plans = days.map((d, i) => computePlan(d, cfg, i === 0 && typeof live.soc === 'number' ? live.soc : undefined, calib));
  } catch (e) { forecastError = e.message; }
  return { cfg, plans, forecastError, live, log: log || [], override, tou, device, calib, histDays: (hist || []).map((d) => d.d), offPeakDays: upcomingOffPeak(localDate(nowMs), 120, cfg),
    daily: dailySummary(hist, cfg),
    balance: balanceInfo(hist, cfg, planDate(nowMs), balSaved, balForce),
    status: {
      lastAuto: (log || []).find((l) => l.trigger === 'evening' || l.trigger === 'morning' || l.trigger === 'retry') || null,
      nextRun: nextRunAt(nowMs), telegram: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID), telegramCommands: Boolean(tgHook),
    },
    now: nowMs, peakPrice: peakPrice(cfg), offPeakPrice: offPeakPrice(cfg) };
}

// ─────────────────────────────────────────────────────────────
// ล็อกอินและเว็บ
// ─────────────────────────────────────────────────────────────
const SESSION_DAYS = 30;

// ติดตั้งเป็นแอปบนมือถือ (เพิ่มลงหน้าจอโฮม)
const MANIFEST = {
  name: 'แผนชาร์จแบต Deye', short_name: 'ชาร์จแบต', lang: 'th', start_url: '/', scope: '/', display: 'standalone',
  background_color: '#DFE9ED', theme_color: '#10303B',
  icons: [{ src: '/icon.png', sizes: '512x512', type: 'image/png', purpose: 'any' }, { src: '/icon.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }],
};

async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function isAuthed(req, env) {
  if (!env.APP_PASSWORD) return false;
  const m = /(?:^|;\s*)sess=(\d+)\.([a-f0-9]{64})/.exec(req.headers.get('cookie') || '');
  if (!m || Number(m[1]) < Date.now()) return false;
  return safeEqual(m[2], await hmacHex(env.APP_PASSWORD, 'sess:' + m[1]));
}

// ─────────────────────────────────────────────────────────────
// สั่งงานผ่าน Telegram: Telegram ส่งข้อความมาที่ webhook นี้ ตรวจรหัสลับใน header และตอบเฉพาะแชตของเจ้าของ
// ─────────────────────────────────────────────────────────────
const TG_PATH = '/tg/webhook';
const TG_CONFIRM_SEC = 600; // ปุ่มยืนยันใช้ได้ 10 นาที
const tgSecret = (env) => hmacHex(env.APP_PASSWORD || env.TELEGRAM_BOT_TOKEN, 'tg-webhook');

async function tg(env, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }).catch(() => null);
  return res && res.ok ? res.json().catch(() => ({ ok: true })) : null;
}

const TG_KEYBOARD = { keyboard: [[{ text: 'สถานะ' }, { text: 'แผน' }], [{ text: 'สถิติ' }, { text: 'ช่วยเหลือ' }]], resize_keyboard: true, is_persistent: true };
const TG_COMMANDS = [
  { command: 'status', description: 'แบต แผง บ้าน ไฟจากการไฟฟ้าตอนนี้' },
  { command: 'plan', description: 'เป้าชาร์จรอบถัดไปและเหตุผล' },
  { command: 'stats', description: 'สถิติ 14 วัน' },
  { command: 'charge', description: 'ตั้งเป้าชาร์จเอง เช่น /charge 80' },
  { command: 'resume', description: 'กลับไปใช้แผนอัตโนมัติ' },
  { command: 'auto', description: 'เปิดโหมดอัตโนมัติ' },
  { command: 'observe', description: 'โหมดดูอย่างเดียว' },
  { command: 'help', description: 'วิธีใช้' },
];
const TG_HELP = [
  'สั่งงานด้วยปุ่มด้านล่าง หรือพิมพ์คำสั่ง',
  '• สถานะ – แบต แผง บ้าน และไฟจากการไฟฟ้าตอนนี้',
  '• แผน – เป้าชาร์จรอบถัดไป พร้อมเหตุผล',
  '• สถิติ – ใช้แดดได้กี่ % และซื้อไฟช่วงแพงเท่าไร (14 วัน)',
  '• ชาร์จ 80 – ตั้งเป้าชาร์จเอง',
  '• กลับแผนอัตโนมัติ – ยกเลิกเป้าที่ตั้งเอง',
  '• อัตโนมัติ / ดูอย่างเดียว – สลับโหมด',
  'คำสั่งที่แก้ค่าใน Inverter จะมีปุ่มให้ยืนยันก่อนทุกครั้ง',
].join('\n');

function parseCommand(text) {
  const t = String(text || '').trim().replace(/^\/(\S+?)@\S+/, '/$1').replace(/^\//, '').trim().toLowerCase();
  const charge = /^(?:charge|ชาร์จ)\s*(\d{1,3})?\s*%?$/.exec(t);
  if (charge) return { cmd: 'charge', n: charge[1] === undefined ? null : Number(charge[1]) };
  const map = {
    start: 'help', help: 'help', 'ช่วยเหลือ': 'help', 'วิธีใช้': 'help',
    status: 'status', 'สถานะ': 'status', plan: 'plan', 'แผน': 'plan', stats: 'stats', 'สถิติ': 'stats',
    resume: 'resume', 'กลับแผนอัตโนมัติ': 'resume', 'ยกเลิกเป้า': 'resume',
    auto: 'auto', 'อัตโนมัติ': 'auto', observe: 'observe', 'ดูอย่างเดียว': 'observe',
  };
  return { cmd: map[t] || 'unknown' };
}

const n1t = (v) => (typeof v === 'number' ? (Math.round(v * 10) / 10).toFixed(1) : '–');
const kw = (w) => (typeof w === 'number' ? n1t(w / 1000) : '–');
const thDate = (d) => new Date(d + 'T00:00:00Z').toLocaleDateString('th-TH', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const thTime = (ms) => new Date(ms).toLocaleString('th-TH', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Bangkok' });

async function tgStatus(env) {
  const [cfg, live, override, tou] = await Promise.all([loadConfig(env), new Deye(env).latest().catch(() => null), env.KV.get('override', 'json'), env.KV.get('deye:tou', 'json')]);
  const lines = [];
  if (!live || typeof live.soc !== 'number') lines.push('อ่านค่าจาก Inverter ไม่ได้ตอนนี้');
  else {
    const up = live.updatedAt ? (live.updatedAt > 1e12 ? live.updatedAt : live.updatedAt * 1000) : null;
    lines.push(`แบต ${live.soc}% · แผง ${kw(live.pvW)} kW · บ้าน ${kw(live.loadW)} kW`);
    lines.push(typeof live.gridW === 'number' && live.gridW > 50 ? `ดึงไฟการไฟฟ้า ${kw(live.gridW)} kW` : 'ไม่ได้ดึงไฟการไฟฟ้า');
    if (up) lines.push(`ข้อมูลเมื่อ ${thTime(up)} น.`);
  }
  const charge = tou && Array.isArray(tou.items) ? Math.max(...tou.items.filter((i) => i.enableGridCharge).map((i) => i.soc)) : null;
  if (Number.isFinite(charge)) lines.push(`เป้าชาร์จใน Inverter ${charge}%`);
  lines.push(`โหมด: ${cfg.mode === 'auto' ? 'อัตโนมัติ' : 'ดูอย่างเดียว'}${override ? ` · ตั้งเอง ${override.target}% สำหรับ ${thDate(override.date)}` : ''}`);
  lines.push(`รอบถัดไป ${thTime(nextRunAt(Date.now()))} น.`);
  return lines.join('\n');
}

async function tgPlan(env) {
  const cfg = await loadConfig(env), nowMs = Date.now(), date = planDate(nowMs);
  const [calib, live, override] = await Promise.all([env.KV.get('calib', 'json'), new Deye(env).latest().catch(() => null), env.KV.get('override', 'json')]);
  const day = (await getForecast(env, cfg, calib)).find((d) => d.date === date);
  if (!day) return `ยังไม่มีพยากรณ์ของ ${thDate(date)}`;
  const p = computePlan(day, cfg, live && typeof live.soc === 'number' ? live.soc : undefined, calib);
  const lines = [`แผนสำหรับ ${thDate(date)}: ชาร์จถึง ${p.target}%`];
  lines.push(`${p.sky.text} · คาดผลิต ${n1t(p.pvKwh)} kWh (ช่วง ${Math.round(p.pvMin)}–${Math.round(p.pvMax)})`);
  if (p.offPeakDay) lines.push('วันหยุด ค่าไฟถูกทั้งวัน จึงใช้เป้าต่ำสุดและให้แดดชาร์จ');
  else {
    lines.push(p.buyKwh > 0.05 ? `ซื้อไฟราคาถูกเข้าแบต ${n1t(p.buyKwh)} kWh ≈ ${Math.round(p.buyCost)} บาท` : 'ไม่ต้องซื้อไฟเข้าแบต ให้แดดชาร์จ');
    lines.push(`ไฟช่วงแพงที่ยังต้องซื้อ ${n1t(p.importKwh)} kWh`);
  }
  if (override && override.date === date) lines.push(`ตอนนี้ตั้งเองไว้ ${override.target}% (พิมพ์ "กลับแผนอัตโนมัติ" เพื่อใช้แผนนี้)`);
  lines.push(cfg.mode === 'auto' ? `ระบบจะตั้งค่ารอบ ${localHour(nowMs) < 9 ? '05:00' : '21:30'}` : 'โหมดดูอย่างเดียว ระบบยังไม่แก้ Inverter เอง');
  return lines.join('\n');
}

async function tgStats(env) {
  const [cfg, hist, calib] = await Promise.all([loadConfig(env), env.KV.get('hist', 'json'), env.KV.get('calib', 'json')]);
  const D = dailySummary(hist, cfg);
  if (!D.length) return 'ยังไม่มีข้อมูลสถิติ ระบบเก็บข้อมูลทุกคืน 21:30';
  const work = D.filter((d) => !d.off), sl = work.reduce((a, d) => a + d.load, 0), sb = work.reduce((a, d) => a + d.buy, 0);
  const lines = [`สถิติ ${D.length} วันล่าสุด`];
  if (sl > 0) lines.push(`ไฟบ้าน 09:00–22:00 ได้จากแดดและแบต ${Math.max(0, Math.round((1 - sb / sl) * 100))}% (วันทำงาน)`);
  if (work.length) lines.push(`ซื้อไฟช่วงแพงเฉลี่ย ${n1t(sb / work.length)} kWh/วันทำงาน`);
  lines.push(`แผงผลิตเฉลี่ย ${n1t(D.reduce((a, d) => a + d.pv, 0) / D.length)} kWh/วัน`);
  const st = calib && calib.stats;
  if (st && typeof st.wastedKwh === 'number') lines.push(`แดดล้นทิ้งเพราะแบตเต็ม ${n1t(st.wastedKwh)} kWh/วัน`);
  return lines.join('\n');
}

function confirmMarkup(action, arg, label) {
  const ts = Math.floor(Date.now() / 1000);
  return { inline_keyboard: [[{ text: label, callback_data: `c|${action}|${arg}|${ts}` }, { text: 'ยกเลิก', callback_data: `c|no|0|${ts}` }]] };
}

async function tgMessage(env, chatId, text) {
  const say = (t, extra = {}) => tg(env, 'sendMessage', { chat_id: chatId, text: t, ...extra });
  const { cmd, n } = parseCommand(text);
  const cfg = await loadConfig(env);
  if (cmd === 'help') return say(TG_HELP, { reply_markup: TG_KEYBOARD });
  if (cmd === 'status') return say(await tgStatus(env));
  if (cmd === 'plan') return say(await tgPlan(env));
  if (cmd === 'stats') return say(await tgStats(env));
  if (cmd === 'charge') {
    if (n === null || n < cfg.floorSoc || n > 100) return say(`พิมพ์เป้าเป็นตัวเลข ${cfg.floorSoc}–100 เช่น "ชาร์จ 80"`);
    return say(`ตั้งเป้าชาร์จ ${n}% สำหรับ ${thDate(planDate(Date.now()))} และแก้ค่าใน Inverter ตอนนี้?`, { reply_markup: confirmMarkup('set', n, `ยืนยัน ${n}%`) });
  }
  if (cmd === 'resume') return say('ยกเลิกเป้าที่ตั้งเอง แล้วตั้งค่าใน Inverter ตามแผนอัตโนมัติตอนนี้?', { reply_markup: confirmMarkup('resume', 0, 'ยืนยัน') });
  if (cmd === 'auto' || cmd === 'observe') {
    if (cfg.mode === cmd) return say(`ตอนนี้เป็นโหมด${cmd === 'auto' ? 'อัตโนมัติ' : 'ดูอย่างเดียว'}อยู่แล้ว`);
    return say(cmd === 'auto' ? 'เปิดโหมดอัตโนมัติ ให้ระบบแก้ค่าใน Inverter เองทุกคืน?' : 'เปลี่ยนเป็นโหมดดูอย่างเดียว ระบบจะไม่แก้ Inverter เอง?', { reply_markup: confirmMarkup('mode', cmd, 'ยืนยัน') });
  }
  return say('ไม่รู้จักคำสั่งนี้\n\n' + TG_HELP, { reply_markup: TG_KEYBOARD });
}

async function tgCallback(env, q) {
  const [, action, arg, ts] = String(q.data || '').split('|');
  const msg = q.message || {}, chatId = msg.chat && msg.chat.id;
  const done = (result) => Promise.all([
    tg(env, 'answerCallbackQuery', { callback_query_id: q.id }),
    tg(env, 'editMessageText', { chat_id: chatId, message_id: msg.message_id, text: `${msg.text || ''}\n\n${result}` }),
  ]);
  if (!action || Date.now() / 1000 - Number(ts) > TG_CONFIRM_SEC) return done('ปุ่มนี้หมดอายุแล้ว ส่งคำสั่งใหม่อีกครั้ง');
  if (action === 'no') return done('ยกเลิกแล้ว ไม่ได้เปลี่ยนอะไร');
  await tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text: 'กำลังดำเนินการ…' });
  const cfg = await loadConfig(env);
  if (action === 'mode' && (arg === 'auto' || arg === 'observe')) {
    await env.KV.put('config', JSON.stringify(sanitizeConfig({ mode: arg }, cfg)));
    return done(`✓ เปลี่ยนเป็นโหมด${arg === 'auto' ? 'อัตโนมัติ' : 'ดูอย่างเดียว'}แล้ว`);
  }
  if (action === 'set' || action === 'resume') {
    const date = planDate(Date.now());
    let target;
    if (action === 'set') {
      target = Math.min(100, Math.max(cfg.floorSoc, Math.round(Number(arg) || 0)));
      await env.KV.put('override', JSON.stringify({ date, target }), { expirationTtl: 86400 * 2 });
    } else await env.KV.delete('override');
    const e = await run(env, { trigger: 'manual', manualTarget: target, quiet: true });
    return done(e.status === 'failed' ? `✕ ตั้งค่าไม่สำเร็จ ค่าเดิมใน Inverter ยังคงอยู่\n${e.msg || ''}` : `✓ ${runMessage(e)}`);
  }
  return done('คำสั่งไม่ถูกต้อง');
}

async function handleTelegram(req, env, ctx) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return new Response('Not found', { status: 404 });
  if (!safeEqual(req.headers.get('x-telegram-bot-api-secret-token') || '', await tgSecret(env))) return new Response('forbidden', { status: 401 });
  const u = await req.json().catch(() => null);
  if (!u || typeof u.update_id !== 'number') return new Response('ok');
  const chat = (u.message && u.message.chat) || (u.callback_query && u.callback_query.message && u.callback_query.message.chat);
  if (!chat || String(chat.id) !== String(env.TELEGRAM_CHAT_ID)) return new Response('ok'); // ไม่ใช่แชตของเจ้าของ ไม่ตอบ
  const seen = `tg:seen:${u.update_id}`;
  if (await env.KV.get(seen)) return new Response('ok'); // Telegram ส่งซ้ำ
  await env.KV.put(seen, '1', { expirationTtl: 86400 });
  const work = (u.callback_query ? tgCallback(env, u.callback_query) : u.message && typeof u.message.text === 'string' ? tgMessage(env, chat.id, u.message.text) : Promise.resolve())
    .catch((e) => tg(env, 'sendMessage', { chat_id: chat.id, text: `ทำคำสั่งไม่สำเร็จ: ${String(e.message || e).slice(0, 200)}` }));
  if (ctx && ctx.waitUntil) ctx.waitUntil(work); else await work;
  return new Response('ok');
}

async function tgSetup(env, origin, enable) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return { error: 'ยังไม่ได้ตั้งค่า Telegram' };
  if (!enable) {
    await tg(env, 'deleteWebhook', { drop_pending_updates: true });
    await env.KV.delete('tg:webhook');
    return { ok: true, enabled: false };
  }
  const url = origin + TG_PATH;
  const r = await tg(env, 'setWebhook', { url, secret_token: await tgSecret(env), allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
  if (!r || r.ok === false) return { error: 'ตั้ง webhook กับ Telegram ไม่สำเร็จ เช็ก Bot Token' };
  await tg(env, 'setMyCommands', { commands: TG_COMMANDS });
  await tg(env, 'sendMessage', { chat_id: env.TELEGRAM_CHAT_ID, text: 'เปิดการสั่งงานผ่าน Telegram แล้ว\n\n' + TG_HELP, reply_markup: TG_KEYBOARD });
  await env.KV.put('tg:webhook', JSON.stringify({ url, at: Date.now() }));
  return { ok: true, enabled: true };
}

const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
});

function page(html) {
  const nonce = crypto.randomUUID().replace(/-/g, '');
  return new Response(html.replaceAll('__NONCE__', nonce), {
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src data: 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    },
  });
}

async function handleLogin(req, env) {
  if (!env.APP_PASSWORD) return json({ error: 'ยังไม่ได้ตั้ง APP_PASSWORD ใน Secrets' }, 503);
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  const failKey = `fail:${await sha256Hex(ip)}`;
  const fails = Number(await env.KV.get(failKey)) || 0;
  if (fails >= 5) return json({ error: 'ใส่รหัสผิดหลายครั้ง ลองใหม่ใน 15 นาที' }, 429);
  const { password } = await req.json().catch(() => ({}));
  const [a, b] = await Promise.all([sha256Hex(String(password || '')), sha256Hex(env.APP_PASSWORD)]);
  if (!safeEqual(a, b)) {
    await env.KV.put(failKey, String(fails + 1), { expirationTtl: 900 });
    return json({ error: 'รหัสผ่านไม่ถูกต้อง' }, 401);
  }
  await env.KV.delete(failKey);
  const exp = Date.now() + SESSION_DAYS * 86400e3;
  const sig = await hmacHex(env.APP_PASSWORD, 'sess:' + exp);
  return json({ ok: true }, 200, { 'set-cookie': `sess=${exp}.${sig}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}` });
}

async function handleApi(req, env, path) {
  if (path === '/api/state' && req.method === 'GET') return json(await buildState(env));
  if (req.method !== 'POST') return json({ error: 'ไม่พบคำสั่งนี้' }, 404);
  const body = await req.json().catch(() => ({}));

  if (path === '/api/logout') return json({ ok: true }, 200, { 'set-cookie': 'sess=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0' });

  if (path === '/api/config') {
    const cfg = sanitizeConfig(body, await loadConfig(env));
    await env.KV.put('config', JSON.stringify(cfg));
    return json({ ok: true, cfg });
  }
  if (path === '/api/apply') {
    const cfg = await loadConfig(env);
    const date = planDate(Date.now());
    const target = body.target === undefined ? undefined : Math.min(100, Math.max(cfg.floorSoc, Math.round(Number(body.target) || 0)));
    if (target !== undefined) await env.KV.put('override', JSON.stringify({ date, target }), { expirationTtl: 86400 * 2 });
    else await env.KV.delete('override');
    const entry = await run(env, { trigger: 'manual', manualTarget: target });
    return json({ ok: entry.status !== 'failed', entry }, entry.status === 'failed' ? 502 : 200);
  }
  if (path === '/api/test-alert') {
    if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return json({ error: 'ยังไม่ได้ตั้งค่า Telegram' }, 400);
    if (body.kind === 'ping') {
      const ok = await notify(env, 'Deye: ทดสอบการแจ้งเตือน ระบบส่งข้อความถึงคุณได้ปกติ');
      return json(ok ? { ok, sent: 1, total: 1 } : { error: 'ส่งข้อความไม่สำเร็จ เช็ก Bot Token และ Chat ID' }, ok ? 200 : 502);
    }
    const now = Date.now();
    const samples = [
      'Deye: ตั้งค่าไม่สำเร็จ ค่าเดิมใน Inverter ยังคงอยู่\nInverter ไม่ตอบกลับการอ่านตาราง TOU',
      liveWarning(null, now),
      liveWarning({ updatedAt: now / 1000 - 2 * 3600 }, now),
      missedRunWarning([{ trigger: 'evening', ts: now - 31 * 3600e3 }], now),
      'Deye: ระบบขัดข้องระหว่างรอบอัตโนมัติ ค่าใน Inverter อาจยังไม่ถูกปรับ\nตัวอย่างรายละเอียดข้อผิดพลาด',
    ];
    const sent = [];
    for (const m of samples) sent.push(await notify(env, '[ทดสอบ] ' + m));
    return json({ ok: sent.every(Boolean), sent: sent.filter(Boolean).length, total: samples.length }, sent.every(Boolean) ? 200 : 502);
  }
  if (path === '/api/learn') {
    // เก็บข้อมูลย้อนหลังทีละวัน (date) หรือคำนวณสถิติใหม่ (recompute)
    const cfg = await loadConfig(env);
    const today = localDate(Date.now());
    if (body.date !== undefined) {
      const date = String(body.date);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date >= today || date < addDays(today, -HIST_KEEP)) return json({ error: `วันที่ต้องอยู่ใน ${HIST_KEEP} วันที่ผ่านมา` }, 400);
      const rec = await recordDay(env, new Deye(env), date);
      await markActual(env, date, rec);
      return json({ ok: true, date, pvKwh: Math.round(rec.pv.reduce((s, v) => s + v, 0) * 10) / 10, capped: cappedRange(rec) });
    }
    if (body.recompute) return json({ ok: true, calib: await relearn(env, cfg) });
    return json({ error: 'ไม่ระบุคำสั่ง' }, 400);
  }
  if (path === '/api/telegram/setup') {
    const r = await tgSetup(env, new URL(req.url).origin, body.enable !== false);
    return json(r, r.error ? 400 : 200);
  }
  if (path === '/api/override/clear') { await env.KV.delete('override'); return json({ ok: true }); }
  if (path === '/api/device/check') {
    // ตรวจการเชื่อมต่อ: ค้นหา Inverter ในบัญชีใหม่ แล้วลองอ่านตาราง TOU
    const deye = new Deye(env);
    const device = await deye.device(true);
    const devices = (deye.devices || []).map((d) => ({ sn: d.deviceSn, type: d.deviceType, status: d.connectStatus ?? d.status ?? null, at: d.collectionTime ?? d.updateTime ?? null }));
    try {
      await deye.readTou();
      return json({ ok: true, device, devices });
    } catch (e) {
      return json({ ok: false, device, devices, error: String(e.message || e), code: e.code ?? null });
    }
  }
  if (path === '/api/balance') {
    // สั่งชาร์จเต็มเพื่อบาลานซ์ในวันหยุดที่เลือก หรือยกเลิก
    if (body.cancel) { await env.KV.delete('balance:force'); return json({ ok: true, forced: null }); }
    const cfg = await loadConfig(env);
    const from = planDate(Date.now()), date = String(body.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < from || date > addDays(from, 14)) return json({ error: 'เลือกวันภายใน 14 วันข้างหน้า' }, 400);
    if (!isOffPeakDay(date, cfg)) return json({ error: 'วันนั้นมีช่วงราคา Peak ชาร์จเต็มได้เฉพาะวันหยุดที่ไฟราคา Off-Peak ทั้งวัน' }, 400);
    await env.KV.put('balance:force', date, { expirationTtl: 16 * 86400 });
    return json({ ok: true, forced: date });
  }
  if (path === '/api/tou/refresh') {
    const deye = new Deye(env);
    const items = await deye.readTou();
    const cfg = await loadConfig(env);
    let warning = null;
    try { prepareTou(items, cfg.baselineTarget, cfg); } catch (e) { warning = e.message; }
    return json({ ok: true, tou: { items, at: Date.now() }, warning });
  }
  return json({ error: 'ไม่พบคำสั่งนี้' }, 404);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (!env.KV) return new Response('ยังไม่ได้เชื่อม KV ชื่อ KV กับ Worker นี้', { status: 503 });
    if (url.pathname === TG_PATH && req.method === 'POST') return handleTelegram(req, env, ctx).catch(() => new Response('ok'));
    if (url.pathname === '/' && req.method === 'GET') return page(UI_HTML);
    if (url.pathname === '/manifest.webmanifest') return new Response(JSON.stringify(MANIFEST), { headers: { 'content-type': 'application/manifest+json', 'cache-control': 'public, max-age=86400' } });
    if (url.pathname === '/icon.png') return new Response(Uint8Array.from(atob(ICON_PNG), (c) => c.charCodeAt(0)), { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=604800' } });
    if (!url.pathname.startsWith('/api/')) return new Response('Not found', { status: 404 });

    if (req.method !== 'GET') {
      const origin = req.headers.get('origin');
      if (req.headers.get('x-requested-with') !== 'deye-planner' || (origin && origin !== url.origin)) return json({ error: 'คำขอไม่ถูกต้อง' }, 403);
    }
    try {
      if (url.pathname === '/api/login' && req.method === 'POST') return await handleLogin(req, env);
      if (!(await isAuthed(req, env))) return json({ error: 'auth' }, 401);
      return await handleApi(req, env, url.pathname);
    } catch (e) {
      return json({ error: String(e.message || e).slice(0, 240) }, 502);
    }
  },

  async scheduled(event, env, ctx) {
    const nowMs = event.scheduledTime || Date.now();
    const h = localHour(nowMs);
    const trigger = CRON_TRIGGER[event.cron] || (h === 21 ? 'evening' : h === 5 ? 'morning' : 'retry');
    ctx.waitUntil(run(env, { trigger, nowMs })
      .catch((e) => notify(env, `Deye: ระบบขัดข้องระหว่างรอบอัตโนมัติ ค่าใน Inverter อาจยังไม่ถูกปรับ\n${String(e.message || e).slice(0, 200)}`)));
  },

  __test: { parseCommand, tgSecret, runMessage, nextRunAt, dailySummary, checkPeaCalendar, upcomingOffPeak, learnStats, dayRecord, parsePrevRuns, expectedCost, DEFAULT_CONFIG, ftReminder, liveWarning, missedRunWarning, sanitizeConfig, parseForecast, computePlan, simulate, prepareTou, morningTarget, isOffPeakDay, planDate, sameTou, peakPrice, offPeakPrice, run, balanceDue, lastFullDay, balanceInfo },
};
