// png-squeeze: a lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// Strategy (written from scratch for this competition):
//   1. Decode the stored input PNG (colour type 6, unfiltered rows).
//   2. Analyse the image: opaque? grey? how many distinct colours?
//   3. Try every lossless colour form that can hold it exactly:
//        palette (by count, by luminance), grey, grey+alpha, RGB, RGBA,
//        and the tRNS-key trick (one fully transparent value, rest opaque).
//   4. For each form, build every filter choice in a single pass over the
//      rows (fixed 0, fixed 4, min-sum adaptive, fewest-pairs adaptive and
//      brute force, where each row's filter is picked by actually deflating
//      it against the 32 KiB written before it), screen each at zlib level 6
//      and keep the smallest.
//   5. Re-compress the best few at zlib level 9 (memLevel 9, default and
//      filtered strategies) and write the smallest PNG.
// Fully deterministic: no clock, no randomness, no environment reads; the
// same input always produces the same output bytes.
//
// Usage: node main.ts  (reads /input/<id>/image.png, writes /output/<id>/image.png)
//   MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override the directories (dev use).
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- PNG out
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngOf(chunks) {
  let size = SIG.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG in
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  if (bytes.length < 8 || SIG.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`bad CRC in ${type}`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.depth !== 8) throw new Error('bit depth is not 8');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error(`unexpected chunk ${type}`);
  }
  if (!header || idat.length === 0) throw new Error('missing IHDR/IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('inflated size mismatch');
  // Unfilter in place, row by row.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`bad filter type ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  // Expand to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i] * 3;
      rgba[d] = palette[e];
      rgba[d + 1] = palette[e + 1];
      rgba[d + 2] = palette[e + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// Sum of a filtered row's bytes read as signed values, absolute.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct neighbouring byte pairs a filtered row holds.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------- analysis
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS:
// every pixel is opaque or that exact value at alpha 0, and no opaque pixel
// uses that value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// A palette form: transparent entries first, then by count or by luminance.
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// The channel form (grey / grey+alpha / RGB / RGBA, with a tRNS key when one fits).
function channelForm(rgba, opaque, grey) {
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  return { colourType: ct, bpp: { 0: 1, 2: 3, 4: 2, 6: 4 }[ct], samples: samplesOf(rgba, ct), plte: null, trns };
}

// ---------------------------------------------------------------- screening
const SCREEN = { level: 6, memLevel: 8 };
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Build one filtered buffer per choice in a single pass over the rows:
// fixed 0, fixed 4, min-sum adaptive, fewest-pairs adaptive, brute force
// (each row's filter picked by deflating it against the 32 KiB before it).
// `choices` names the subset to build. Returns [{choice, data}].
function buildFiltered(samples, width, height, bpp, choices) {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const outs = new Map();
  for (const c of choices) outs.set(c, new Uint8Array(height * rowLen));
  const trial = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const bruteRow = new Uint8Array(rowLen);
  const wantBrute = outs.has('brute');
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * rowLen;
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, trial[t]);
    if (outs.has(0)) {
      const o = outs.get(0);
      o[at] = 0;
      o.set(trial[0], at + 1);
    }
    for (const fx of [1, 2]) {
      if (outs.has(fx)) {
        const o = outs.get(fx);
        o[at] = fx;
        o.set(trial[fx], at + 1);
      }
    }
    if (outs.has(4)) {
      const o = outs.get(4);
      o[at] = 4;
      o.set(trial[4], at + 1);
    }
    if (outs.has('minsum')) {
      let bt = 0;
      let bs = Infinity;
      for (let t = 0; t < 5; t++) {
        const s = signedSum(trial[t]);
        if (s < bs) {
          bs = s;
          bt = t;
        }
      }
      const o = outs.get('minsum');
      o[at] = bt;
      o.set(trial[bt], at + 1);
    }
    if (outs.has('pairs')) {
      let bt = 0;
      let bs = Infinity;
      for (let t = 0; t < 5; t++) {
        const s = pairsOf(trial[t], seen, ++stamp);
        if (s < bs) {
          bs = s;
          bt = t;
        }
      }
      const o = outs.get('pairs');
      o[at] = bt;
      o.set(trial[bt], at + 1);
    }
    if (wantBrute) {
      const o = outs.get('brute');
      const before = o.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      let bt = 0;
      let bs = Infinity;
      for (let t = 0; t < 5; t++) {
        bruteRow[0] = t;
        bruteRow.set(trial[t], 1);
        const len = deflateSync(
          bruteRow,
          before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 8 } : { level: BRUTE_LEVEL, memLevel: 8, dictionary: before },
        ).length;
        if (len < bs) {
          bs = len;
          bt = t;
        }
      }
      o[at] = bt;
      o.set(trial[bt], at + 1);
    }
  }
  return [...outs.entries()].map(([choice, data]) => ({ choice, data }));
}

// ---------------------------------------------------------------- deflate
import { createDeflate } from 'node:zlib';

// One zlib stream of `data`, cut into deflate blocks at every `everyRows` rows
// (a Z_SYNC_FLUSH ends the current block and starts a fresh Huffman tree
// without resetting the window, so a block boundary at a content change can
// beat zlib's own buffer-driven splits). Deterministic: same input, same
// flush points, same bytes.
function deflateFlushed(data, rowLen, everyRows, strategy) {
  return new Promise((resolve, reject) => {
    const d = createDeflate({ level: 9, memLevel: 8, strategy });
    const parts = [];
    d.on('data', (c) => parts.push(c));
    d.on('error', reject);
    d.on('end', () => resolve(Buffer.concat(parts)));
    let at = 0;
    const step = () => {
      if (at >= data.length) {
        d.end();
        return;
      }
      const end = Math.min(data.length, at + everyRows * rowLen);
      d.write(data.subarray(at, end), () => {
        if (end < data.length) d.flush(constants.Z_SYNC_FLUSH, step);
        else d.end();
      });
      at = end;
    };
    step();
  });
}

// ---------------------------------------------------------------- per image
async function encodeImage(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) forms.push({ form: paletteForm(rgba, colours, order), choices: [0, 1, 2, 4, 'minsum', 'brute'] });
    if (!grey) {
      // A palette holds the image in a third of the bytes of RGB or less;
      // the channel form cannot win, so it is not tried.
    } else {
      forms.push({ form: channelForm(rgba, opaque, grey), choices: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
    }
  } else {
    forms.push({ form: channelForm(rgba, opaque, grey), choices: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  }

  // Screen every (form, filter choice) at zlib level 6.
  const screened = [];
  for (const { form, choices } of forms) {
    const chunks = chunkBytes(form);
    for (const { choice, data } of buildFiltered(form.samples, width, height, form.bpp, choices)) {
      const z = deflateSync(data, SCREEN);
      if (process.env.PNG_DEBUG) console.error(`screen ct${form.colourType} ${String(choice)} ${z.length + chunks}`);
      screened.push({ form, choice, data, bytes: z.length + chunks });
    }
  }
  screened.sort((a, b) => a.bytes - b.bytes);

  // Final: the best two screened candidates, each at zlib level 9 / memLevel 8
  // (memLevel 9 measures consistently worse than 8 on this data), default and
  // filtered strategies, and level 6 / memLevel 8 for insurance. Smallest
  // total file wins.
  const finalists = screened.slice(0, 2);
  let best = null;
  const consider = (form, data, z) => {
    const total = z.length + chunkBytes(form) + 57; // sig + IHDR + IDAT hdr + IEND
    if (best === null || total < best.total) best = { form, data, total, z };
  };
  for (const c of finalists) {
    consider(c.form, c.data, deflateSync(c.data, { level: 9, memLevel: 8 }));
    consider(c.form, c.data, deflateSync(c.data, { level: 9, memLevel: 8, strategy: constants.Z_FILTERED }));
    consider(c.form, c.data, deflateSync(c.data, SCREEN));
  }
  // Block-split flushes on the best candidate's data, for large images only:
  // the gain on small ones does not pay for the extra deflates.
  if (best.data.length > 1000000) {
    const rowLen = width * best.form.bpp + 1;
    for (const every of [24, 45, 60, 90, 180]) {
      for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
        consider(best.form, best.data, await deflateFlushed(best.data, rowLen, every, strategy));
      }
    }
  }
  const winner = best;
  const winnerZ = winner.z;
  const chunks = [['IHDR', ihdrOf(width, height, winner.form.colourType)]];
  if (winner.form.plte !== null) chunks.push(['PLTE', winner.form.plte]);
  if (winner.form.trns !== null) chunks.push(['tRNS', winner.form.trns]);
  chunks.push(['IDAT', new Uint8Array(winnerZ)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- safety net
// A trivially correct encoding (RGBA, every row Paeth, zlib level 9): the
// fallback if the screened winner ever failed to decode back exactly.
function packSafe(rgba, width, height) {
  const stride = width * 4;
  const raw = new Uint8Array(height * (stride + 1));
  const row = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const cur = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : rgba.subarray((y - 1) * stride, y * stride);
    raw[y * (stride + 1)] = 4;
    filterRow(4, cur, prev, 4, row);
    raw.set(row, y * (stride + 1) + 1);
  }
  const z = deflateSync(raw, { level: 9, memLevel: 8 });
  return pngOf([
    ['IHDR', ihdrOf(width, height, 6)],
    ['IDAT', new Uint8Array(z)],
    ['IEND', new Uint8Array(0)],
  ]);
}

function rgbaEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (image.width !== WIDTH || image.height !== HEIGHT) throw new Error(`${id}: not ${WIDTH}x${HEIGHT}`);
  let png = await encodeImage(image.rgba, image.width, image.height);
  // Verify the answer decodes back to the exact pixels; fall back to the
  // safe encoding if anything is off.
  let good = false;
  try {
    const back = decodePng(new Uint8Array(png));
    good = back.width === WIDTH && back.height === HEIGHT && rgbaEqual(back.rgba, image.rgba);
  } catch {
    good = false;
  }
  if (!good) png = packSafe(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
