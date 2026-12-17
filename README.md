# แผนชาร์จแบต Deye

แอปเว็บที่ดูพยากรณ์อากาศ แล้วตั้งเป้าชาร์จแบตของ Inverter Deye ให้เองทุกคืน
วันแดดดีจะเว้นที่ในแบตไว้ให้แผงโซลาร์ชาร์จ วันเมฆมากหรือฝนตกจะซื้อไฟราคาถูกช่วงกลางคืน (Off-Peak) เก็บไว้ใช้ช่วงค่าไฟแพง (Peak)
ทำมาสำหรับค่าไฟอัตรา TOU ของการไฟฟ้าในประเทศไทย และรันบน Cloudflare Workers แพ็กฟรี

<p>
<img src="docs/screenshot-plan.png" width="300" alt="หน้าแผน: เป้าชาร์จพรุ่งนี้และสถานะระบบ">
<img src="docs/screenshot-history.png" width="300" alt="หน้าประวัติ: กราฟพลังงาน 14 วัน">
</p>

> ภาพจากข้อมูลตัวอย่าง ไม่ใช่ข้อมูลจริงของบ้านใด

## ทำอะไรได้

- **วางแผนเองทุกคืน 21:30** และทบทวนอีกรอบ 05:00 แล้วแก้ค่า SOC ในตาราง TOU ของ Inverter ผ่าน Deye Cloud OpenAPI
- **ใช้พยากรณ์ 2 แหล่ง** (ECMWF และ ICON จาก Open-Meteo) แล้วเผื่อกรณีแดดน้อยกว่าคาด ทดสอบย้อนหลัง 40 วันกับข้อมูลจริงแล้ว GFS คลาดมากกว่าจึงไม่ใช้
- **เรียนรู้จากข้อมูลจริงของบ้าน:** เทียบผลผลิตจริงกับพยากรณ์ และใช้ไฟบ้านรายชั่วโมงจากของจริง
- **เน้นใช้แดดก่อน:** ถ้าเป้าต่ำกว่าแพงขึ้นไม่เกิน 1 บาท จะเลือกเป้าที่ต่ำกว่า
- **รู้วันหยุด Off-Peak** ตามปฏิทินของ PEA
- **ถนอมแบต:** ถ้าสัปดาห์นั้นแบตไม่เต็มจากแดดเองนาน 2 ชั่วโมงขึ้นไป จะชาร์จเต็ม 100% ในวันหยุด (ไฟราคา Off-Peak ทั้งวัน) เพื่อให้ BMS บาลานซ์เซลล์ ใช้แดดก่อนแล้วเติมจากสายช้า ๆ ช่วงบ่าย ปิดได้ในหน้าตั้งค่า
- **ตรวจผลทุกครั้ง:** อ่านค่ากลับจาก Inverter ทุกครั้งที่เขียน ถ้าไม่ตรงจะแจ้งเตือน
- **แจ้งเตือนและสั่งงานผ่าน Telegram:** ดูสถานะ ดูแผน หรือตั้งเป้าชาร์จ (มีปุ่มยืนยัน)
- **หน้าเว็บสำหรับมือถือ:** ติดตั้งเป็นแอปบนหน้าจอโฮมได้ มีโหมดมืด และมีรหัสผ่านป้องกัน

## ระบบตัดสินใจอย่างไร

1. ดึงพยากรณ์ความเข้มแสงบนหน้าแผงรายชั่วโมงของพรุ่งนี้ แล้วปรับด้วยสัดส่วนผลิตจริงที่เรียนรู้มา
2. จำลองแบตทีละชั่วโมงช่วง 09:00–22:00 ตามไฟบ้านรายชั่วโมงของจริง
3. ลองทุกเป้าตั้งแต่ต่ำสุดถึงสูงสุด (ขั้นละ 5%) แล้วคิดค่าไฟเฉลี่ยจากความคลาดเคลื่อนของพยากรณ์ที่เคยเกิดขึ้นจริง
4. เลือกเป้าที่ต่ำที่สุดในบรรดาเป้าที่แพงกว่าทางเลือกที่ถูกที่สุดไม่เกิน 1 บาท

รายละเอียดอยู่ใน `src/planner.js` ไฟล์นี้ไม่เรียกเครือข่าย ทดสอบได้ทั้งหมด

## ติดตั้ง

ดู [คู่มือติดตั้ง](docs/SETUP.th.md) และดาวน์โหลดไฟล์ [`worker.js` ล่าสุด](https://github.com/kittipongboonmawan-sketch/deye-solar-planner/releases/latest/download/worker.js) สิ่งที่ต้องมี:

- บัญชี Cloudflare (ฟรี)
- App ID และ App Secret จาก [Deye Cloud Developer Portal](https://developer.deyecloud.com)
- Telegram Bot ถ้าต้องการแจ้งเตือน (ไม่บังคับ)

## โครงสร้างโค้ด

| ไฟล์ | หน้าที่ |
|---|---|
| `src/planner.js` | ตัวคำนวณล้วน: พยากรณ์ จำลองแบต เลือกเป้า เรียนรู้สถิติ วันหยุด |
| `src/worker.src.js` | Worker: Deye API, Open-Meteo, รอบอัตโนมัติ, ล็อกอิน, Telegram |
| `src/ui.html` | หน้าเว็บทั้งหมด (HTML, CSS, JS ไฟล์เดียว) |
| `src/demo.js` | ข้อมูลจำลองสำหรับหน้าตัวอย่าง |
| `build.mjs` | รวมไฟล์เป็น `dist/worker.js` และ `dist/demo.html` |
| `tests/` | ทดสอบหน่วย (`worker.test.mjs`), ทดสอบผ่านเบราว์เซอร์ (`e2e.mjs`), ทดสอบย้อนหลัง (`backtest.mjs`) |

```bash
node build.mjs                       # สร้าง dist/worker.js
node --test tests/worker.test.mjs    # ทดสอบหน่วย ไม่ต้องติดตั้งอะไรเพิ่ม
```

## งานที่อยากได้คนช่วย

- [ ] ให้เลือกศูนย์ข้อมูล Deye ได้ (ตอนนี้ใช้ `eu1` อย่างเดียว)
- [ ] ปฏิทินวันหยุด TOU ของ MEA (กรุงเทพฯ นนทบุรี สมุทรปราการ)
- [ ] หน้าตั้งค่าครั้งแรก พร้อมปุ่มทดสอบการเชื่อมต่อ Deye
- [ ] ปุ่ม Deploy to Cloudflare และสร้าง KV ให้อัตโนมัติ
- [ ] รองรับ Inverter ที่มีตาราง TOU มากกว่า 6 ช่อง หรือยี่ห้ออื่น
- [ ] หน้าเว็บภาษาอังกฤษ

ดูวิธีร่วมพัฒนาใน [CONTRIBUTING.md](CONTRIBUTING.md)

## ข้อควรระวัง

แอปนี้แก้ค่าใน Inverter ของคุณจริง ใช้โหมด "ดูอย่างเดียว" อย่างน้อย 2–3 วันก่อนเปิดโหมดอัตโนมัติ
ผู้พัฒนาไม่รับผิดชอบความเสียหายที่เกิดจากการใช้งาน (ดู [LICENSE](LICENSE))
ข้อมูลอากาศจาก [Open-Meteo](https://open-meteo.com) (CC BY 4.0) ใช้ฟรีเฉพาะงานที่ไม่ใช่เชิงพาณิชย์

---

## English summary

A Cloudflare Worker that reads tomorrow's solar forecast (ECMWF and ICON via Open-Meteo), learns your home's real PV yield and hourly load from Deye Cloud history, and sets the grid-charge SOC in your Deye hybrid inverter's TOU table every night. Sunny days leave room for solar; cloudy days buy cheap off-peak energy. Once a week, on an all-day off-peak holiday, it tops the battery up to 100% for BMS cell balancing if solar has not done so. Built for Thai TOU tariffs (PEA holiday calendar). Includes a mobile web UI, Telegram alerts and chat commands, and 94 unit tests (`node --test tests/worker.test.mjs`, no dependencies). Contributions welcome; see CONTRIBUTING.md. MIT licensed.
