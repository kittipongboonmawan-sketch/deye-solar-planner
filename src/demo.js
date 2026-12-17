// ข้อมูลจำลองสำหรับหน้าตัวอย่างเท่านั้น
(function () {
  const bkk = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
  // ค่าความเข้มแสงจำลองของแต่ละวัน: 1 = ฟ้าโปร่ง
  const SKY = [0.42, 0.34, 0.72, 0.95, 0.88, 0.6, 0.8];
  function fakeForecast() {
    const time = [], gti = [], cloud = [], rain = [];
    SKY.forEach((k, d) => {
      const date = addDays(bkk(), d);
      for (let h = 0; h < 24; h++) {
        time.push(`${date}T${String(h).padStart(2, '0')}:00`);
        const sun = Math.max(0, Math.sin(((h - 6.2) / 12) * Math.PI));
        const ripple = 1 - (1 - k) * 0.55 * (1 + Math.sin(h * 1.7 + d * 2.1)) / 1.2;
        gti.push(Math.round(980 * Math.pow(sun, 1.25) * k * ripple));
        cloud.push(Math.round((1 - k) * 100));
        rain.push(Math.round((1 - k) * 85));
      }
    });
    return { hourly: { time, global_tilted_irradiance: gti, cloud_cover: cloud, precipitation_probability: rain } };
  }
  let cfg = sanitizeConfig({});
  let override = null;
  const tou = () => ({ at: Date.now(), items: [
    ['00:00', true, cur], ['09:00', false, 20], ['12:00', false, 20], ['17:00', false, 20], ['21:00', false, 20], ['22:00', true, cur],
  ].map(([time, enableGridCharge, soc]) => ({ time, enableGridCharge, soc, power: 5000, enableGeneration: true })) });
  let cur = 75;
  const log = [
    { ts: Date.now() - 86400e3, trigger: 'evening', date: bkk(), target: 70, status: 'applied', sky: 'มีเมฆบางส่วน', pvKwh: 27.4, actualPvKwh: 25.9, savingBaht: 6 },
    { ts: Date.now() - 2 * 86400e3, trigger: 'evening', date: addDays(bkk(), -1), target: 40, status: 'applied', sky: 'แดดดี', pvKwh: 41.2, actualPvKwh: 43.0, savingBaht: 23 },
    { ts: Date.now() - 3 * 86400e3, trigger: 'evening', date: addDays(bkk(), -2), target: 95, status: 'applied', sky: 'เมฆมาก', pvKwh: 14.8, actualPvKwh: 13.1, savingBaht: 34 },
  ];
  const calib = {
    days: 35, from: addDays(bkk(), -35), to: addDays(bkk(), -1), pooled: 0.8, chargeKw: 3.3, models: {},
    load: [7, 7, 5, 4.5, 6, 6.4, 4.6, 3.3, 2.4, 1.6, 1.3, 1.3, 1.6, 1.7, 1.7, 1.4, 1.2, 1.4, 1.6, 2, 2.6, 2.9, 7.4, 8.8],
    stats: { pvKwh: 31.5, peakLoadKwh: 24.8, wastedKwh: 3.1, nightGridKwh: 1.2 },
  };
  const state = () => {
    const days = parseForecast(fakeForecast(), cfg, calib).filter((d) => d.date > bkk()).slice(0, 5);
    const soc = 38;
    return {
      calib, histDays: [], offPeakDays: upcomingOffPeak(bkk(), 120, cfg), balance: { enabled: true, lastFull: addDays(bkk(), -3), next: [1,2,3,4,5,6,7].map((i) => addDays(bkk(), i)).find((d) => new Date(d + 'T00:00:00Z').getUTCDay() === 6), scheduled: null },
      status: { lastAuto: log[0], nextRun: Date.now() + 5 * 3600e3, telegram: true, telegramCommands: true },
      daily: Array.from({ length: 14 }, (_, i) => {
        const d = addDays(bkk(), i - 14), k = [0.9, 0.8, 0.95, 0.5, 0.85, 0.9, 0.7, 0.92, 0.6, 0.88, 0.94, 0.75, 0.9, 0.82][i];
        return { d, off: isOffPeakDay(d, cfg), pv: Math.round(42 * k * 10) / 10, load: 26 + (i % 3), buy: Math.round(Math.max(0.5, 26 - 42 * k * 0.55) * 10) / 10 };
      }),
      cfg, plans: days.map((d, i) => computePlan(d, cfg, i === 0 ? soc : undefined, calib)), forecastError: null,
      live: { soc, pvW: 0, loadW: 1240, gridW: 1240, batteryW: 0 }, log, override, tou: tou(),
      now: Date.now(), peakPrice: peakPrice(cfg), offPeakPrice: offPeakPrice(cfg),
    };
  };
  window.DEMO_API = async (path, body) => {
    if (path === '/api/state') return state();
    if (path === '/api/config') { cfg = sanitizeConfig(body, cfg); return { ok: true, cfg }; }
    if (path === '/api/tou/refresh') return { ok: true, tou: tou(), warning: null };
    if (path === '/api/apply') {
      await new Promise((r) => setTimeout(r, 900));
      const s = state(), p = s.plans[0];
      const target = body && body.target !== undefined ? body.target : p.target;
      override = body && body.target !== undefined ? { date: p.date, target } : null;
      const status = cur === target ? 'unchanged' : 'applied';
      log.unshift({ ts: Date.now(), trigger: 'manual', date: p.date, target, prev: cur, status, sky: p.sky.text, pvKwh: p.pvKwh, savingBaht: p.savingBaht });
      cur = target;
      return { ok: true, entry: { status, target } };
    }
    return { ok: true };
  };
})();
