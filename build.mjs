import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
const planner = read('./src/planner.js');
const workerSrc = read('./src/worker.src.js');
const ui = read('./src/ui.html');

mkdirSync(new URL('./dist/', import.meta.url), { recursive: true });

const banner = `// แผนชาร์จแบต Deye: Cloudflare Worker ไฟล์เดียว\n// ไฟล์นี้สร้างจากโฟลเดอร์ src ด้วยคำสั่ง node build.mjs\n\n`;
const icon = readFileSync(new URL('./src/icon.png', import.meta.url)).toString('base64');
const worker = banner + planner + `\nconst UI_HTML = ${JSON.stringify(ui.replace('/*__DEMO_SCRIPT__*/', ''))};\nconst ICON_PNG = '${icon}';\n\n` + workerSrc;
writeFileSync(new URL('./dist/worker.js', import.meta.url), worker);

const demo = read('./src/demo.js');
const demoHtml = ui
  .replace(' nonce="__NONCE__"', '')
  .replace('/*__DEMO_SCRIPT__*/', () => planner + '\n' + demo);
writeFileSync(new URL('./dist/demo.html', import.meta.url), demoHtml);
console.log('worker.js', (worker.length / 1024).toFixed(1) + ' KB;', 'demo.html', (demoHtml.length / 1024).toFixed(1) + ' KB');
