// 설치 파일·exe·바로 가기 아이콘(build/icon.ico, 여러 크기)과 build/icon.png(256×256)를 크루 그림(src/ui/crew-art.js)에서 만든다.
// 계산은 PixelCrew 의 electron/icons.js 와 같다. PixelCrew 아이콘과 헷갈리지 않게 작업복을 파란색으로 칠한다.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = path.join(import.meta.dirname, '..');
const ART = new Function(`${fs.readFileSync(path.join(ROOT, 'src', 'ui', 'crew-art.js'), 'utf8')}\nreturn CREW_ART;`)();
const SUIT = '#3f7fe0';

function hexToHsl(hex) {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h * 60 + 360) % 360, s, l];
}
function hslToRgb([h, s, l]) {
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [r, g, b].map((v) => Math.round(Math.min(1, Math.max(0, v + m)) * 255));
}
function shiftColor(p, base, target) {
  const [ph, ps, pl] = hexToHsl(p), [bh, bs, bl] = hexToHsl(base), [th, ts, tl] = hexToHsl(target);
  const s = bs ? Math.min(1, ps * (ts / bs)) : ts;
  const l = pl <= bl ? (pl * tl) / bl : tl + ((pl - bl) * (1 - tl)) / (1 - bl);
  return hslToRgb([(th + ph - bh + 360) % 360, s, Math.min(1, Math.max(0, l))]);
}

/** 크루 상반신 n×n RGBA: 서 있기 프레임에서 비니 꼭대기 pad 줄 위부터 자르고, 비니 가운데를 가로 가운데에 둔다 */
function bust(n, pad) {
  const rows = ART.frames.stand;
  const ax = ART.anchor.stand;
  const top = rows.findIndex((r) => /[^.]/.test(r)) - pad;
  const colors = ART.palette.map(([hex, grp]) => (grp === 'suit' ? shiftColor(hex, ART.base.suit, SUIT) : [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))));
  const out = Buffer.alloc(n * n * 4);
  const left = ax - Math.floor(n / 2);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const ch = rows[top + y]?.[left + x];
      if (!ch || ch === '.') continue;
      out.set([...colors[ART.keys.indexOf(ch)], 255], (y * n + x) * 4);
    }
  }
  return out;
}

/** n×n RGBA 를 size×size 로. 크게는 정수배 점 확대(도트가 또렷하다), 작게는 칸 평균(알파 가중) */
function scale(src, n, size) {
  if (size >= 2 * n) {
    const m = Math.floor(size / n), pad = Math.floor((size - n * m) / 2);
    const out = Buffer.alloc(size * size * 4);
    for (let y = 0; y < n * m; y++) {
      for (let x = 0; x < n * m; x++) {
        const i = (Math.floor(y / m) * n + Math.floor(x / m)) * 4;
        src.copy(out, ((y + pad) * size + x + pad) * 4, i, i + 4);
      }
    }
    return out;
  }
  let k = 1;
  while ((n * k) % size && k < 64) k++;
  const f = (n * k) / size;
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let dy = 0; dy < f; dy++) {
        for (let dx = 0; dx < f; dx++) {
          const i = (Math.floor((y * f + dy) / k) * n + Math.floor((x * f + dx) / k)) * 4;
          const al = src[i + 3];
          r += src[i] * al; g += src[i + 1] * al; b += src[i + 2] * al; a += al;
        }
      }
      if (a) out.set([Math.round(r / a), Math.round(g / a), Math.round(b / a), Math.round(a / (f * f))], (y * size + x) * 4);
    }
  }
  return out;
}

function png(rgba, w, h) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const iconPng = (size) => png(scale(bust(30, 1), 30, size), size, size);

function iconIco(sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256]) {
  const imgs = sizes.map(iconPng);
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(sizes.length, 4);
  let offset = head.length;
  sizes.forEach((s, i) => {
    const e = 6 + i * 16;
    head.writeUInt8(s >= 256 ? 0 : s, e);
    head.writeUInt8(s >= 256 ? 0 : s, e + 1);
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(imgs[i].length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += imgs[i].length;
  });
  return Buffer.concat([head, ...imgs]);
}

const dir = path.join(ROOT, 'build');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'icon.png'), iconPng(256));
fs.writeFileSync(path.join(dir, 'icon.ico'), iconIco());
// 창 아이콘(개발 실행에서도 작업 표시줄에 보이게)
fs.writeFileSync(path.join(ROOT, 'src', 'main', 'icon.png'), iconPng(256));
console.log('아이콘:', path.join(dir, 'icon.ico'));
