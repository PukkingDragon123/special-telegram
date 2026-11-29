// Poster layouts for scripts/posters.mjs (evaluated in the page; `imgs`, `W`, `H` are provided).
// Real Thai printed-bill grammar: one big photo, flat colour bands, 2 typefaces, tight hierarchy, little text.
// Sarabun 800/700 = headlines, Plex (IBM Plex Sans Thai Looped) 400/600 = body, Taviraj 900 = the movie title only.

const INK = '#141414';

function rect(g, x, y, w, h, col) { g.fillStyle = col; g.fillRect(x, y, w, h); }

/** draw an image to fill (x,y,w,h), cropped around focus (fx,fy), optional extra zoom */
function cover(g, img, x, y, w, h, fx = 0.5, fy = 0.5, zoom = 1) {
  if (!img) { rect(g, x, y, w, h, '#777'); return; }
  const s = Math.max(w / img.width, h / img.height) * zoom;
  const sw = w / s, sh = h / s;
  const sx = Math.min(img.width - sw, Math.max(0, img.width * fx - sw / 2));
  const sy = Math.min(img.height - sh, Math.max(0, img.height * fy - sh / 2));
  g.drawImage(img, sx, sy, sw, sh, x, y, w, h);
}

/** single line of text; shrinks to maxW */
function text(g, s, x, y, o = {}) {
  const fam = o.fam || 'Sarabun', wt = o.wt || 800, col = o.col || INK, align = o.align || 'center';
  let size = o.size || 40;
  const max = o.maxW || W - 80;
  g.font = `${wt} ${size}px ${fam}`;
  while (g.measureText(s).width > max && size > 10) { size -= 1; g.font = `${wt} ${size}px ${fam}`; }
  g.fillStyle = col; g.textAlign = align;
  if (o.track) { try { g.letterSpacing = o.track + 'px'; } catch { /* old canvas */ } }
  g.fillText(s, x, y);
  try { g.letterSpacing = '0px'; } catch { /* */ }
  return size;
}

const POSTERS = [
  // ---------------------------------------------------------------- muay thai fight card
  {
    id: 'fight_night', cat: 'poster', draw(g) {
      rect(g, 0, 0, W, H, '#f6c400');
      rect(g, 0, 0, W, 214, '#d6161d');
      text(g, 'ศึกมวยไทย', W / 2, 136, { size: 128, col: '#fff' });
      text(g, 'ลานจอดรถหลังตลาดสด', W / 2, 190, { fam: 'Plex', wt: 600, size: 32, col: '#fff' });
      cover(g, imgs.mt_kick, 0, 214, W, 690, 0.5, 0.4);
      // the two corners
      const cols = [['#d6161d', 'ไอ้ปูน ซีเมนต์', 'มุมแดง · 62 กก.'], ['#1446b8', 'เด็กแว่น ขาลม', 'มุมน้ำเงิน · 61 กก.']];
      cols.forEach(([c, n, s], i) => {
        const x0 = 40 + i * (W / 2 - 20), w = W / 2 - 60;
        rect(g, x0, 934, w, 12, c);
        text(g, n, x0 + w / 2, 1004, { size: 50, maxW: w });
        text(g, s, x0 + w / 2, 1044, { fam: 'Plex', wt: 600, size: 26, maxW: w });
      });
      text(g, 'เสาร์นี้ 20.00 น.', W / 2, 1146, { size: 82 });
      rect(g, 0, 1188, W, H - 1188, INK);
      text(g, 'บัตร 50 บาท  ·  ฟรีน้ำแข็งเปล่า  ·  ห้ามเชียร์ด้วยไม้กวาด', W / 2, 1242, { fam: 'Plex', wt: 600, size: 28, col: '#f6c400' });
    },
  },
  // ---------------------------------------------------------------- muay thai gym recruiting
  {
    id: 'gym', cat: 'poster', draw(g) {
      rect(g, 0, 0, W, H, '#f4f1ea');
      cover(g, imgs.wai_kru, 0, 0, W, 640, 0.5, 0.78, 1.18);
      rect(g, 0, 640, W, 16, '#d6161d');
      text(g, 'ค่ายมวยซอยเจ็ด', W / 2, 770, { size: 104 });
      text(g, 'รับสมัครนักเรียน ทุกเพศ ทุกวัย', W / 2, 846, { wt: 700, size: 48, col: '#d6161d' });
      const lines = ['เช้า 06.00–08.00 น.  ·  เย็น 17.00–19.00 น.', 'เดือนละ 1,500 บาท (ผ่อนเป็นข้าวกล่องได้)', 'ครูมวยใจดี เตะไม่แรง (บางวัน)'];
      lines.forEach((l, i) => text(g, l, W / 2, 940 + i * 54, { fam: 'Plex', wt: 400, size: 34 }));
      rect(g, 0, 1170, W, H - 1170, INK);
      text(g, 'สนใจติดต่อ ครูหนุ่ม  โทร 08x-xxx-xxxx', W / 2, 1234, { fam: 'Plex', wt: 600, size: 34, col: '#fff' });
    },
  },
  // ---------------------------------------------------------------- luk thung concert banner
  {
    id: 'lukthung', cat: 'poster', draw(g) {
      rect(g, 0, 0, W, H, '#ffffff');
      rect(g, 0, 0, W, 196, '#d10f6f');
      text(g, 'คอนเสิร์ตลูกทุ่ง', W / 2, 132, { size: 118, col: '#fff' });
      cover(g, imgs.concert, 0, 196, W, 610, 0.5, 0.45);
      text(g, 'ลุงเสียงทอง', W / 2, 922, { size: 116, col: '#d10f6f' });
      text(g, 'พร้อมวงสามช่า หมู่บ้านซอยเจ็ด', W / 2, 990, { wt: 700, size: 46 });
      text(g, 'คืนวันศุกร์ 19.30 น.  ·  ลานวัดซอยเจ็ด', W / 2, 1076, { fam: 'Plex', wt: 600, size: 38 });
      text(g, 'ขอเพลงได้ (แต่ลุงร้องได้เพลงเดียว)', W / 2, 1126, { fam: 'Plex', wt: 400, size: 30 });
      rect(g, 0, 1180, W, H - 1180, '#d10f6f');
      text(g, 'ฟรีตลอดงาน  ·  ห้ามปาขวด', W / 2, 1240, { wt: 800, size: 40, col: '#fff' });
    },
  },
  // ---------------------------------------------------------------- the movie one-sheet
  {
    id: 'movie', cat: 'poster', draw(g) {
      rect(g, 0, 0, W, H, '#0b0b0b');
      cover(g, imgs.wok_fire, 0, 0, W, 930, 0.6, 0.42, 1.0);
      text(g, 'ค่ายหนังซอยเจ็ด เสนอ', W / 2, 70, { fam: 'Plex', wt: 400, size: 28, col: '#d9d9d9', track: 2 });
      text(g, 'เฮียผัด', W / 2, 1052, { fam: 'Taviraj', wt: 900, size: 200, col: '#ffffff' });
      text(g, 'ไฟแรง ใจแรงกว่า', W / 2, 1118, { wt: 700, size: 44, col: '#e8a531' });
      const bill = ['กำกับโดย ลุงเจ้าของรถเข็น  ·  อำนวยการสร้าง เจ๊ร้านข้างๆ', 'นำแสดงโดย เฮียผัด  ไอ้ด่าง  ป้าแดง  และลูกค้าขาประจำ', 'ถ่ายทำที่ลานจอดรถข้างตลาด  ·  ไม่มีกระทะใดได้รับบาดเจ็บ'];
      bill.forEach((l, i) => text(g, l, W / 2, 1166 + i * 28, { fam: 'Plex', wt: 400, size: 20, col: '#9a9a9a' }));
      text(g, 'เร็วๆ นี้', W / 2, 1258, { wt: 800, size: 30, col: '#ffffff' });
    },
  },
  // ---------------------------------------------------------------- night market
  {
    id: 'night_market', cat: 'poster', draw(g) {
      rect(g, 0, 0, W, H, '#0f4d36');
      cover(g, imgs.night_market, 0, 0, W, 690, 0.45, 0.5);
      text(g, 'ตลาดนัดคืนวันพุธ', W / 2, 818, { size: 104, col: '#fff' });
      text(g, 'ของกิน  ·  เสื้อผ้า  ·  ของเล่น  ·  ของมือสอง', W / 2, 894, { fam: 'Plex', wt: 600, size: 36, col: '#cfe9dc' });
      rect(g, 120, 940, W - 240, 4, '#f3c623');
      text(g, 'ทุกวันพุธ 17.00–23.00 น.', W / 2, 1036, { size: 64, col: '#f3c623' });
      text(g, 'หลังปั๊มน้ำมัน ปากซอยเจ็ด', W / 2, 1100, { fam: 'Plex', wt: 600, size: 38, col: '#fff' });
      rect(g, 0, 1176, W, H - 1176, '#f3c623');
      text(g, 'จอดรถฟรี  ·  ห้องน้ำ 5 บาท', W / 2, 1238, { wt: 800, size: 40 });
    },
  },
  // ---------------------------------------------------------------- expectation / reality (real food photos)
  {
    id: 'meme_expect', cat: 'poster', draw(g) {
      rect(g, 0, 0, W, H, '#ffffff');
      const panel = (y, label, img, fx, fy, cap, col) => {
        rect(g, 0, y, W, 96, col);
        text(g, label, W / 2, y + 72, { size: 66, col: '#fff' });
        cover(g, img, 0, y + 96, W, 440, fx, fy);
        text(g, cap, W / 2, y + 590, { fam: 'Plex', wt: 600, size: 32 });
      };
      panel(0, 'สั่งตามรูป', imgs.kaprao_bowl, 0.42, 0.45, 'กะเพราหมูกรอบ ไข่ดาวเยิ้มๆ', '#1a7a3a');
      panel(620, 'ได้ตามจริง', imgs.kaprao_plain, 0.5, 0.55, 'ไข่ดาวไปไหน… หมูกรอบไปไหน…', '#c41a1a');
      rect(g, 0, H - 30, W, 30, INK);
    },
  },
  // ---------------------------------------------------------------- WANTED: the pork-stealing soi dog
  {
    id: 'wanted_dog', cat: 'poster', draw(g) {
      rect(g, 0, 0, W, H, '#f2ede1');
      text(g, 'ประกาศจับ', W / 2, 150, { size: 150, col: '#c41a1a' });
      rect(g, 116, 196, W - 232, 704, INK);
      cover(g, imgs.soi_dog, 122, 202, W - 244, 692, 0.5, 0.72);
      text(g, 'ไอ้ด่าง', W / 2, 1000, { size: 96 });
      text(g, 'ข้อหา: ขโมยหมูสับจากรถเข็น 3 ครั้ง', W / 2, 1060, { fam: 'Plex', wt: 600, size: 36 });
      text(g, 'พบเห็นแจ้ง เฮียผัด หน้าปากซอย', W / 2, 1110, { fam: 'Plex', wt: 400, size: 32 });
      rect(g, 0, 1160, W, H - 1160, '#c41a1a');
      text(g, 'รางวัลนำจับ: ข้าวมันไก่ 1 จาน', W / 2, 1236, { size: 52, col: '#fff' });
    },
  },
  // ---------------------------------------------------------------- the shop's thank-you poster
  {
    id: 'shop_thanks', cat: 'shop', draw(g) {
      rect(g, 0, 0, W, H, '#ffffff');
      cover(g, imgs.kaprao_close, 0, 0, W, 860, 0.42, 0.5);
      text(g, 'ขอบคุณที่อุดหนุน', W / 2, 980, { size: 92, col: '#c41a1a' });
      text(g, 'อร่อยบอกเพื่อน ไม่อร่อยบอกเฮีย', W / 2, 1046, { fam: 'Plex', wt: 600, size: 38 });
      rect(g, 0, 1150, W, H - 1150, '#c41a1a');
      text(g, 'ร้านเฮียผัด  ·  อาหารตามสั่ง', W / 2, 1230, { size: 50, col: '#fff' });
    },
  },
  // ---------------------------------------------------------------- casino: baccarat PSA
  {
    id: 'casino_baccarat', cat: 'casino', draw(g) {
      rect(g, 0, 0, W, H, '#151515');
      cover(g, imgs.baccarat, 0, 0, W, 700, 0.5, 0.5);
      rect(g, 0, 700, W, 150, '#8f0f12');
      text(g, 'บาคาร่า', W / 2, 818, { size: 120, col: '#fff' });
      text(g, 'ที่นี่มีคนรวยคนเดียว', W / 2, 950, { size: 72, col: '#fff' });
      text(g, 'คือเจ้ามือ', W / 2, 1036, { size: 72, col: '#e8a531' });
      text(g, 'เล่นเท่าที่เสียได้ (ซึ่งก็คือ 0 บาท)', W / 2, 1120, { fam: 'Plex', wt: 400, size: 32, col: '#bdbdbd' });
      rect(g, 0, 1190, W, H - 1190, '#8f0f12');
      text(g, 'ด้วยความปรารถนาดีจาก คนที่เพิ่งหมดตัว', W / 2, 1244, { fam: 'Plex', wt: 600, size: 28, col: '#fff' });
    },
  },
  // ---------------------------------------------------------------- casino bar: muay thai on the big screen
  {
    id: 'casino_muaytv', cat: 'casino', draw(g) {
      rect(g, 0, 0, W, H, '#f6c400');
      rect(g, 0, 0, W, 200, INK);
      text(g, 'ถ่ายทอดสดมวยไทย', W / 2, 132, { size: 104, col: '#f6c400' });
      cover(g, imgs.mt_ring, 0, 200, W, 640, 0.38, 0.5, 1.12);
      text(g, 'ทุกคืนวันอาทิตย์', W / 2, 960, { size: 88 });
      text(g, 'จอใหญ่ หน้าบาร์  ·  เปิดเสียงดังสุด', W / 2, 1030, { fam: 'Plex', wt: 600, size: 38 });
      text(g, 'เชียร์ผิดมุม เลี้ยงทั้งโต๊ะ', W / 2, 1090, { fam: 'Plex', wt: 400, size: 34 });
      rect(g, 0, 1170, W, H - 1170, '#d6161d');
      text(g, 'เริ่ม 21.00 น.', W / 2, 1238, { size: 54, col: '#fff' });
    },
  },
  // ---------------------------------------------------------------- casino: printed house-rules notice (text only)
  {
    id: 'casino_notice', cat: 'casino', draw(g) {
      rect(g, 0, 0, W, H, '#fbfaf6');
      rect(g, 0, 0, W, 210, '#c41a1a');
      text(g, 'ประกาศ', W / 2, 150, { size: 140, col: '#fff' });
      text(g, 'ระเบียบภายในร้าน', W / 2, 310, { size: 64 });
      const rules = ['ห้ามยืนท่าแปลกๆ ขวางทางเดิน', 'ห้ามชี้หน้ากันแล้วตะโกนชื่อท่า', 'ห้ามทำเสียงข่มขู่ "โกะ โกะ โกะ"', 'ห้ามใส่เสื้อโค้ทยาวในร้าน (ร้อน)', 'เสียแล้ว ห้ามขอย้อนเวลา'];
      rules.forEach((r, i) => {
        const y = 440 + i * 128;
        text(g, String(i + 1) + '.', 96, y, { align: 'left', size: 56, col: '#c41a1a' });
        text(g, r, 160, y, { align: 'left', fam: 'Plex', wt: 600, size: 46, maxW: W - 220 });
      });
      rect(g, 80, 1080, W - 160, 3, INK);
      text(g, 'ฝ่าฝืน ปรับ 500 บาท', W / 2, 1160, { size: 58, col: '#c41a1a' });
      text(g, 'ฝ่ายบริหาร', W - 80, 1236, { align: 'right', fam: 'Plex', wt: 400, size: 32 });
    },
  },
];
