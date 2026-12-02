import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createMock, defaultTou } from './mock.mjs';

const mock = createMock({ k: [0.28, 0.2, 0.7, 0.95, 0.85, 0.5, 0.8], soc: 38, tou: defaultTou(75) });
const server = http.createServer(async (req, res) => {
  let data = ''; for await (const c of req) data += c;
  const r = await mock.handle('http://mock' + req.url, { method: req.method, body: data || undefined });
  res.writeHead(r.status, { 'content-type': 'application/json' }); res.end(await r.text());
}).listen(8799, '127.0.0.1');

const env = { ...process.env, NO_PROXY: 'localhost,127.0.0.1', no_proxy: 'localhost,127.0.0.1', WRANGLER_SEND_METRICS: 'false', CI: '1' };
// ค่าทดสอบทั้งหมดส่งผ่าน --var จึงไม่ต้องมีไฟล์ .dev.vars และไม่ใช้ความลับจริง
const VARS = {
  DEYE_APP_ID: 'e2e-app', DEYE_APP_SECRET: 'e2e-secret', DEYE_EMAIL: 'e2e@example.com', DEYE_PASSWORD: 'e2e-deye', APP_PASSWORD: 'e2e-password',
  DEYE_BASE_URL: 'http://127.0.0.1:8799/v1.0', OPEN_METEO_URL: 'http://127.0.0.1:8799/v1/forecast', OPEN_METEO_PREV_URL: 'http://127.0.0.1:8799/prev/v1/forecast', POLL_MS: '150',
};
const dev = spawn('npx', ['wrangler', 'dev', '--port', '8787', '--ip', '127.0.0.1', '--test-scheduled', '--local', '--persist-to', '/tmp/e2e-kv-' + Date.now(), ...Object.entries(VARS).flatMap(([k, v]) => ['--var', `${k}:${v}`])], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let out = ''; dev.stdout.on('data', (d) => out += d); dev.stderr.on('data', (d) => out += d);
const finish = (code) => { dev.kill('SIGTERM'); server.close(); setTimeout(() => process.exit(code), 500); };
for (let i = 0; i < 90; i++) { try { const r = await fetch('http://127.0.0.1:8787/'); if (r.status) break; } catch {} await new Promise((r) => setTimeout(r, 1000)); if (i === 89) { console.log(out); finish(1); } }

const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? '  ' + extra : '')); };

const { chromium } = await import('playwright-core');
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server'] });
const F = '/tmp/fonts/node_modules/@fontsource/';
const face = (fam, dir, slug, w) => ['thai', 'latin'].map((sub) => `@font-face{font-family:"${fam}";font-weight:${w};src:url(https://fonts.gstatic.com/${dir}/${sub}-${w}.woff2) format("woff2");unicode-range:${sub === 'thai' ? 'U+0E00-0E7F' : 'U+0000-00FF,U+2000-206F'}}`).join('');
const css = [500, 600, 700].map((w) => face('Bai Jamjuree', 'bai', 'bai-jamjuree', w)).join('') + [400, 500, 600].map((w) => face('IBM Plex Sans Thai', 'plex', 'ibm-plex-sans-thai', w)).join('');
async function ctx(scheme, w = 390, h = 844) {
  const c = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, colorScheme: scheme, hasTouch: true, isMobile: true });
  await c.route('https://fonts.googleapis.com/**', (r) => r.fulfill({ contentType: 'text/css', body: css, headers: { 'access-control-allow-origin': '*' } }));
  await c.route('https://fonts.gstatic.com/**', (r) => { const m = /\/(bai|plex)\/(thai|latin)-(\d+)\.woff2/.exec(r.request().url()); const pkg = m[1] === 'bai' ? 'bai-jamjuree' : 'ibm-plex-sans-thai'; r.fulfill({ contentType: 'font/woff2', body: readFileSync(`${F}${pkg}/files/${pkg}-${m[2]}-${m[3]}-normal.woff2`), headers: { 'access-control-allow-origin': '*' } }); });
  return c;
}
mkdirSync('/tmp/shots', { recursive: true });
const c = await ctx('light'); const p = await c.newPage();
const errs = []; p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); }); p.on('pageerror', (e) => errs.push(String(e)));
await p.goto('http://localhost:8787/');
await p.waitForSelector('#pw');
await p.fill('#pw', 'wrong'); await p.click('.login button'); await p.waitForSelector('text=รหัสผ่านไม่ถูกต้อง');
check('รหัสผิดแสดงข้อความ', true);
await p.fill('#pw', 'e2e-password'); await p.click('.login button');
await p.waitForSelector('.big');
await p.evaluate(() => document.fonts.ready); await p.waitForTimeout(1200);
await p.screenshot({ path: '/tmp/shots/01-plan-top.png' });
await p.screenshot({ path: '/tmp/shots/02-plan-full.png', fullPage: true });
const over = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth);
check('ไม่มีแนวนอนล้นจอ 390px', !over);
const big = await p.textContent('.big'); check('แสดงเป้าชาร์จ', /\d+%/.test(big), big);

// กราฟแตะแล้วแสดงค่า
const box = await p.locator('#c1').boundingBox();
await p.locator('#c1').scrollIntoViewIfNeeded();
const b2 = await p.locator('#c1').boundingBox();
await p.touchscreen.tap(b2.x + b2.width * 0.5, b2.y + b2.height * 0.5); await p.waitForTimeout(150);
check('แตะกราฟแสดงรายชั่วโมง', /แผง .* kW/.test(await p.textContent('#ro1')), await p.textContent('#ro1'));

// อ่าน TOU
await p.click('#touBtn'); await p.waitForSelector('table >> text=เปิด', { timeout: 15000 }).catch(() => {});
await p.waitForTimeout(1500);
check('อ่านตาราง TOU จาก Inverter', (await p.locator('text=ตาราง TOU ใน Inverter').count()) === 1 && mock.calls.includes('/strategy/dynamicControl/read'));

// เรียนรู้ย้อนหลัง
await p.click('#learnBtn'); await p.waitForSelector('.result', { timeout: 90000 });
await p.waitForSelector('text=แผงผลิตจริงได้ราว', { timeout: 10000 }).catch(() => {});
check('ดึงข้อมูลย้อนหลังแล้วแสดงสถิติ', (await p.locator('text=แผงผลิตจริงได้ราว').count()) === 1 && mock.framesAsked.length >= 40, `frames ${mock.framesAsked.length}`);
await p.locator('#learnBtn').scrollIntoViewIfNeeded(); await p.screenshot({ path: '/tmp/shots/09-learn.png' });

check('มีส่วนสถานะระบบ', (await p.locator('text=สถานะระบบ').count()) === 1 && (await p.locator('text=รอบถัดไป').count()) === 1);
const man = await fetch('http://127.0.0.1:8787/manifest.webmanifest'); check('manifest ติดตั้งแอปเปิดได้', man.status === 200);

// ส่งคำสั่งเอง
await p.evaluate(() => scrollTo(0, 0));
await p.click('#applyFull'); await p.waitForSelector('dialog[open]');
await p.waitForTimeout(150); await p.screenshot({ path: '/tmp/shots/03-dialog.png' });
await p.click('#dlgY'); await p.waitForSelector('.result.ok', { timeout: 30000 });
check('กดส่งคำสั่งแล้ว Inverter ถูกแก้', mock.tou[0].soc === 95 && mock.tou[5].soc === 95 && mock.tou[1].soc === 20, 'soc=' + mock.tou[0].soc);
await p.waitForTimeout(300); await p.screenshot({ path: '/tmp/shots/04-after-apply.png' });

// ประวัติ
await p.click('nav button[data-t=log]'); await p.waitForSelector('.log li');
await p.screenshot({ path: '/tmp/shots/05-history.png', fullPage: true });
check('ประวัติบันทึกคำสั่ง', (await p.textContent('.log')).includes('เปลี่ยนค่าแล้ว'));
const c3 = p.locator('#c3'); await c3.scrollIntoViewIfNeeded(); const bb = await c3.boundingBox();
await p.touchscreen.tap(bb.x + bb.width * 0.6, bb.y + bb.height * 0.5); await p.waitForTimeout(150);
check('กราฟพลังงาน 14 วันแตะแล้วแสดงค่า', /แผง .* kWh, ซื้อไฟ/.test(await p.textContent('#ro3')), await p.textContent('#ro3'));
await p.evaluate(() => scrollTo(0, 0)); await p.screenshot({ path: '/tmp/shots/05-history.png', fullPage: true });

// ตั้งค่า
await p.click('nav button[data-t=set]'); await p.waitForSelector('#f_kwp');
await p.screenshot({ path: '/tmp/shots/06-settings.png', fullPage: true });
check('ตั้งค่าขั้นสูงพับไว้ตอนเริ่ม', !(await p.locator('#f_capacityKwh').isVisible()));
await p.fill('#f_kwp', '12.5'); await p.click('.save button'); await p.waitForSelector('text=บันทึกการตั้งค่าแล้ว');
check('บันทึกการตั้งค่า', (await p.inputValue('#f_kwp')) === '12.5');
await p.click('details.adv summary'); await p.fill('#f_maxChargeA', '999'); await p.click('.save button'); await p.waitForSelector('text=ให้อยู่ในช่วงที่ใช้ได้');
check('ค่าเกินช่วงถูกปรับและแจ้งผู้ใช้', (await p.inputValue('#f_maxChargeA')) === '240', await p.textContent('.result'));
await p.fill('#f_maxChargeA', '50'); await p.click('.save button'); await p.waitForSelector('text=บันทึกการตั้งค่าแล้ว');
await p.click('#mAuto'); await p.waitForSelector('dialog[open]'); await p.click('#dlgY'); await p.waitForSelector('.chip.auto');
check('เปิดโหมดอัตโนมัติ', true);

// รอบอัตโนมัติบน runtime จริง
const before = mock.writes.length; mock.tou = defaultTou(55);
const sch = await fetch('http://127.0.0.1:8787/__scheduled?cron=30+14+*+*+*'); await new Promise((r) => setTimeout(r, 6000));
check('Cron ทำงานบน workerd', sch.status === 200 && mock.calls.filter((x) => x === '/strategy/dynamicControl/read').length >= 2, `writes ${before}→${mock.writes.length}`);

check('ไม่มี error ในเบราว์เซอร์', errs.filter((e) => !/401/.test(e)).length === 0, errs.join(' | ').slice(0, 400));

// มืดและจอเล็ก
const d = await ctx('dark'); const dp = await d.newPage(); await dp.goto('http://localhost:8787/'); await dp.fill('#pw', 'e2e-password'); await dp.click('.login button'); await dp.waitForSelector('.big'); await dp.waitForTimeout(1200);
await dp.screenshot({ path: '/tmp/shots/07-dark-full.png', fullPage: true });
const s = await ctx('light', 320, 640); const sp = await s.newPage(); await sp.goto('http://localhost:8787/'); await sp.fill('#pw', 'e2e-password'); await sp.click('.login button'); await sp.waitForSelector('.big'); await sp.waitForTimeout(1200);
check('ไม่ล้นจอ 320px', !(await sp.evaluate(() => document.documentElement.scrollWidth > innerWidth)));
await sp.screenshot({ path: '/tmp/shots/08-small.png' });
await browser.close();
const bad = /error|exception/i.test(out.replace(/ERROR.*fetch failed/g, '')) ? out.split('\n').filter((l) => /error|exception/i.test(l)).slice(0, 8).join('\n') : '';
if (bad) console.log('--- wrangler log ---\n' + bad);
console.log(results.filter(Boolean).length + '/' + results.length + ' passed');
finish(results.every(Boolean) ? 0 : 1);
