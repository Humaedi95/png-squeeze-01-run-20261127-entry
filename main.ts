// PNG Squeeze — a lossless PNG re-encoder written from scratch.
//
// Reads /input/<id>/image.png (1280x720 RGBA screenshots) and writes the same
// pixels back as /output/<id>/image.png, as small as possible, losslessly:
//   - colour-type reduction (palette / grey / grey+alpha / RGB / RGBA)
//   - palette entries ordered by luminance, so neighbouring colours get
//     neighbouring indices and row filters predict well
//   - several row-filter strategies tried per image (no filter, Sub, Paeth,
//     and two adaptive per-row strategies); the smallest zlib output wins
//   - zlib level 9, best of the default and filtered strategies
//   - output PNG holds only IHDR, PLTE (type 3 only), tRNS, IDAT (one zlib
//     stream) and IEND, bit depth 8, not interlaced, CRCs correct
// Only Node built-ins are used. No clock reads, no randomness, no work-based
// cut-offs: two runs write identical bytes.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import zlib from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- CRC32 (PNG chunk checksums) ------------------------------------------
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// ---- PNG decoding -----------------------------------------------------------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Decode a PNG into { width, height, rgba } (8-bit RGBA, row-major).
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error('not a PNG');
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let interlace = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported PNG');
  const channels = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const rgba = Buffer.alloc(width * height * 4);
  const prev = Buffer.alloc(stride);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const row = raw.subarray(pos, pos + stride);
    pos += stride;
    const cur = Buffer.alloc(stride);
    const bpp = channels; // bytes per pixel for filtering (bit depth 8)
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 0xff;
      cur[x] = v;
    }
    // Expand the row to RGBA.
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colourType === 6) {
        const s = x * 4;
        rgba[o] = cur[s];
        rgba[o + 1] = cur[s + 1];
        rgba[o + 2] = cur[s + 2];
        rgba[o + 3] = cur[s + 3];
      } else if (colourType === 2) {
        const s = x * 3;
        rgba[o] = cur[s];
        rgba[o + 1] = cur[s + 1];
        rgba[o + 2] = cur[s + 2];
        rgba[o + 3] = 255;
      } else if (colourType === 0) {
        const g = cur[x];
        rgba[o] = g;
        rgba[o + 1] = g;
        rgba[o + 2] = g;
        rgba[o + 3] = 255;
      } else if (colourType === 4) {
        const s = x * 2;
        const g = cur[s];
        rgba[o] = g;
        rgba[o + 1] = g;
        rgba[o + 2] = g;
        rgba[o + 3] = cur[s + 1];
      }
    }
    prev.set(cur);
  }
  return { width, height, rgba };
}

// ---- PNG encoding ------------------------------------------------------------
// Filter one row with filter f (0=None, 1=Sub, 2=Up, 3=Average, 4=Paeth).
function filterRow(raw, prev, bpp, f, out, outOff) {
  const n = raw.length;
  out[outOff] = f;
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? raw[x - bpp] : 0;
    const b = prev[x];
    const c = x >= bpp ? prev[x - bpp] : 0;
    let v;
    if (f === 0) v = raw[x];
    else if (f === 1) v = (raw[x] - a) & 0xff;
    else if (f === 2) v = (raw[x] - b) & 0xff;
    else if (f === 3) v = (raw[x] - ((a + b) >> 1)) & 0xff;
    else v = (raw[x] - paeth(a, b, c)) & 0xff;
    out[outOff + 1 + x] = v;
  }
}

// Pick, per row, the filter minimising a cost; 'abs' sums |signed byte|,
// 'ent' sums the row's estimated entropy in bits.
function filterRowAdaptive(raw, prev, bpp, out, outOff, metric) {
  const n = raw.length;
  let bestFilter = 0;
  let bestCost = Infinity;
  const hist = new Uint32Array(256);
  for (let f = 0; f <= 4; f++) {
    let cost = 0;
    if (metric === 'ent') {
      hist.fill(0);
      for (let x = 0; x < n; x++) {
        const a = x >= bpp ? raw[x - bpp] : 0;
        const b = prev[x];
        const c = x >= bpp ? prev[x - bpp] : 0;
        let v;
        if (f === 0) v = raw[x];
        else if (f === 1) v = (raw[x] - a) & 0xff;
        else if (f === 2) v = (raw[x] - b) & 0xff;
        else if (f === 3) v = (raw[x] - ((a + b) >> 1)) & 0xff;
        else v = (raw[x] - paeth(a, b, c)) & 0xff;
        hist[v]++;
      }
      for (let i = 0; i < 256; i++) {
        if (hist[i]) cost += hist[i] * Math.log2(n / hist[i]);
      }
    } else {
      for (let x = 0; x < n; x++) {
        const a = x >= bpp ? raw[x - bpp] : 0;
        const b = prev[x];
        const c = x >= bpp ? prev[x - bpp] : 0;
        let v;
        if (f === 0) v = raw[x];
        else if (f === 1) v = (raw[x] - a) & 0xff;
        else if (f === 2) v = (raw[x] - b) & 0xff;
        else if (f === 3) v = (raw[x] - ((a + b) >> 1)) & 0xff;
        else v = (raw[x] - paeth(a, b, c)) & 0xff;
        cost += v > 127 ? 256 - v : v;
      }
    }
    if (cost < bestCost) {
      bestCost = cost;
      bestFilter = f;
    }
  }
  filterRow(raw, prev, bpp, bestFilter, out, outOff);
}

function encodePng(width, height, rgba) {
  const pixels = width * height;
  // Analyse the pixels: unique colours, grey-ness, alpha-ness.
  const counts = new Map();
  let allGrey = true;
  let allOpaque = true;
  for (let i = 0; i < pixels; i++) {
    const o = i * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const a = rgba[o + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    const key = (r << 24) | (g << 16) | (b << 8) | a;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  let colourType;
  let bpp; // bytes per pixel in the encoded rows
  let palette = null; // [{r,g,b,a}] for type 3
  let indexOf = null; // Map colour key -> palette index
  let trns = null;
  if (counts.size <= 256) {
    colourType = 3;
    bpp = 1;
    // Order the palette by luminance: neighbouring colours get neighbouring
    // indices, so row filters predict well. Ties break by frequency.
    const lum = (key) =>
      0.299 * ((key >>> 24) & 0xff) + 0.587 * ((key >>> 16) & 0xff) + 0.114 * ((key >>> 8) & 0xff);
    const entries = [...counts.entries()].sort((x, y) => lum(x[0]) - lum(y[0]) || y[1] - x[1]);
    palette = entries.map(([key]) => ({
      r: (key >>> 24) & 0xff,
      g: (key >>> 16) & 0xff,
      b: (key >>> 8) & 0xff,
      a: key & 0xff,
    }));
    indexOf = new Map(entries.map(([key], i) => [key, i]));
    // tRNS: alpha per palette entry, trimmed at the last non-opaque entry.
    let last = -1;
    for (let i = 0; i < palette.length; i++) if (palette[i].a !== 255) last = i;
    if (last >= 0) trns = Buffer.from(palette.slice(0, last + 1).map((p) => p.a));
  } else if (allGrey && allOpaque) {
    colourType = 0;
    bpp = 1;
  } else if (allGrey) {
    colourType = 4;
    bpp = 2;
  } else if (allOpaque) {
    colourType = 2;
    bpp = 3;
  } else {
    colourType = 6;
    bpp = 4;
  }

  // Build the unfiltered encoded rows once.
  const rowBytes = width * bpp;
  const rows = Buffer.alloc(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const base = y * rowBytes;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colourType === 3) {
        const key = (rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3];
        rows[base + x] = indexOf.get(key);
      } else if (colourType === 0) {
        rows[base + x] = rgba[o];
      } else if (colourType === 4) {
        rows[base + x * 2] = rgba[o];
        rows[base + x * 2 + 1] = rgba[o + 3];
      } else if (colourType === 2) {
        rows[base + x * 3] = rgba[o];
        rows[base + x * 3 + 1] = rgba[o + 1];
        rows[base + x * 3 + 2] = rgba[o + 2];
      } else {
        rows[base + x * 4] = rgba[o];
        rows[base + x * 4 + 1] = rgba[o + 1];
        rows[base + x * 4 + 2] = rgba[o + 2];
        rows[base + x * 4 + 3] = rgba[o + 3];
      }
    }
  }

  // Try several filter strategies; keep the one whose zlib output is smallest.
  // Modes: fixed None / Sub / Paeth, and adaptive per-row by entropy / by |byte|.
  const modes = [
    { name: 'none', fixed: 0 },
    { name: 'sub', fixed: 1 },
    { name: 'paeth', fixed: 4 },
    { name: 'ent', metric: 'ent' },
    { name: 'abs', metric: 'abs' },
  ];
  const filtered = Buffer.alloc(height * (rowBytes + 1));
  const prev = Buffer.alloc(rowBytes);
  let bestFiltered = null;
  let bestDeflated = null;
  for (const mode of modes) {
    prev.fill(0);
    for (let y = 0; y < height; y++) {
      const raw = rows.subarray(y * rowBytes, (y + 1) * rowBytes);
      if (mode.fixed !== undefined) {
        filterRow(raw, prev, bpp, mode.fixed, filtered, y * (rowBytes + 1));
      } else {
        filterRowAdaptive(raw, prev, bpp, filtered, y * (rowBytes + 1), mode.metric);
      }
      prev.set(raw);
    }
    const deflated = zlib.deflateSync(filtered, { level: 9, memLevel: 9 });
    if (bestDeflated === null || deflated.length < bestDeflated.length) {
      bestDeflated = deflated;
      bestFiltered = Buffer.from(filtered);
    }
  }
  // The filtered strategy sometimes beats the default on the winning data.
  const alt = zlib.deflateSync(bestFiltered, {
    level: 9,
    memLevel: 9,
    strategy: zlib.constants.Z_FILTERED,
  });
  const idat = alt.length < bestDeflated.length ? alt : bestDeflated;

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colourType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // not interlaced

  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (palette) {
    const plte = Buffer.alloc(palette.length * 3);
    palette.forEach((p, i) => {
      plte[i * 3] = p.r;
      plte[i * 3 + 1] = p.g;
      plte[i * 3 + 2] = p.b;
    });
    parts.push(chunk('PLTE', plte));
    if (trns) parts.push(chunk('tRNS', trns));
  }
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---- main --------------------------------------------------------------------
for (const id of readdirSync(INPUT_DIR).sort()) {
  const { width, height, rgba } = decodePng(readFileSync(join(INPUT_DIR, id, 'image.png')));
  const out = encodePng(width, height, rgba);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
