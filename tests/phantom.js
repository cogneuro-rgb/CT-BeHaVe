'use strict';
// Synthetic brain-window CT phantom with an ellipsoidal "haemorrhage" of exactly known volume.
// Grey levels follow a W80/L40 display: CSF ~40, white matter ~95, grey matter ~125, blood ~200, bone 255.

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
function gauss(r) { return Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r()); }

/**
 * opts: n (grid px), pxMm, nSlices, spacingMm, noise, hem:{cx,cy,cz,a,b,c,gray}, headWidthMm (intracranial), seed
 * Returns { slices:[Uint8Array], w, h, truthMl, truthSliceMl, opts }
 */
function makePhantom(opts) {
  const o = Object.assign({
    n: 256, pxMm: 0.7, nSlices: 24, spacingMm: 5, noise: 6, headWidthMm: 130, headLengthMm: 170, seed: 7,
    hem: { cx: 25, cy: 5, cz: 0, a: 18, b: 14, c: 15, gray: 200 }, calcification: true, falx: true,
  }, opts || {});
  const r = rng(o.seed), n = o.n, slices = [];
  const zc = 90, z0 = -((o.nSlices - 1) * o.spacingMm) / 2 + (o.zShift == null ? 1.3 : o.zShift); // 1.3 mm shift: real series are not mirror-symmetric about the clot
  let truthVoxMm3 = 0;
  for (let k = 0; k < o.nSlices; k++) {
    const z = z0 + k * o.spacingMm, f = Math.sqrt(Math.max(0.05, 1 - (z / zc) * (z / zc)));
    const ia = (o.headWidthMm / 2) * f, ib = (o.headLengthMm / 2) * f; // intracranial semi-axes
    const sk = 7, sc = 6; // skull and scalp thickness (mm)
    const g = new Uint8Array(n * n);
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const X = (x - n / 2 + 0.5) * o.pxMm, Y = (y - n / 2 + 0.5) * o.pxMm;
      const rin = Math.hypot(X / ia, Y / ib);
      const rsk = Math.hypot(X / (ia + sk), Y / (ib + sk)), rsc = Math.hypot(X / (ia + sk + sc), Y / (ib + sk + sc));
      let v;
      if (rin <= 1) {
        // brain: white matter core, 5 mm grey-matter rim, two ventricles
        const rwm = Math.hypot(X / (ia - 5), Y / (ib - 5));
        v = rwm <= 1 ? 95 : 125;
        const vx = Math.abs(X) - 6, vy = Y + 5;
        if ((vx / 4) ** 2 + (vy / 16) ** 2 <= 1) v = 40;
        if (o.falx && Math.abs(X) < 0.7 && Math.abs(Y) < ib - 6) v = 185;
        if (o.calcification && Math.hypot(X - 8, Y + 14) <= 2.2) v = 255;
        // haemorrhage + oedema
        const h = o.hem, dx = (X - h.cx) / h.a, dy = (Y - h.cy) / h.b, dz = (z - h.cz) / h.c;
        const rr = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (rr <= 1) v = h.gray;
        else {
          const ex = (X - h.cx) / (h.a + 6), ey = (Y - h.cy) / (h.b + 6), ez = (z - h.cz) / (h.c + 6);
          if (ex * ex + ey * ey + ez * ez <= 1) v = Math.min(v, 85);
        }
      } else if (rsk <= 1) v = 255;
      else if (rsc <= 1) v = 125;
      else v = 0;
      v += gauss(r) * o.noise;
      g[y * n + x] = Math.max(0, Math.min(255, Math.round(v)));
    }
    slices.push(g);
  }
  // exact truth of the discretised stack: sum over slices of the ellipse area × spacing; also analytic volume
  const h = o.hem, truthMl = ((4 / 3) * Math.PI * h.a * h.b * h.c) / 1000;
  let sumArea = 0;
  for (let k = 0; k < o.nSlices; k++) {
    const z = z0 + k * o.spacingMm, t = 1 - ((z - h.cz) / h.c) ** 2;
    if (t > 0) sumArea += Math.PI * h.a * h.b * t;
  }
  return { slices, w: n, h: n, truthMl, truthSliceMl: (sumArea * o.spacingMm) / 1000, opts: o };
}

module.exports = { makePhantom, rng, gauss };

// CLI: write PGM frames for the video test  → node phantom.js outdir
if (require.main === module) {
  const fs = require('fs'), dir = process.argv[2] || '.';
  fs.mkdirSync(dir, { recursive: true });
  const ph = makePhantom({ nSlices: 30 });
  ph.slices.forEach((s, i) => fs.writeFileSync(`${dir}/s${String(i).padStart(3, '0')}.pgm`, Buffer.concat([Buffer.from(`P5\n${ph.w} ${ph.h}\n255\n`), Buffer.from(s)])));
  console.log(JSON.stringify({ truthMl: ph.truthMl, truthSliceMl: ph.truthSliceMl, n: ph.slices.length }));
}
