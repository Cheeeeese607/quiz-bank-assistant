import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const SIZES = [16, 32, 48, 128];
const OUT_DIR = path.resolve(process.cwd(), 'public', 'icons');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBytes, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter None
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function blendPixel(buf, width, x, y, r, g, b, a) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  if (ix < 0 || iy < 0 || ix >= width || iy >= width) return;
  const idx = (iy * width + ix) * 4;
  const alpha = clamp(a, 0, 1);
  const inv = 1 - alpha;
  const prevA = buf[idx + 3] / 255;
  const outA = alpha + prevA * inv;
  if (outA <= 0) return;
  buf[idx] = Math.round((r * alpha + buf[idx] * prevA * inv) / outA);
  buf[idx + 1] = Math.round((g * alpha + buf[idx + 1] * prevA * inv) / outA);
  buf[idx + 2] = Math.round((b * alpha + buf[idx + 2] * prevA * inv) / outA);
  buf[idx + 3] = Math.round(outA * 255);
}

function sdRoundedBox(px, py, cx, cy, halfW, halfH, radius) {
  const qx = Math.abs(px - cx) - halfW + radius;
  const qy = Math.abs(py - cy) - halfH + radius;
  const out = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inside = Math.min(Math.max(qx, qy), 0);
  return out + inside - radius;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay || 1), 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const s = size;
  const cx = s * 0.5;
  const cy = s * 0.5;
  const half = s * 0.45;
  const radius = s * 0.22;
  const aa = Math.max(0.75 / s, 0.012);

  for (let y = 0; y < s; y++) {
    for (let x = 0; x < s; x++) {
      const px = x + 0.5;
      const py = y + 0.5;

      // 1. Rounded deep indigo-blue badge background with subtle diagonal gradient
      const bgDist = sdRoundedBox(px, py, cx, cy, half, half, radius);
      const bgAlpha = clamp(0.5 - bgDist / (s * aa), 0, 1);
      if (bgAlpha > 0) {
        const t = (px + py) / (2 * s);
        const r = Math.round(30 + t * 25);   // #1e3a8a -> #3730a3
        const g = Math.round(64 - t * 10);
        const b = Math.round(175 + t * 50);
        blendPixel(rgba, s, x, y, r, g, b, bgAlpha);
      }

      // 2. White stylized page / quiz card inside left-center
      const cardDist = sdRoundedBox(px, py, s * 0.45, s * 0.49, s * 0.22, s * 0.26, s * 0.05);
      const cardAlpha = clamp(0.5 - cardDist / (s * aa), 0, 1);
      if (cardAlpha > 0) {
        blendPixel(rgba, s, x, y, 248, 250, 252, cardAlpha * 0.96);
      }

      // 3. Indigo text lines on the page
      const linePositions = [0.36, 0.47, 0.58];
      const lineWidths = [0.24, 0.20, 0.14];
      for (let i = 0; i < linePositions.length; i++) {
        const ly = s * linePositions[i];
        const lx1 = s * 0.31;
        const lx2 = lx1 + s * lineWidths[i];
        const dLine = sdSegment(px, py, lx1, ly, lx2, ly) - s * 0.025;
        const lAlpha = clamp(0.5 - dLine / (s * aa), 0, 1);
        if (lAlpha > 0) {
          blendPixel(rgba, s, x, y, 79, 70, 229, lAlpha * 0.88);
        }
      }

      // 4. Emerald-mint search ring + handle at bottom-right (matching & answer accent)
      const mx = s * 0.64;
      const my = s * 0.62;
      const mr = s * 0.15;
      const ringThickness = s * 0.045;

      // Handle
      const dHandle = sdSegment(
        px,
        py,
        mx + mr * 0.72,
        my + mr * 0.72,
        s * 0.83,
        s * 0.81
      ) - s * 0.036;
      const handleAlpha = clamp(0.5 - dHandle / (s * aa), 0, 1);
      if (handleAlpha > 0) {
        blendPixel(rgba, s, x, y, 16, 185, 129, handleAlpha);
      }

      // Lens fill
      const distCenter = Math.hypot(px - mx, py - my);
      const dFill = distCenter - mr;
      const fillAlpha = clamp(0.5 - dFill / (s * aa), 0, 1);
      if (fillAlpha > 0) {
        blendPixel(rgba, s, x, y, 209, 250, 229, fillAlpha * 0.94);
      }

      // Lens ring
      const dRing = Math.abs(distCenter - mr) - ringThickness * 0.5;
      const ringAlpha = clamp(0.5 - dRing / (s * aa), 0, 1);
      if (ringAlpha > 0) {
        blendPixel(rgba, s, x, y, 16, 185, 129, ringAlpha);
      }
    }
  }

  return encodePng(size, size, rgba);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const outPath = path.join(OUT_DIR, `icon-${size}.png`);
  fs.writeFileSync(outPath, renderIcon(size));
  console.log(`Generated ${outPath}`);
}
