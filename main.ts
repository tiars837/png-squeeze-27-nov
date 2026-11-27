// png-squeeze: lossless PNG recompressor, written from scratch.
//
// Reads /input/i001..i008/image.png (1280x720 RGBA screenshots) and writes
// /output/<id>/image.png, the same pixels in as few bytes as possible.
//
// Pipeline per image:
//   1. Decode the stored PNG (inflate + unfilter, all five filter types).
//   2. Reduce the colour representation: palette (<=256 distinct RGBA),
//      grey, grey+alpha, RGB or RGBA, whichever fits exactly.
//   3. Try five filter strategies per image (adaptive per-row choice by
//      minimum sum of absolute signed bytes, plus Paeth-only, Sub-only,
//      Up-only and None-only), trial-compress each with zlib level 6 and
//      keep the smallest.
//   4. Re-compress the winner with zlib level 9 (default and filtered
//      strategies) and keep the smallest.
//   5. Emit a minimal PNG: only IHDR, PLTE, tRNS, IDAT, IEND, bit depth 8,
//      no interlacing, one zlib stream in IDAT.
//
// Node builtins only. No clock, no environment, no randomness: the same
// input always produces the same output bytes.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const WIDTH = 1280;
const HEIGHT = 720;
const IDS = ["i001", "i002", "i003", "i004", "i005", "i006", "i007", "i008"];

// ---------------------------------------------------------------- CRC32
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// ---------------------------------------------------------------- PNG decode
function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error("not a PNG");
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || colorType !== 6) throw new Error("expected 8-bit RGBA input");
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const rgba = Buffer.alloc(width * height * 4);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const row = raw.subarray(src, src + stride);
    src += stride;
    const out = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : rgba.subarray((y - 1) * stride, y * stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= 4 ? out[i - 4] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= 4 ? prev[i - 4] : 0;
      let v = row[i];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paethPredictor(a, b, c)) & 0xff;
      out[i] = v;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analysis
// Reduce RGBA to the cheapest exact representation.
// Returns { colorType, bpp, data, palette (Buffer of RGB triples or null),
//           trns (Buffer of alpha bytes or null) }.
function reduce(rgba, w, h) {
  const n = w * h;
  const colorIndex = new Map();
  const colors = []; // [r, g, b, a] in first-occurrence order
  const freq = [];
  let allGrey = true;
  let allOpaque = true;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    if (colors.length <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      let idx = colorIndex.get(key);
      if (idx === undefined) {
        if (colors.length === 256) {
          colors.push(null); // sentinel: more than 256 distinct colours
        } else {
          idx = colors.length;
          colorIndex.set(key, idx);
          colors.push([r, g, b, a]);
          freq.push(0);
        }
      }
      if (idx !== undefined) freq[idx]++;
    }
  }
  const distinct = colors.length <= 256;

  if (distinct) {
    // Palette, colour type 3. Try three palette orders and keep the one
    // whose adaptively filtered plane trial-compresses smaller:
    // first-occurrence order, most-frequent-first, and luminance order
    // (similar colours get close indices, which makes row filters
    // produce small residuals on smooth areas).
    const orders = [colors.map((_, i) => i)];
    if (colors.length > 1) {
      orders.push(colors.map((_, i) => i).sort((x, y) => freq[y] - freq[x] || x - y));
      orders.push(
        colors
          .map((_, i) => i)
          .sort((x, y) => {
            const lx = 299 * colors[x][0] + 587 * colors[x][1] + 114 * colors[x][2];
            const ly = 299 * colors[y][0] + 587 * colors[y][1] + 114 * colors[y][2];
            return (
              lx - ly ||
              colors[x][0] - colors[y][0] ||
              colors[x][1] - colors[y][1] ||
              colors[x][2] - colors[y][2]
            );
          }),
      );
    }
    let best = null;
    for (const order of orders) {
      const remap = new Map();
      const ordered = order.map((oldIdx, newIdx) => {
        remap.set(oldIdx, newIdx);
        return colors[oldIdx];
      });
      const index = new Map();
      for (const [key, oldIdx] of colorIndex) index.set(key, remap.get(oldIdx));
      const plane = buildIndexPlane(rgba, w, h, index);
      const size = trialSize(applyFilters(plane, w, h, 1, "adaptive"));
      if (best === null || size < best.size) best = { palette: ordered, plane, size };
    }
    const palette = Buffer.alloc(colors.length * 3);
    const trns = Buffer.alloc(colors.length);
    let trnsLen = 0;
    for (let i = 0; i < colors.length; i++) {
      palette[i * 3] = best.palette[i][0];
      palette[i * 3 + 1] = best.palette[i][1];
      palette[i * 3 + 2] = best.palette[i][2];
      trns[i] = best.palette[i][3];
      if (best.palette[i][3] !== 255) trnsLen = i + 1;
    }
    return {
      colorType: 3,
      bpp: 1,
      data: best.plane,
      palette,
      trns: trnsLen > 0 ? trns.subarray(0, trnsLen) : null,
    };
  }

  if (allGrey) {
    const grey = Buffer.alloc(n);
    for (let i = 0; i < n; i++) grey[i] = rgba[i * 4];
    if (allOpaque) return { colorType: 0, bpp: 1, data: grey, palette: null, trns: null };
    const ga = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) {
      ga[i * 2] = rgba[i * 4];
      ga[i * 2 + 1] = rgba[i * 4 + 3];
    }
    return { colorType: 4, bpp: 2, data: ga, palette: null, trns: null };
  }

  if (allOpaque) {
    const rgb = Buffer.alloc(n * 3);
    for (let i = 0; i < n; i++) {
      rgb[i * 3] = rgba[i * 4];
      rgb[i * 3 + 1] = rgba[i * 4 + 1];
      rgb[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return { colorType: 2, bpp: 3, data: rgb, palette: null, trns: null };
  }

  return { colorType: 6, bpp: 4, data: Buffer.from(rgba), palette: null, trns: null };
}

function buildIndexPlane(rgba, w, h, index) {
  const n = w * h;
  const plane = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    const key =
      (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
    plane[i] = index.get(key);
  }
  return plane;
}

// ---------------------------------------------------------------- filtering
function filterRow(type, row, prev, bpp) {
  const out = Buffer.alloc(row.length);
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let v = row[i];
    if (type === 1) v = (v - a) & 0xff;
    else if (type === 2) v = (v - b) & 0xff;
    else if (type === 3) v = (v - ((a + b) >> 1)) & 0xff;
    else if (type === 4) v = (v - paethPredictor(a, b, c)) & 0xff;
    out[i] = v;
  }
  return out;
}

function rowCost(filtered) {
  let s = 0;
  for (let i = 0; i < filtered.length; i++) {
    const v = filtered[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Shannon-entropy estimate of a filtered row, in bits. A better proxy
// for the row's deflate cost than the sum of absolute values when the
// row's bytes are spread out (gradients, photo patches): a row of
// constant 0x80 bytes costs 0 bits here but a lot under sum-of-abs.
const ENT_HIST = new Int32Array(256);
const ENT_TOUCHED = [];
function rowEntropyCost(filtered) {
  ENT_TOUCHED.length = 0;
  for (let i = 0; i < filtered.length; i++) {
    const v = filtered[i];
    if (ENT_HIST[v] === 0) ENT_TOUCHED.push(v);
    ENT_HIST[v]++;
  }
  let bits = 0;
  const n = filtered.length;
  for (const v of ENT_TOUCHED) {
    const c = ENT_HIST[v];
    bits += c * Math.log2(n / c);
    ENT_HIST[v] = 0;
  }
  return bits;
}

// strategy: "adaptive" (min sum of absolute signed bytes) |
// "adaptive-entropy" (min Shannon entropy) | "paeth" | "sub" | "up" | "none"
// Returns the filtered stream: one filter-type byte per row followed by
// the filtered row bytes.
function applyFilters(data, w, h, bpp, strategy) {
  const stride = w * bpp;
  const out = Buffer.alloc(h * (stride + 1));
  let prev = null;
  for (let y = 0; y < h; y++) {
    const row = data.subarray(y * stride, (y + 1) * stride);
    let type;
    let filtered;
    if (strategy === "adaptive" || strategy === "adaptive-entropy") {
      const costFn = strategy === "adaptive" ? rowCost : rowEntropyCost;
      let bestCost = Infinity;
      let bestType = 0;
      let bestRow = null;
      for (let t = 0; t <= 4; t++) {
        const f = filterRow(t, row, prev, bpp);
        const c = costFn(f);
        if (c < bestCost) {
          bestCost = c;
          bestType = t;
          bestRow = f;
        }
      }
      type = bestType;
      filtered = bestRow;
    } else {
      type = strategy === "paeth" ? 4 : strategy === "sub" ? 1 : strategy === "up" ? 2 : 0;
      filtered = filterRow(type, row, prev, bpp);
    }
    const dst = y * (stride + 1);
    out[dst] = type;
    filtered.copy(out, dst + 1);
    prev = row;
  }
  return out;
}

function trialSize(filtered) {
  return zlib.deflateSync(filtered, { level: 6 }).length;
}

// ---------------------------------------------------------------- encode
function encodePng(reduced, w, h) {
  const strategies = ["adaptive", "adaptive-entropy", "paeth", "sub", "up", "none"];
  // Trial-compress every strategy at level 6 and keep the two best; the
  // level-6 ranking is a good proxy but not exact, so the final level-9
  // pass runs on both finalists and keeps the smaller one.
  const ranked = [];
  for (const s of strategies) {
    const filtered = applyFilters(reduced.data, w, h, reduced.bpp, s);
    ranked.push({ s, filtered, size: trialSize(filtered) });
  }
  ranked.sort((a, b) => a.size - b.size);
  const finalists = ranked.slice(0, 2);
  let best = null;
  for (const f of finalists) {
    const plain = zlib.deflateSync(f.filtered, { level: 9 });
    const filt = zlib.deflateSync(f.filtered, {
      level: 9,
      strategy: zlib.constants.Z_FILTERED,
    });
    const mem9 = zlib.deflateSync(f.filtered, { level: 9, memLevel: 9 });
    let cand = plain;
    if (filt.length < cand.length) cand = filt;
    if (mem9.length < cand.length) cand = mem9;
    if (best === null || cand.length < best.length) {
      best = cand;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = reduced.colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const parts = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
  ];
  if (reduced.palette) parts.push(chunk("PLTE", reduced.palette));
  if (reduced.trns) parts.push(chunk("tRNS", reduced.trns));
  parts.push(chunk("IDAT", best));
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// The harness mounts the instance inputs and the output directory and
// names them in the environment (MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR);
// in the container they are /input and /output. Reading these two names
// only locates the mounts — they never change what the program writes.
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR || "/input";
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR || "/output";

// ---------------------------------------------------------------- main
function processInstance(id) {
  const src = path.join(INPUT_DIR, id, "image.png");
  const { width, height, rgba } = decodePng(fs.readFileSync(src));
  if (width !== WIDTH || height !== HEIGHT) throw new Error(`unexpected size ${width}x${height}`);
  const reduced = reduce(rgba, width, height);
  const png = encodePng(reduced, width, height);
  const dir = path.join(OUTPUT_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "image.png"), png);
}

for (const id of IDS) {
  try {
    processInstance(id);
  } catch (err) {
    // Never let one bad instance lose the whole set; the scorer leaves
    // a missing instance unanswered while the others still score.
    process.stderr.write(`png-squeeze: ${id} failed: ${err.message}\n`);
  }
}
