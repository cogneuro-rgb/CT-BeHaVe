// Unit tests for src/dicom.js. Self-contained: a tiny DICOM writer builds the files (no external data, no Python).
const assert = require('assert'), D = require('../src/dicom.js');
let pass = 0, fail = 0; const t = (n, f) => { try { f(); pass++; console.log('  ok  ' + n); } catch (e) { fail++; console.log('FAIL  ' + n + '\n      ' + e.message); } };

const le16 = (v) => [v & 255, (v >> 8) & 255], le32 = (v) => [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255];
const pad = (b) => (b.length % 2 ? b.concat([32]) : b), A = (s) => Array.from(Buffer.from(s, 'latin1'));
function el(g, e, vr, bytes, explicit) {
  const tag = [...le16(g), ...le16(e)], long = ['OB', 'OW', 'SQ', 'UN', 'UT'].includes(vr);
  if (!explicit) return [...tag, ...le32(bytes.length), ...bytes];
  return long ? [...tag, ...A(vr), 0, 0, ...le32(bytes.length), ...bytes] : [...tag, ...A(vr), ...le16(bytes.length), ...bytes];
}
const ds = (g, e, s, explicit) => el(g, e, 'DS', pad(A(s)), explicit), is = (g, e, s, explicit) => el(g, e, 'IS', pad(A(s)), explicit), us = (g, e, v, explicit) => el(g, e, 'US', le16(v), explicit);
const cs = (g, e, vr, s, explicit) => el(g, e, vr, pad(A(s)), explicit);
function packbits(bytes) { const o = []; for (let i = 0; i < bytes.length;) { let j = i; while (j + 1 < bytes.length && bytes[j + 1] === bytes[i] && j - i < 127) j++; if (j > i) { o.push(257 - (j - i + 1), bytes[i]); i = j + 1; } else { const n = Math.min(bytes.length - i, 64); o.push(n - 1, ...bytes.slice(i, i + n)); i += n; } } return o.length % 2 ? o.concat([0]) : o; }
/** kind: 'explicit' | 'implicit' | 'rle' | 'j2k' */
function makeFile(o) {
  const kind = o.kind || 'explicit', explicit = kind !== 'implicit', R = o.rows || 8, C = o.cols || 8, E = explicit;
  const tsuid = { explicit: '1.2.840.10008.1.2.1', implicit: '1.2.840.10008.1.2', rle: '1.2.840.10008.1.2.5', j2k: '1.2.840.10008.1.2.4.90' }[kind];
  const meta = el(2, 0x10, 'UI', pad(A(tsuid)), true), metaLen = el(2, 0, 'UL', le32(meta.length), true), body = [];
  const add = (b) => body.push(...b);
  add(cs(8, 8, 'CS', 'ORIGINAL\\PRIMARY\\AXIAL', E)); add(cs(8, 0x60, 'CS', 'CT', E)); add(cs(8, 0x103e, 'LO', o.desc || 'Brain 5.0', E));
  // a sequence with undefined length containing an item with undefined length and a nested sequence: must be skipped
  const inner = [...le16(0x8), ...le16(0x1140), ...(E ? [...A('SQ'), 0, 0] : []), ...le32(0xffffffff), 0xfe, 0xff, 0x00, 0xe0, ...le32(0xffffffff), ...cs(8, 0x1150, 'UI', '1.2.3', E), 0xfe, 0xff, 0x0d, 0xe0, ...le32(0), 0xfe, 0xff, 0xdd, 0xe0, ...le32(0)];
  add(inner);
  add(ds(0x18, 0x50, String(o.thick || 5), E)); add(cs(0x10, 0x1010, 'AS', '067Y', E)); add(cs(0x20, 0x0e, 'UI', o.series || '1.9.9', E)); add(is(0x20, 0x13, String(o.inst || 1), E));
  add(ds(0x20, 0x32, `-100\\-100\\${o.z}`, E)); add(ds(0x20, 0x37, '1\\0\\0\\0\\1\\0', E)); add(us(0x28, 2, 1, E)); add(cs(0x28, 4, 'CS', o.mono1 ? 'MONOCHROME1' : 'MONOCHROME2', E));
  add(us(0x28, 0x10, R, E)); add(us(0x28, 0x11, C, E)); add(ds(0x28, 0x30, '0.5\\0.5', E)); add(us(0x28, 0x100, 16, E)); add(us(0x28, 0x101, 12, E)); add(us(0x28, 0x103, 0, E));
  add(ds(0x28, 0x1052, '-1024', E)); add(ds(0x28, 0x1053, '1', E));
  const stored = o.stored || new Array(R * C).fill(1024);
  let px;
  if (kind === 'rle') {
    const hi = packbits(stored.map((v) => v >> 8)), lo = packbits(stored.map((v) => v & 255)), hdr = [...le32(2), ...le32(64), ...le32(64 + hi.length), ...new Array(52).fill(0)], frag = [...hdr, ...hi, ...lo];
    px = [0xe0, 0x7f, 0x10, 0x00, ...A('OB'), 0, 0, ...le32(0xffffffff), 0xfe, 0xff, 0x00, 0xe0, ...le32(0), 0xfe, 0xff, 0x00, 0xe0, ...le32(frag.length), ...frag, 0xfe, 0xff, 0xdd, 0xe0, ...le32(0)];
  } else if (kind === 'j2k') px = [0xe0, 0x7f, 0x10, 0x00, ...A('OB'), 0, 0, ...le32(0xffffffff), 0xfe, 0xff, 0xdd, 0xe0, ...le32(0)];
  else { const b = []; for (const v of stored) b.push(...le16(v)); px = el(0x7fe0, 0x10, 'OW', b, E); }
  return Buffer.from([...new Array(128).fill(0), ...A('DICM'), ...metaLen, ...meta, ...body, ...px]);
}
const ramp = (n) => Array.from({ length: n }, (_, i) => 900 + (i % 400)); // stored values 900..1299 -> HU -124..275

for (const kind of ['explicit', 'implicit', 'rle']) {
  t(`${kind}: geometry, rescale and pixel values read back exactly (undefined-length sequences skipped)`, () => {
    const st = ramp(64), m = D.parse(makeFile({ kind, stored: st, z: 12.5, thick: 2.5, inst: 7 }));
    assert(m.ok, m.reason); assert.strictEqual(m.rows, 8); assert.strictEqual(m.pxRow, 0.5); assert.strictEqual(m.thickness, 2.5); assert.strictEqual(m.instance, 7); assert.strictEqual(m.ageYears, 67);
    assert.deepStrictEqual(m.ipp, [-100, -100, 12.5]); assert.strictEqual(m.modality, 'CT');
    const hu = D.toHU(m); for (let i = 0; i < 64; i++) assert.strictEqual(hu[i], st[i] - 1024);
  });
}
t('window mapping matches BEHaVE (grey 0 = L - W/2, 255 = L + W/2)', () => {
  const g = D.toGray(Float32Array.from([-10, 0, 40, 80, 200]), 80, 40); assert.deepStrictEqual(Array.from(g), [0, 0, 128, 255, 255]);
});
t('MONOCHROME1 is inverted', () => { const m = D.parse(makeFile({ stored: new Array(64).fill(100), mono1: true })); assert.strictEqual(D.toHU(m)[0], -100 - 1024); });
t('JPEG 2000 is recognised and reported, not mis-decoded', () => { const m = D.parse(makeFile({ kind: 'j2k' })); assert(!m.ok && m.unsupported && /JPEG/.test(m.reason), JSON.stringify(m)); assert(/uncompressed/.test(D.explain(m.reason))); });
t('non-DICOM data is rejected', () => { assert(!D.parse(Buffer.from('hello world'.repeat(50))).ok); assert(!D.parse(new Uint8Array(10)).ok); });

function series(zs, opts) { return zs.map((z, i) => ({ meta: D.parse(makeFile(Object.assign({ z, inst: i + 1 }, opts)), { headerOnly: true }), ref: i })); }
t('series: sorted by position, pitch from positions, spans, shuffled input', () => {
  const zs = Array.from({ length: 20 }, (_, i) => i * 2.5), items = series(zs, { thick: 2.5 }); const shuffled = items.map((x) => [Math.sin(x.ref * 7.1), x]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
  const s = D.pickSeries(shuffled); assert(!s.error, s.error); assert.strictEqual(s.items.length, 20); assert.deepStrictEqual(s.z, zs); assert.strictEqual(s.pitch, 2.5); assert.strictEqual(s.pxMm, 0.5);
  const sp = D.spans(s.z); assert(sp.every((v) => Math.abs(v - 2.5) < 1e-9));
});
t('series: descending positions and gaps give a warning and per-slice spans', () => {
  const zs = [0, 2, 4, 6, 8, 14, 16, 18, 20, 22], s = D.pickSeries(series(zs, { thick: 2 })); assert(!s.error); assert.strictEqual(s.pitch, 2); assert(s.warnings.some((w) => /uneven/.test(w)));
  const sp = D.spans(s.z); assert.strictEqual(sp[4], 4); assert.strictEqual(sp[5], 4);
});
t('series: a scout and a short bone series are ignored; the head series wins', () => {
  const head = series(Array.from({ length: 30 }, (_, i) => i * 5), { series: '1.1', desc: 'Brain 5.0 H30' }), scout = series([0, 1, 2], { series: '1.2', desc: 'Scout' }), bone = series(Array.from({ length: 12 }, (_, i) => i), { series: '1.3', desc: 'Bone 1.0' });
  const s = D.pickSeries([...scout, ...bone, ...head]); assert.strictEqual(s.items.length, 30); assert.strictEqual(s.nSeries, 3);
});
t('series: errors are explicit', () => { assert(D.pickSeries([]).error); assert(D.pickSeries(series([0, 1], {})).error); });
t('headBox: finds the skull ring, not the table', () => {
  const R = 128, hu = new Float32Array(R * R).fill(-1000); for (let y = 0; y < R; y++) for (let x = 0; x < R; x++) { const d = Math.hypot(x - 64, y - 60); if (d < 40 && d > 34) hu[y * R + x] = 900; if (y > 118 && x > 10 && x < 25) hu[y * R + x] = 400; }
  const b = D.headBox([hu, hu], R, R); assert(b && b.x0 > 0.1 && b.x0 < 0.25 && b.x1 > 0.75 && b.x1 < 0.9 && b.y1 < 0.88, JSON.stringify(b));
});
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
