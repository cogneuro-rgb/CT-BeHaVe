'use strict';
const assert = require('assert');
const B = require('../src/core.js');
const { makePhantom } = require('./phantom.js');

let pass = 0, fail = 0;
function t(name, fn) { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('FAIL  ' + name + '\n      ' + e.message); } }
const within = (v, truth, tol, label) => assert(Math.abs(v - truth) / truth <= tol, `${label}: got ${v.toFixed(2)} vs ${truth.toFixed(2)} (tol ${tol * 100}%)`);

console.log('BEHaVE core tests');

/* ---- morphology & labelling ---- */
t('erode/dilate/open behave like discs', () => {
  const w = 40, h = 40, m = new Uint8Array(w * h);
  for (let y = 10; y < 30; y++) for (let x = 10; x < 30; x++) m[y * w + x] = 1; // 20×20 square
  m[5 * w + 5] = 1; // speck
  const o = B.open(m, w, h, 2);
  assert.strictEqual(o[5 * w + 5], 0, 'speck removed');
  assert.strictEqual(o[20 * w + 20], 1, 'square kept');
  const e = B.erode(m, w, h, 3); let c = 0; for (const v of e) c += v;
  assert.strictEqual(c, 14 * 14 + 0, 'erosion by 3 shrinks 20→14 per side (speck gone)');
});
t('labelVolume 3D connectivity', () => {
  const w = 5, h = 5, d = 3, m = new Uint8Array(w * h * d);
  m[0 * 25 + 12] = 1; m[1 * 25 + 12] = 1; m[2 * 25 + 12] = 1; m[0 * 25 + 0] = 1;
  const L = B.labelVolume(m, w, h, d);
  assert.strictEqual(L.count, 2); assert.deepStrictEqual(L.sizes.slice(1).sort(), [1, 3]);
});
t('fillHoles', () => {
  const w = 20, h = 20, m = new Uint8Array(w * h);
  for (let i = 5; i < 15; i++) { m[5 * w + i] = m[14 * w + i] = m[i * w + 5] = m[i * w + 14] = 1; }
  const f = B.fillHoles(m, w, h); assert.strictEqual(f[10 * w + 10], 1); assert.strictEqual(f[2 * w + 2], 0);
});

/* ---- geometry ---- */
t('ABC measurement of a known rectangle', () => {
  const w = 60, h = 60, masks = [];
  for (let z = 0; z < 5; z++) { const m = new Uint8Array(w * h); for (let y = 20; y < 30; y++) for (let x = 10; x < 40; x++) m[y * w + x] = 1; masks.push(m); }
  const r = B.measure(masks, w, h, 1, 2); // 30×10 px, 1 mm/px, 2 mm spacing, 5 slices
  within(r.volMl, 30 * 10 * 5 * 2 / 1000, 1e-9, 'planimetric volume');
  // longest Feret diameter of a 30×10 rectangle is its diagonal; B is the extent perpendicular to it
  within(r.abc.Amm, Math.hypot(30, 10), 0.01, 'A'); within(r.abc.Bmm, (2 * 30 * 10) / Math.hypot(30, 10), 0.01, 'B'); within(r.abc.Cmm, 10, 0.01, 'C');
});

/* ---- overlay parsing ---- */
t('parseOverlayText — GE style', () => {
  const o = B.parseOverlayText('Im: 12/30  Thickness: 5.0mm  Loc: I 23.5  W:80 L:40  FOV 220');
  assert.strictEqual(o.thicknessMm, 5); assert.strictEqual(o.locMm, -23.5); assert.deepStrictEqual(o.win, { W: 80, L: 40 });
  assert.strictEqual(o.imageNo, 12); assert.strictEqual(o.imageTotal, 30); assert.strictEqual(o.fovMm, 220);
});
t('parseOverlayText — Siemens style', () => {
  const o = B.parseOverlayText('SL 4.0   Loc: -12.5   WW: 80 WL: 35');
  assert.strictEqual(o.thicknessMm, 4); assert.strictEqual(o.locMm, -12.5);
});
t('parseOverlayText — nothing to find', () => assert.deepStrictEqual(B.parseOverlayText('Patient A  Hospital'), {}));
t('combineOverlay: robust spacing despite an OCR digit error and a dropped frame', () => {
  const L = [172.5, -67.5, -2.5, 7.5, 67.5, 72.5], I = [0, 1, 14, 15, 27, 28]; // first reading is wrong ("I 72.5" → "172.5"); true spacing 5
  const r = B.combineOverlay(I.map((index, k) => ({ index, info: { locMm: L[k], thicknessMm: 5 } })));
  assert(r.spacingMm > 4.75 && r.spacingMm < 5.3, 'spacing ' + r.spacingMm); assert.strictEqual(r.thicknessMm, 5);
  assert.strictEqual(B.combineOverlay([{ index: 0, info: { locMm: 10 } }, { index: 1, info: { locMm: 15 } }]).spacingMm, 5);
  assert.strictEqual(B.combineOverlay([{ index: 0, info: {} }]).spacingMm, null);
});

/* ---- frame selection ---- */
t('selectDistinct: pauses → one frame per slice, blurred transitions dropped', () => {
  const ph = makePhantom({ nSlices: 8 }), samples = [];
  const sigOf = (g) => B.frameSignature(g, ph.w, ph.h);
  const blurry = (g) => Uint8Array.from(B.blur(g, ph.w, ph.h, 4));
  ph.slices.forEach((g, i) => {
    if (i > 0) samples.push(sigOf(blurry(g)), sigOf(blurry(ph.slices[i - 1]))); // fast transition frames: blurred, unrelated
    for (let k = 0; k < 4; k++) samples.push(sigOf(g)); // 4 samples of a pause
  });
  const sel = B.selectDistinct(samples, { thr: 0.4 });
  assert.strictEqual(sel.length, 8, 'expected 8 slices, got ' + sel.length);
});
t('selectDistinct: continuous scrolling keeps every frame', () => {
  const ph = makePhantom({ nSlices: 10 });
  const sel = B.selectDistinct(ph.slices.map((g) => B.frameSignature(g, ph.w, ph.h)), { thr: 0.4 });
  assert.strictEqual(sel.length, 10);
});
t('autoDupThreshold: bimodal diffs (noisy camera pauses) → threshold between the clusters', () => {
  const ph = makePhantom({ nSlices: 20 }), samples = [], noisy = (g, seed) => { const r = require('./phantom.js').rng(seed), o = new Uint8Array(g); for (let i = 0; i < o.length; i++) o[i] = Math.max(0, Math.min(255, o[i] + (r() - 0.5) * 30)); return o; };
  ph.slices.slice(0, 8).forEach((g, i) => { for (let k = 0; k < 5; k++) samples.push(B.frameSignature(noisy(g, i * 10 + k + 1), ph.w, ph.h)); });
  const sel = B.selectDistinct(samples, { thr: 'auto' });
  assert.strictEqual(sel.length, 8, `kept ${sel.length} at thr ${sel.thr && sel.thr.toFixed(2)}`);
});
t('autoDupThreshold: continuous scrolling falls back to 0.4', () => {
  const ph = makePhantom({ nSlices: 20 }); const sel = B.selectDistinct(ph.slices.map((g) => B.frameSignature(g, ph.w, ph.h)), { thr: 'auto' });
  assert.strictEqual(sel.thr, 0.4); assert.strictEqual(sel.length, 20);
});
t('selectDistinct(norm): noisy, exposure-flickering, variable-length pauses → one frame per slice', () => {
  const ph = makePhantom({ nSlices: 20 }), P = require('./phantom.js'), samples = [];
  const cam = (g, seed, gain) => { const r = P.rng(seed), o = new Uint8Array(g); for (let i = 0; i < o.length; i++) o[i] = Math.max(0, Math.min(255, o[i] * gain + (r() - 0.5) * 30)); return o; };
  let seed = 1;
  ph.slices.slice(0, 8).forEach((g, i) => { const reps = 2 + (i % 4); for (let k = 0; k < reps; k++) samples.push(B.frameSignature(cam(g, seed++, 0.92 + 0.16 * ((seed * 7) % 10) / 10), ph.w, ph.h)); });
  const sel = B.selectDistinct(samples, { thr: 'auto', norm: true });
  assert.strictEqual(sel.length, 8, `kept ${sel.length} of 8 at thr ${sel.thr.toFixed(3)}`);
});
t('selectDistinct(norm): slow drift inside one pause is not split (running-mean reference)', () => {
  const ph = makePhantom({ nSlices: 3 }), g = ph.slices[1], samples = [];
  for (let k = 0; k < 12; k++) { const o = new Uint8Array(g); for (let i = 0; i < o.length; i++) o[i] = Math.min(255, o[i] + k); samples.push(B.frameSignature(o, ph.w, ph.h)); }
  assert.strictEqual(B.selectDistinct(samples, { thr: 0.05, norm: true }).length, 1);
});
t('cleanImageNumbers: misread digit dropped, gap interpolated, repeats kept', () => {
  const r = B.cleanImageNumbers([4, 4, 6, null, 9, 99, 12, 13, 13, 17]);
  assert.ok(r.ok); assert.deepStrictEqual(r.dropped, [5]); assert.strictEqual(r.nums[3], 7.5); assert.strictEqual(r.nums[5], 10.5); assert.strictEqual(r.nums[1], 4);
  assert.strictEqual(B.cleanImageNumbers([1, null, null]).ok, false);
  const d = B.cleanImageNumbers([30, 28, 27, 25]); assert.strictEqual(d.dir, -1); assert.deepStrictEqual(d.nums, [30, 28, 27, 25]);
});
t('spansFromImageNumbers: spans add up to thickness x images covered', () => {
  const sp = B.spansFromImageNumbers([10, 12, 13, 16], 2); assert.deepStrictEqual(sp, [3, 3, 4, 4]);
  assert.strictEqual(sp.reduce((a, b) => a + b, 0), 2 * (16 - 10 + 1));
});
t('measure with per-frame spans: volume = sum(area x span)', () => {
  const w = 10, h = 10, m1 = new Uint8Array(100).fill(1), m2 = new Uint8Array(100).fill(1);
  const r = B.measure([m1, m2], w, h, 1, 5, [2, 6]); assert.ok(Math.abs(r.volMl - (100 * 2 + 100 * 6) / 1000) < 1e-9);
  assert.ok(Math.abs(B.measure([m1, m2], w, h, 1, 5).volMl - 1) < 1e-9);
});
t('volumeChecks: stable clot passes; lopsided sampling and truncation are flagged', () => {
  const A = [0, 0, 100, 300, 500, 520, 480, 300, 120, 0, 0, 0], nums = [1, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18];
  const ok = B.volumeChecks({ areasMm2: A, nums, thickness: 2, spacing: 3, volMl: 7, abcMl: 6, imgInfo: { read: 12 } });
  assert.ok(ok.every((c) => c.status === 'ok'), JSON.stringify(ok.filter((c) => c.status !== 'ok')));
  const cut = B.volumeChecks({ areasMm2: [300, 500, 520, 480, 300, 100, 0, 0], nums: null, spacing: 2, volMl: 5 });
  assert.ok(cut.find((c) => c.id === 'ends').status === 'warn'); assert.ok(cut.find((c) => c.id === 'numbers').status === 'warn');
  const spiky = B.volumeChecks({ areasMm2: [0, 100, 900, 100, 900, 100, 900, 100, 0], nums: null, spacing: 2, volMl: 5 });
  assert.notStrictEqual(spiky.find((c) => c.id === 'subsample').status, 'ok');
});
t('autoCropMulti: portrait frame, skull partly broken, glare/UI frames ignored', () => {
  const W = 180, H = 320, mk = (cx, cy, rx, ry, hole) => { const g = new Float32Array(W * H).fill(40); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const d = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2; if (d <= 1 && d > 0.78) g[y * W + x] = 250; else if (d <= 0.78) g[y * W + x] = 110; } if (hole) for (let y = cy - 6; y < cy + 6; y++) for (let x = cx - ry; x < cx + ry; x++) if (x >= 0 && x < W) g[y * W + x] = 40; return g; };
  const frames = [mk(90, 170, 60, 80), mk(92, 168, 66, 84), mk(88, 172, 64, 82, true), mk(90, 170, 40, 50), mk(90, 169, 62, 80)];
  const glare = new Float32Array(W * H).fill(40); for (let y = 0; y < 30; y++) for (let x = 0; x < W; x++) glare[y * W + x] = 255; frames.push(glare);
  const b = B.autoCropMulti(frames, W, H); assert.ok(b.found, 'found');
  assert.ok(b.x0 * W <= 24 && b.x1 * W >= 156 && b.y0 * H <= 86 && b.y1 * H >= 254, JSON.stringify(b)); // whole skull (x 24-156, y 86-254) inside the box
});
t('autoCropMulti: small head in a landscape frame with a bright UI bar still gets the whole skull', () => {
  const W = 320, H = 180, ring = (cx, cy, rx, ry, g) => { for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const d = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2; if (d <= 1 && d > 0.8) { const a = Math.atan2(y - cy, x - cx); if (!(a > 0.2 && a < 0.5)) g[y * W + x] = 230; } else if (d <= 0.8) g[y * W + x] = 100; } };
  const frames = [0, 1, 2, 3, 4, 5, 6].map((k) => { const g = new Float32Array(W * H).fill(30); for (let y = 0; y < 10; y++) for (let x = 0; x < W; x++) g[y * W + x] = 250; ring(200 + k, 100, 28 + k, 34, g); return g; });
  const b = B.autoCropMulti(frames, W, H); assert.ok(b.found, 'found');
  assert.ok(b.x0 * W <= 172 && b.x1 * W >= 234 && b.y0 * H <= 66 && b.y1 * H >= 134, JSON.stringify(b));
});
t('headCloud: ellipsoid stack gives right dimensions and shows squash when spacing is wrong', () => {
  const W = 128, H = 128, rx = 35, ry = 45, rz = 30, mk = (z, sp) => { const f = 1 - (z / rz) ** 2; if (f <= 0) return null; const m = new Uint8Array(W * H); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (((x - 64) / (rx * Math.sqrt(f))) ** 2 + ((y - 64) / (ry * Math.sqrt(f))) ** 2 <= 1) m[y * W + x] = 1; return m; };
  const sp = 2, zs = []; for (let z = -rz + 1; z < rz; z += sp) zs.push(z);
  const masks = zs.map((z) => mk(z)), c = B.headCloud(masks, null, W, H, 1, null, sp);
  assert.ok(c.n > 500 && Math.abs(c.dims.wMm - 2 * rx) < 4 && Math.abs(c.dims.apMm - 2 * ry) < 4 && Math.abs(c.dims.hMm - 2 * rz) < 4, JSON.stringify(c.dims));
  const c5 = B.headCloud(masks, null, W, H, 1, null, 5); assert.ok(Math.abs(c5.dims.hMm / c.dims.hMm - 2.5) < 0.1, 'height scales with spacing');
});
t('headCloud: zpos places frames at true positions and fillPitch interpolates skipped images', () => {
  const W = 64, H = 64, disc = (r) => { const m = new Uint8Array(W * H); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if ((x - 32) ** 2 + (y - 32) ** 2 <= r * r) m[y * W + x] = 1; return m; };
  const masks = [disc(10), disc(14), disc(20)], c = B.headCloud(masks, null, W, H, 1, [1, 3, 4], 2, 36000, [0, 1, 4], 1);
  const zs = new Set(); for (let k = 0; k < c.pts.length; k += 4) if (c.pts[k + 3] === 0) zs.add(Math.round((c.pts[k + 2] - c.pts[2]) * 10) / 10);
  assert.strictEqual(zs.size, 3, 'three captured levels'); let fill = 0; for (let k = 3; k < c.pts.length; k += 4) if (c.pts[k] === 2) fill++;
  assert.ok(fill > 50, 'skipped images filled between 1 and 4: ' + fill); assert.ok(Math.abs(c.dims.hMm - 6.5) < 0.01, 'height from true positions ' + c.dims.hMm);
});
t('fitSkull: recovers the spacing of an ellipsoidal head despite skipped frames, a missing base and spike frames', () => {
  const rx = 65, ry = 83, c = 62, sp = 3, fr = []; // semi-axes in mm; frames every 3 mm, but only z from -0.9c (base missing below) up to the vertex, every 3rd and 4th frame dropped
  let idx = 0; for (let z = -0.8 * c; z < 0.97 * c; z += sp, idx++) { if (idx % 4 === 3) continue; const g = 1 - (z / c) ** 2; fr.push({ u: idx, area: Math.PI * rx * ry * g * 1.0, w: 2 * rx * Math.sqrt(g), ap: 2 * ry * Math.sqrt(g) }); }
  fr.unshift({ u: -9, area: 41000, w: 190, ap: 240 }); // spike: an isolated frame far from the head
  const r = B.fitSkull(fr); assert.ok(r && r.coverage === 'ok', JSON.stringify(r && { cov: r.coverage, why: r.reason }));
  assert.ok(Math.abs(r.unitMm - sp) / sp < 0.12, 'spacing recovered: ' + r.unitMm);
  assert.strictEqual(B.fitSkull(fr.slice(0, 6)), null);
  assert.strictEqual(B.snapThickness(1.8), 2); assert.strictEqual(B.snapThickness(4.4), 4);
});
t('autoCropBox finds the CT image on a 16:9 screen', () => {
  const ph = makePhantom({ nSlices: 1 }), W = 320, H = 180, scr = new Uint8Array(W * H);
  const s = 150, ox = 130, oy = 15; // 150-px square placed right of centre
  const small = B.downsample(ph.slices[0], ph.w, ph.h, s, s);
  for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) scr[(oy + y) * W + ox + x] = small[y * s + x];
  for (let x = 5; x < 40; x++) scr[8 * W + x] = 255; // UI text-ish line
  const c = B.autoCropBox(scr, W, H);
  assert(c.found, 'found'); const cx = ((c.x0 + c.x1) / 2) * W, cy = ((c.y0 + c.y1) / 2) * H;
  assert(Math.abs(cx - (ox + s / 2)) < 10 && Math.abs(cy - (oy + s / 2)) < 10, `centre (${cx.toFixed(0)},${cy.toFixed(0)})`);
});

/* ---- end-to-end on phantoms ---- */
function run(ph, extra) {
  const stack = { slices: ph.slices, w: ph.w, h: ph.h };
  const p = Object.assign({ pxMm: ph.opts.pxMm, spacingMm: ph.opts.spacingMm }, extra);
  const intra = B.computeIntra(stack, p), seg = B.segment(stack, intra, p), sel = B.autoSelect(seg);
  const masks = B.selectionMasks(seg, sel), m = B.measure(masks, ph.w, ph.h, p.pxMm, p.spacingMm);
  return { stack, intra, seg, sel, m, p };
}

t('phantom: known geometry → volume within 8 % of truth', () => {
  const ph = makePhantom();
  const r = run(ph);
  console.log(`      truth(analytic)=${ph.truthMl.toFixed(2)} mL  truth(sampled)=${ph.truthSliceMl.toFixed(2)} mL  BEHaVE=${r.m.volMl.toFixed(2)} mL  ABC/2=${r.m.abc.volMl.toFixed(2)} mL  thr=${r.seg.thr.toFixed(0)} ref=${r.seg.ref}`);
  within(r.m.volMl, ph.truthSliceMl, 0.08, 'planimetric');
  assert.strictEqual(r.seg.comps[0].z1 - r.seg.comps[0].z0 + 1, r.m.nSlices);
});
t('phantom: falx and calcification are not picked up as the haemorrhage', () => {
  const ph = makePhantom(), r = run(ph);
  const c = r.seg.comps[0]; assert(c.volMl > 10, 'main component should be the clot');
  // centroid of selected mask must be near the clot centre (x=+25 mm, y=+5 mm)
  let sx = 0, sy = 0, n = 0; r.m && B.selectionMasks(r.seg, r.sel).forEach((m) => { for (let i = 0; i < m.length; i++) if (m[i]) { sx += i % ph.w; sy += (i / ph.w) | 0; n++; } });
  const X = (sx / n - ph.w / 2 + 0.5) * ph.opts.pxMm, Y = (sy / n - ph.h / 2 + 0.5) * ph.opts.pxMm;
  assert(Math.abs(X - 25) < 2 && Math.abs(Y - 5) < 2, `centroid (${X.toFixed(1)}, ${Y.toFixed(1)}) mm`);
});
t('phantom: ABC measurements match the ellipsoid (A≈2a, B≈2b) and ABC/2 follows Kothari\'s C rule', () => {
  const ph = makePhantom(), r = run(ph), h = ph.opts.hem;
  within(r.m.abc.Amm, 2 * h.a, 0.08, 'A (longest diameter)'); within(r.m.abc.Bmm, 2 * h.b, 0.10, 'B (perpendicular)');
  within(r.m.abc.volMl, (r.m.abc.Amm * r.m.abc.Bmm * r.m.abc.Cmm) / 2000, 1e-9, 'ABC/2 arithmetic');
  // Kothari's 75 %/25 % slice rule with 5 mm slices under-counts C for a smooth ellipsoid (known coarseness) — planimetry is primary
  assert(r.m.abc.Cmm >= 15 && r.m.abc.Cmm <= 30, 'C = ' + r.m.abc.Cmm);
});
t('phantom: head-width calibration recovers pixel size within 4 %', () => {
  const ph = makePhantom(), stack = { slices: ph.slices, w: ph.w, h: ph.h };
  const intra = B.computeIntra(stack, { pxMm: 0.75 }), wpx = B.estimateHeadWidthPx(intra);
  within(130 / wpx, ph.opts.pxMm, 0.04, 'mm/px');
});
t('phantom: assumed-calibration run gives a volume within 12 %', () => {
  const ph = makePhantom(), stack = { slices: ph.slices, w: ph.w, h: ph.h };
  const intra0 = B.computeIntra(stack, { pxMm: 0.75 }), px = 130 / B.estimateHeadWidthPx(intra0);
  const r = run(ph, { pxMm: px });
  within(r.m.volMl, ph.truthSliceMl, 0.12, 'volume with assumed head width');
});
t('phantom: noisy (σ=14) and a small clot', () => {
  const ph = makePhantom({ noise: 14, hem: { cx: -30, cy: -20, cz: 10, a: 9, b: 8, c: 8, gray: 210 }, seed: 11 });
  const r = run(ph);
  console.log(`      truth(sampled)=${ph.truthSliceMl.toFixed(2)} mL  BEHaVE=${r.m.volMl.toFixed(2)} mL`);
  within(r.m.volMl, ph.truthSliceMl, 0.25, 'small noisy clot');
});
t('phantom: no haemorrhage → ~0 mL', () => {
  const ph = makePhantom({ hem: { cx: 0, cy: 0, cz: 500, a: 1, b: 1, c: 1, gray: 200 } });
  const r = run(ph); assert(r.m.volMl < 2, 'false-positive volume ' + r.m.volMl.toFixed(2)); // default is +10 HU (more sensitive): a stray noise blob of ~1 mL can appear on a bleed-free phantom
});
t('sensitivity bracket contains the estimate', () => {
  const ph = makePhantom(), r = run(ph), s = B.sensitivity(r.stack, r.seg, r.sel, 5);
  assert(s.lo >= r.m.volMl * 0.98 && s.hi <= r.m.volMl * 1.02, `lo ${s.lo.toFixed(2)} base ${r.m.volMl.toFixed(2)} hi ${s.hi.toFixed(2)}`);
});
t('two clots: compMode=all finds both', () => {
  const a = makePhantom({ hem: { cx: 25, cy: 5, cz: 0, a: 14, b: 12, c: 12, gray: 200 } });
  const b = makePhantom({ hem: { cx: -30, cy: -20, cz: 0, a: 10, b: 10, c: 10, gray: 200 } });
  const merged = a.slices.map((s, k) => { const o = new Uint8Array(s); const sb = b.slices[k]; for (let i = 0; i < o.length; i++) { const x = i % a.w, y = (i / a.w) | 0; if (x < a.w / 2 - 0 && sb[i] > 190 && sb[i] < 235) o[i] = sb[i]; } return o; });
  const ph = Object.assign({}, a, { slices: merged });
  const r = run(ph, { compMode: 'all', minVolMl: 0.5 });
  assert(r.sel.size >= 2, 'selected components: ' + r.sel.size);
});


// ---- regression: unevenly lit phone-filmed skull (one side dimmer) with a big bright clot inside the ring
t('uneven-lit skull + bright clot inside the ring; open arc rejected', function () {
  const w = 256, h = 256, g = new Uint8Array(w * h).fill(20);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const r = Math.hypot((x - 128) / 1.0, (y - 128) / 1.2);
    if (r < 112 && r > 96) g[y * w + x] = x < 128 ? 252 : 205;           // skull: bright left, dim right (still bone)
    else if (r <= 96) g[y * w + x] = 125;                                   // brain
    if (Math.hypot(x - 160, y - 120) < 26) g[y * w + x] = 252;             // clot as bright as bone, inside the cavity
  }
  const r = B.intracranialMask(g, w, h, { pxMm: 1.0, closePx: 3 });
  assert(r.ok, 'uneven-lit skull ring is accepted');
  assert(r.mask[120 * w + 160] === 1, 'a bright clot inside the ring stays inside the cavity (not mistaken for skull)');
  assert(r.mask[128 * w + 128] === 1 && r.mask[128 * w + 5] === 0, 'cavity centre in, outside out');
  const open = g.slice(); for (let y = 0; y < h; y++) for (let x = 128; x < w; x++) if (Math.hypot(x - 128, (y - 128) / 1.2) > 96) open[y * w + x] = 20;
  assert(!B.intracranialMask(open, w, h, { pxMm: 1.0, closePx: 3 }).ok, 'an open arc (skull base) is rejected, not guessed by a hull');
});

t('ICH score: Hemphill components and mortality bands', () => {
  let r = B.ichScore({ gcs: 15, age: 60, volMl: 10, ivh: false, infra: false }); assert.strictEqual(r.total, 0); assert.strictEqual(r.mortality, '0-10 %');
  r = B.ichScore({ gcs: 4, age: 80, volMl: 30, ivh: true, infra: true }); assert.strictEqual(r.total, 6);
  r = B.ichScore({ gcs: 12, age: 79, volMl: 29.9, ivh: false, infra: false }); assert.strictEqual(r.total, 1, 'GCS 5-12 = 1, age 79 = 0, 29.9 mL = 0');
  r = B.ichScore({ gcs: 13, age: 80, volMl: 30, ivh: true, infra: false }); assert.strictEqual(r.total, 3); assert.strictEqual(r.parts.gcs, 0);
  assert.strictEqual(B.ichScore({ gcs: 3, age: 50, volMl: 5, ivh: false, infra: false }).parts.gcs, 2);
});
t('midline: line fitted through cavity centres and signed distance', () => {
  const w = 200, h = 200, m = new Uint8Array(w * h);
  for (let y = 20; y < 180; y++) for (let x = 0; x < w; x++) { const cx = 100 + 0.05 * (y - 100), rx = 60 * Math.sqrt(Math.max(0, 1 - ((y - 100) / 80) ** 2)); if (Math.abs(x - cx) <= rx) m[y * w + x] = 1; }
  const ml = B.midline(m, w, h); assert(ml, 'midline found');
  assert(Math.abs(B.distFromMidline(ml, 100 + 0.05 * 20, 120)) < 0.6, 'point on the axis has ~0 distance');
  assert(Math.abs(B.distFromMidline(ml, 100 + 0.05 * 20 + 8, 120) - 8) < 0.7, 'right of the axis is +8 px');
  assert(B.distFromMidline(ml, 90, 100) < 0, 'left is negative');
});

t('series header "(81 of 81 images)" gives the series length; combine needs two agreeing reads', () => {
  assert.strictEqual(B.parseOverlayText('x (81 of 81 images) y').seriesCount, 81);
  assert.strictEqual(B.parseOverlayText('(3 of 5 images)').seriesCount, undefined, 'tiny counts are ignored');
  assert.strictEqual(B.parseOverlayText("I'81 Images)").seriesCount, 81, 'garbled OCR of the header still works');
  const it = (n) => ({ index: 0, info: B.parseOverlayText(n) });
  assert.strictEqual(B.combineOverlay([it('(81 of 81 images)'), it('(81 of 81 images)'), it('nothing')]).seriesCount, 81);
  assert.strictEqual(B.combineOverlay([it('(81 of 81 images)'), it('nothing')]).seriesCount, null);
});
t('anchorSpacing: images x thickness / kept frames, accepted only when the skull model agrees', () => {
  const a = B.anchorSpacing(81, 2, 59, 2.9); assert(Math.abs(a.anchor - 2.746) < 0.01 && a.agree && a.spacing > 2.74 && a.spacing < 2.9);
  const b = B.anchorSpacing(81, 2, 30, 2.9); assert(!b.agree && b.spacing === 2.9, 'disagreement keeps the model value');
  assert.strictEqual(B.anchorSpacing(5, 2, 59, 2.9), null);
});
t('capacityMl: ellipsoid volume in mL', () => { assert(Math.abs(B.capacityMl(132, 166, 127) - 1457) < 3); });
t('scrollSensitivity: uneven gaps change the volume, even scrolling does not', () => {
  const n = 20, areas = Array.from({ length: n }, (_, i) => 1000 * Math.exp(-(((i - 10) / 4) ** 2))), even = new Array(n - 1).fill(1), r0 = B.scrollSensitivity(areas, even, 2 * (n - 1));
  assert(r0.spread < 1e-9);
  const un = even.map((_, i) => (i > 7 && i < 12 ? 3 : 1)), r1 = B.scrollSensitivity(areas, un, 2 * (n - 1)); assert(r1.spread > 0.2 && r1.weighted > r1.equal);
});
t('screenTilt: finds roll and keystone of two straight screen edges', () => {
  const w = 240, h = 300, g = new Float32Array(w * h).fill(200), top = (x) => 60 + 0.05 * (x - w / 2), bot = (x) => 240 + 0.09 * (x - w / 2);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (y > top(x) && y < bot(x)) g[y * w + x] = 20;
  const r = B.screenTilt([g, g, g], w, h); assert(r, 'edges found');
  const ta = Math.atan(0.05) * 180 / Math.PI, tb = Math.atan(0.09) * 180 / Math.PI;
  assert(Math.abs(r.rollDeg - (ta + tb) / 2) < 0.6 && Math.abs(r.keystoneDeg - (tb - ta)) < 0.6, JSON.stringify(r));
  assert(r.scaleRatio > 1.02 && r.scaleRatio < 1.12, 'right side taller: ' + r.scaleRatio);
  const flat = new Float32Array(w * h).fill(120); assert.strictEqual(B.screenTilt([flat, flat, flat], w, h), null);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
