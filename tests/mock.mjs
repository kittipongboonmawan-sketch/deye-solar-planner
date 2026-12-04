// Deye Cloud และ Open-Meteo จำลอง สำหรับทดสอบเท่านั้น
export function makeForecast(startDate, k = 0.5, days = 7) {
  const time = [], gti = [], cloud = [], rain = [];
  for (let d = 0; d < days; d++) {
    const date = new Date(Date.parse(startDate + 'T00:00:00Z') + d * 86400e3).toISOString().slice(0, 10);
    const kk = Array.isArray(k) ? k[d % k.length] : k;
    for (let h = 0; h < 24; h++) {
      time.push(`${date}T${String(h).padStart(2, '0')}:00`);
      gti.push(Math.round(950 * kk * Math.max(0, Math.sin(((h - 6.2) / 12) * Math.PI))));
      cloud.push(Math.round((1 - kk) * 100)); rain.push(Math.round((1 - kk) * 80));
    }
  }
  return { hourly: { time, global_tilted_irradiance: gti, cloud_cover: cloud, precipitation_probability: rain } };
}
export function makeForecastMulti(startDate, ks, days = 2) {
  const out = { hourly: { time: [] } };
  for (const [name, k] of Object.entries(ks)) {
    const one = makeForecast(startDate, k, days).hourly;
    out.hourly.time = one.time;
    out.hourly[`global_tilted_irradiance_${name}`] = name === 'jma_seamless' ? one.global_tilted_irradiance.map(() => 0) : one.global_tilted_irradiance;
    out.hourly[`cloud_cover_${name}`] = one.cloud_cover;
  }
  return out;
}
export const defaultTou = (soc = 75) => [
  { time: '00:00', power: 5000, voltage: 49, soc, enableGridCharge: true, enableGeneration: true, enableSell: false },
  { time: '09:00', power: 5000, voltage: 49, soc: 20, enableGridCharge: false, enableGeneration: true, enableSell: false },
  { time: '12:00', power: 5000, voltage: 49, soc: 20, enableGridCharge: false, enableGeneration: true, enableSell: false },
  { time: '17:00', power: 5000, voltage: 49, soc: 20, enableGridCharge: false, enableGeneration: true, enableSell: false },
  { time: '21:00', power: 5000, voltage: 49, soc: 20, enableGridCharge: false, enableGeneration: true, enableSell: false },
  { time: '22:00', power: 5000, voltage: 49, soc, enableGridCharge: true, enableGeneration: true, enableSell: false },
];
export function createMock(opts = {}) {
  const st = {
    tou: opts.tou || defaultTou(), soc: opts.soc ?? 40, k: opts.k ?? 0.5, startDate: opts.startDate,
    calls: [], writes: [], orderStatus: opts.orderStatus ?? 666, applyWrites: opts.applyWrites ?? true,
    forecastFail: opts.forecastFail || false, transientOnce: opts.transientOnce || false, tokenExpiredOnce: opts.tokenExpiredOnce || false,
    badLogin: opts.badLogin || false, updatedAt: opts.updatedAt, latestFail: opts.latestFail || false, generation: opts.generation ?? 31.5, telegram: [],
    prevK: opts.prevK ?? opts.k ?? 0.5, prevFail: opts.prevFail || false, socFull: opts.socFull || false, loadW: opts.loadW ?? 2000, framesAsked: [],
    deviceMissing: opts.deviceMissing || 0, invSn: opts.invSn || 'INV123', urls: [],
  };
  const reply = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  st.handle = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const path = url.pathname.replace(/^\/v1\.0/, '');
    const body = init.body ? JSON.parse(init.body) : {};
    st.calls.push(path);
    st.urls.push(url.href);
    if (url.hostname === 'api.telegram.org') {
      const method = path.split('/').pop();
      (st.tg = st.tg || []).push({ method, body });
      if (method === 'sendMessage') st.telegram.push(body.text);
      return reply({ ok: true, result: true });
    }
    if (url.hostname === 'previous-runs-api.open-meteo.com' || url.pathname.startsWith('/prev/')) {
      if (st.prevFail) return reply({ error: true }, 500);
      const q = url.searchParams, from = q.get('start_date'), to = q.get('end_date');
      const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400e3) + 1;
      const one = makeForecast(from, st.prevK, days).hourly;
      const out = { hourly: { time: one.time } };
      for (const m of q.get('models').split(',')) out.hourly[`global_tilted_irradiance_previous_day1_${m}`] = one.global_tilted_irradiance;
      return reply(out);
    }
    if (path.endsWith('/forecast')) {
      if (st.forecastFail) return reply({ error: true }, 429);
      return reply(makeForecast(st.startDate || new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10), st.k));
    }
    if (path === '/account/token') return st.badLogin ? reply({ success: false, msg: 'auth failed', code: '2101019' }) : reply({ success: true, code: '1000000', accessToken: 'tok-' + st.calls.length, expiresIn: 5184000 });
    if (st.tokenExpiredOnce) { st.tokenExpiredOnce = false; return reply({ msg: 'expired' }, 401); }
    if (path === '/station/list') return reply({ success: true, stationList: [{ id: 77, name: 'บ้าน' }] });
    if (path === '/station/device') return reply({ success: true, deviceListItems: [{ deviceSn: 'LOGGER1', deviceType: 'COLLECTOR' }, { deviceSn: st.invSn, deviceType: 'INVERTER', connectStatus: 1 }] });
    if (path === '/station/latest' && st.latestFail) return reply({ success: false, msg: 'device offline' });
    if (path === '/station/latest') return reply({ success: true, batterySOC: st.soc, generationPower: 1200, consumptionPower: 900, wirePower: 0, batteryPower: -300, lastUpdateTime: st.updatedAt ?? null });
    if (path === '/station/history' && body.granularity === 1) {
      // เฟรมทุก 5 นาทีของวันที่ขอ (เวลาไทย): แผงเป็นรูปโค้ง sin รวมทั้งวัน = generation kWh
      st.framesAsked.push(body.startAt);
      if (st.framesEmpty) return reply({ success: true, stationDataItems: [] });
      const t0 = Date.parse(body.startAt + 'T00:00:00Z') / 1000 - 7 * 3600, A = st.generation / 7.639 * 1000;
      const items = [];
      for (let i = 0; i < 288; i++) {
        const h = i / 12, pv = Math.max(0, A * Math.sin(((h - 6.2) / 12) * Math.PI)), load = st.loadW;
        const bat = st.socFull ? Math.max(0, load - pv) : Math.max(-3000, Math.min(3000, load - pv));
        items.push({ timeStamp: t0 + i * 300, generationPower: st.socFull ? Math.min(pv, load) : pv, consumptionPower: load, batteryPower: bat, purchasePower: Math.max(0, load - pv - Math.max(0, bat)), batterySOC: st.socFull ? 100 : 60 });
      }
      return reply({ success: true, stationDataItems: items });
    }
    if (path === '/station/history') return reply({ success: true, stationDataItems: [{ generationValue: st.generation }] });
    if (path === '/strategy/dynamicControl/read' || path === '/strategy/dynamicControl') {
      // Deye Cloud ตอบว่าไม่พบอุปกรณ์: ช่วงที่ Logger หลุดชั่วคราว หรือ SN ที่ส่งมาไม่ใช่ของบัญชีนี้
      if (st.deviceMissing > 0 || body.deviceSn !== st.invSn) { if (body.deviceSn === st.invSn) st.deviceMissing--; return reply({ success: false, code: '2101031', msg: 'device not found' }); }
    }
    if (path === '/strategy/dynamicControl/read') return reply({ success: true, orderId: 1001 });
    if (path === '/strategy/dynamicControl/readResult') return reply({ success: true, timeUseSettingItems: st.tou });
    if (path === '/strategy/dynamicControl') {
      if (st.transientOnce) { st.transientOnce = false; return reply({ success: false, code: '2104004', msg: 'command concurrent running' }); }
      st.writes.push(body);
      if (st.applyWrites) st.tou = body.timeUseSettingItems;
      return reply({ success: true, orderId: 2002 });
    }
    if (path.startsWith('/order/')) return reply({ success: true, status: st.orderStatus, error: st.orderStatus === 666 ? null : '540' });
    return reply({ success: false, msg: 'unknown ' + path }, 404);
  };
  return st;
}
export class FakeKV {
  constructor() { this.m = new Map(); }
  async get(k, t) { const v = this.m.get(k); if (v === undefined) return null; return t === 'json' ? JSON.parse(v) : v; }
  async put(k, v) { this.m.set(k, v); }
  async delete(k) { this.m.delete(k); }
}
