/*!
 * BEHaVE core — Brain Easy Haemorrhage Volume Estimator
 * Pure JavaScript, no dependencies. Works in the browser (window.BEHaVE) and Node (require).
 *
 * RESEARCH PROTOTYPE. Not a medical device. Not clinically validated.
 *
 * Image model: every slice is an 8-bit greyscale array (w*h) as displayed on a CT viewer in a
 * "brain window" (assumed W80/L40 unless told otherwise). Real Hounsfield units are NOT available
 * from a video of a screen, so everything below works on displayed grey levels.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BEHaVE = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const B = { version: '0.8.0' };

  /* ------------------------------------------------------------------ basics */

  B.rgbaToGray = function (rgba, n) {
    const g = new Uint8Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      g[i] = (rgba[j] * 299 + rgba[j + 1] * 587 + rgba[j + 2] * 114) / 1000;
    }
    return g;
  };

  function gaussKernel(sigma) {
    const r = Math.max(1, Math.ceil(sigma * 3));
    const k = new Float32Array(2 * r + 1);
    let s = 0;
    for (let i = -r; i <= r; i++) { const v = Math.exp(-(i * i) / (2 * sigma * sigma)); k[i + r] = v; s += v; }
    for (let i = 0; i < k.length; i++) k[i] /= s;
    return { k, r };
  }

  /** Separable Gaussian blur → Float32Array. sigma in pixels. */
  B.blur = function (src, w, h, sigma) {
    const n = w * h;
    if (!(sigma > 0.05)) { const o = new Float32Array(n); for (let i = 0; i < n; i++) o[i] = src[i]; return o; }
    const { k, r } = gaussKernel(sigma);
    const tmp = new Float32Array(n), out = new Float32Array(n);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        let s = 0;
        for (let i = -r; i <= r; i++) {
          let xx = x + i; if (xx < 0) xx = 0; else if (xx >= w) xx = w - 1;
          s += src[row + xx] * k[i + r];
        }
        tmp[row + x] = s;
      }
    }
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) {
        let s = 0;
        for (let i = -r; i <= r; i++) {
          let yy = y + i; if (yy < 0) yy = 0; else if (yy >= h) yy = h - 1;
          s += tmp[yy * w + x] * k[i + r];
        }
        out[y * w + x] = s;
      }
    }
    return out;
  };

  /* ------------------------------------------------------------ morphology */

  const INF = 1e20;
  function edt1d(f, n, d, v, z) {
    let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
    for (let q = 1; q < n; q++) {
      let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) { k--; s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
      k++; v[k] = q; z[k] = s; z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < n; q++) {
      while (z[k + 1] < q) k++;
      const dq = q - v[k]; d[q] = dq * dq + f[v[k]];
    }
  }

  /** Squared Euclidean distance from every pixel to the nearest pixel whose mask value equals `feature`. */
  B.edtSq = function (mask, w, h, feature) {
    const out = new Float64Array(w * h);
    for (let i = 0; i < out.length; i++) out[i] = mask[i] === feature ? 0 : INF;
    const m = Math.max(w, h);
    const f = new Float64Array(m), d = new Float64Array(m), v = new Int32Array(m), z = new Float64Array(m + 1);
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) f[y] = out[y * w + x];
      edt1d(f, h, d, v, z);
      for (let y = 0; y < h; y++) out[y * w + x] = d[y];
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) f[x] = out[y * w + x];
      edt1d(f, w, d, v, z);
      for (let x = 0; x < w; x++) out[y * w + x] = d[x];
    }
    return out;
  };

  B.erode = function (mask, w, h, r) {
    const o = new Uint8Array(w * h);
    if (r <= 0) { o.set(mask); return o; }
    let any = false; for (let i = 0; i < mask.length; i++) if (mask[i]) { any = true; break; }
    if (!any) return o;
    // pixels outside the image count as foreground so the image border does not erode the mask
    const W = w + 2, H = h + 2, pad = new Uint8Array(W * H).fill(1);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) pad[(y + 1) * W + x + 1] = mask[y * w + x] ? 1 : 0;
    const d = B.edtSq(pad, W, H, 0), r2 = r * r;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) o[y * w + x] = mask[y * w + x] && d[(y + 1) * W + x + 1] > r2 ? 1 : 0;
    return o;
  };

  B.dilate = function (mask, w, h, r) {
    const o = new Uint8Array(w * h);
    if (r <= 0) { o.set(mask); return o; }
    let any = false; for (let i = 0; i < mask.length; i++) if (mask[i]) { any = true; break; }
    if (!any) return o;
    const d = B.edtSq(mask, w, h, 1), r2 = r * r;
    for (let i = 0; i < o.length; i++) o[i] = d[i] <= r2 ? 1 : 0;
    return o;
  };

  B.open = (m, w, h, r) => B.dilate(B.erode(m, w, h, r), w, h, r);
  B.close = (m, w, h, r) => B.erode(B.dilate(m, w, h, r), w, h, r);

  /** Fill holes (4-connected background flood from the border). */
  B.fillHoles = function (mask, w, h) {
    const bg = new Uint8Array(w * h), q = new Int32Array(w * h);
    let qh = 0, qt = 0;
    const push = (i) => { if (!mask[i] && !bg[i]) { bg[i] = 1; q[qt++] = i; } };
    for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
    while (qh < qt) {
      const i = q[qh++], x = i % w, y = (i / w) | 0;
      if (x > 0) push(i - 1); if (x < w - 1) push(i + 1);
      if (y > 0) push(i - w); if (y < h - 1) push(i + w);
    }
    const o = new Uint8Array(w * h);
    for (let i = 0; i < o.length; i++) o[i] = bg[i] ? 0 : 1;
    return o;
  };

  /**
   * Connected components on a w*h*d volume, 6-connectivity (4 in 2D when d=1).
   * Returns { labels:Int32Array (0=background), sizes:[0,n1,n2…], count }.
   */
  B.labelVolume = function (mask, w, h, d) {
    const n = w * h * d, labels = new Int32Array(n), q = new Int32Array(n), wh = w * h;
    const sizes = [0]; let count = 0;
    for (let s = 0; s < n; s++) {
      if (!mask[s] || labels[s]) continue;
      count++; let qh = 0, qt = 0, size = 0;
      labels[s] = count; q[qt++] = s;
      while (qh < qt) {
        const i = q[qh++]; size++;
        const z = (i / wh) | 0, r = i - z * wh, y = (r / w) | 0, x = r - y * w;
        let j;
        if (x > 0 && mask[j = i - 1] && !labels[j]) { labels[j] = count; q[qt++] = j; }
        if (x < w - 1 && mask[j = i + 1] && !labels[j]) { labels[j] = count; q[qt++] = j; }
        if (y > 0 && mask[j = i - w] && !labels[j]) { labels[j] = count; q[qt++] = j; }
        if (y < h - 1 && mask[j = i + w] && !labels[j]) { labels[j] = count; q[qt++] = j; }
        if (z > 0 && mask[j = i - wh] && !labels[j]) { labels[j] = count; q[qt++] = j; }
        if (z < d - 1 && mask[j = i + wh] && !labels[j]) { labels[j] = count; q[qt++] = j; }
      }
      sizes.push(size);
    }
    return { labels, sizes, count };
  };

  /* ------------------------------------------------------------- geometry */

  B.convexHull = function (points) {
    const pts = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const u = []; for (const p of pts) if (!u.length || u[u.length - 1][0] !== p[0] || u[u.length - 1][1] !== p[1]) u.push(p);
    if (u.length < 3) return u;
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lo = []; for (const p of u) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
    const up = []; for (let i = u.length - 1; i >= 0; i--) { const p = u[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
    lo.pop(); up.pop(); return lo.concat(up);
  };

  /** Pixel-corner points of the boundary of a mask (for exact Feret / hull measurements). */
  B.boundaryCorners = function (mask, w, h) {
    const pts = [];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || !mask[y * w + x - 1] || !mask[y * w + x + 1] || !mask[(y - 1) * w + x] || !mask[(y + 1) * w + x]) {
        pts.push([x, y], [x + 1, y], [x, y + 1], [x + 1, y + 1]);
      }
    }
    return pts;
  };

  /** Smallest caliper width of a convex polygon (px). */
  B.minCaliperWidth = function (hull) {
    const n = hull.length; if (n < 3) return 0;
    let best = Infinity;
    for (let i = 0; i < n; i++) {
      const a = hull[i], b = hull[(i + 1) % n], dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
      let mx = 0;
      for (let j = 0; j < n; j++) mx = Math.max(mx, Math.abs((hull[j][0] - a[0]) * dy - (hull[j][1] - a[1]) * dx) / L);
      if (mx < best) best = mx;
    }
    return best;
  };

  function fillPolygon(poly, w, h) {
    const out = new Uint8Array(w * h), n = poly.length; if (n < 3) return out;
    for (let y = 0; y < h; y++) {
      const yc = y + 0.5, xs = [];
      for (let i = 0; i < n; i++) {
        const a = poly[i], b = poly[(i + 1) % n];
        if ((a[1] <= yc && b[1] > yc) || (b[1] <= yc && a[1] > yc)) xs.push(a[0] + (yc - a[1]) / (b[1] - a[1]) * (b[0] - a[0]));
      }
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const x0 = Math.max(0, Math.ceil(xs[k] - 0.5)), x1 = Math.min(w - 1, Math.floor(xs[k + 1] - 0.5));
        for (let x = x0; x <= x1; x++) out[y * w + x] = 1;
      }
    }
    return out;
  }

  /* ---------------------------------------------------- skull / intracranial */

  /**
   * Intracranial mask of one slice. The skull is the largest near-saturated (bone) component(s) of a brain-window
   * image. The intracranial cavity is the region the skull encloses (morphological closing + hole filling, with a
   * convex-hull fallback when the ring is broken), minus the skull itself.
   * opts: { boneThr=240, closePx=4 }
   */
  B.intracranialMask = function (gray, w, h, opts) {
    opts = opts || {};
    const boneMax = opts.boneThr || 240, closePx = opts.closePx || 4, pxMm = opts.pxMm || 0.8;
    const g = B.blur(gray, w, h, 0.8);
    // Adaptive bone threshold: phone-filmed monitors are unevenly lit, so one side of the skull can be much dimmer than 240.
    const hist = new Uint32Array(256); for (let i = 0; i < g.length; i++) hist[Math.max(0, Math.min(255, Math.round(g[i])))]++;
    let acc = 0, p995 = 255; for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= 0.005 * g.length) { p995 = v; break; } }
    const boneThr = Math.max(150, Math.min(boneMax, Math.round(0.8 * p995)));
    const bone = new Uint8Array(w * h);
    for (let i = 0; i < bone.length; i++) bone[i] = g[i] >= boneThr ? 1 : 0;
    const res = { mask: new Uint8Array(w * h), skull: null, ok: false, areaPx: 0, widthPx: 0, boneThr };
    const L = B.labelVolume(bone, w, h, 1);
    if (!L.count) return res;
    let maxSize = 0; for (let i = 1; i <= L.count; i++) maxSize = Math.max(maxSize, L.sizes[i]);
    if (maxSize < 0.01 * w * h) return res; // no skull ring in this frame
    // Skull = the largest bright component, plus other large pieces of the ring. A big bright blob *inside* the ring
    // (a clot, as bright as bone on a brain window) must not be taken for skull, or it would be cut out of the cavity.
    let big = 1; for (let i = 2; i <= L.count; i++) if (L.sizes[i] > L.sizes[big]) big = i;
    const bigMask = new Uint8Array(w * h); for (let i = 0; i < bigMask.length; i++) bigMask[i] = L.labels[i] === big ? 1 : 0;
    const bigHull = fillPolygon(B.convexHull(B.boundaryCorners(bigMask, w, h)), w, h);
    const sx = new Float64Array(L.count + 1), sy = new Float64Array(L.count + 1);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const l = L.labels[y * w + x]; if (l) { sx[l] += x; sy[l] += y; } }
    const keep = new Uint8Array(L.count + 1);
    for (let i = 1; i <= L.count; i++) {
      if (L.sizes[i] < 0.25 * maxSize || L.sizes[i] < 40) continue;
      if (i !== big) { const cx0 = Math.round(sx[i] / L.sizes[i]), cy0 = Math.round(sy[i] / L.sizes[i]); if (bigHull[cy0 * w + cx0] && !bigMask[cy0 * w + cx0]) { const cl = B.fillHoles(B.close(bigMask, w, h, closePx), w, h); if (cl[cy0 * w + cx0]) continue; } }
      keep[i] = 1;
    }
    const skull = new Uint8Array(w * h);
    for (let i = 0; i < skull.length; i++) skull[i] = keep[L.labels[i]] ? 1 : 0;

    // A usable skull is a (nearly) closed ring: its bone must surround the centroid of the hull in almost every direction.
    // If the picture was cropped inside the skull, the crop frame closes the ring (bone touching the border counts as continuing).
    const ring = (sk) => {
      const filled = B.fillHoles(B.close(sk, w, h, closePx), w, h), hullMask = fillPolygon(B.convexHull(B.boundaryCorners(sk, w, h)), w, h);
      let fa = 0, ha = 0, cx = 0, cy = 0; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x; fa += filled[i]; if (hullMask[i]) { ha++; cx += x; cy += y; } }
      if (!ha) return null; cx /= ha; cy /= ha;
      const bins = new Uint8Array(36); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (sk[y * w + x]) bins[Math.floor(((Math.atan2(y - cy, x - cx) + Math.PI) / (2 * Math.PI)) * 36) % 36] = 1;
      return { sk, region: fa >= 0.6 * ha ? filled : hullMask, coverage: bins.reduce((a, b) => a + b, 0) / 36 };
    };
    let rg = ring(skull); if (!rg) return res;
    if (rg.coverage < 0.9) {
      let touch = 0; for (let x = 0; x < w; x++) touch += skull[x] + skull[(h - 1) * w + x]; for (let y = 0; y < h; y++) touch += skull[y * w] + skull[y * w + w - 1];
      if (touch >= 8) { const sk2 = skull.slice(); for (let x = 0; x < w; x++) { sk2[x] = 1; sk2[(h - 1) * w + x] = 1; } for (let y = 0; y < h; y++) { sk2[y * w] = 1; sk2[y * w + w - 1] = 1; } const r2 = ring(sk2); if (r2) { r2.framed = true; rg = r2; } }
    }
    res.coverage = rg.coverage;
    if (rg.coverage < 0.9) return res; // open arc only (skull base, partial ring): cannot define the cavity
    const region = rg.region, skullUse = rg.sk;
    const skullD = B.dilate(skullUse, w, h, 1);
    const inner = new Uint8Array(w * h);
    for (let i = 0; i < inner.length; i++) inner[i] = region[i] && !skullD[i] ? 1 : 0;
    // keep the largest interior component
    const L2 = B.labelVolume(inner, w, h, 1);
    if (!L2.count) return res;
    let best = 1; for (let i = 2; i <= L2.count; i++) if (L2.sizes[i] > L2.sizes[best]) best = i;
    let area = 0; for (let i = 0; i < inner.length; i++) { const v = L2.labels[i] === best ? 1 : 0; res.mask[i] = v; area += v; }
    res.areaPx = area; res.skull = skull; res.ok = area > 0.02 * w * h;
    if (res.ok) { // plausibility: a cranial cavity is compact (not a face/skull-base fan) and mostly brain-grey, not air
      let dark = 0, mean = 0; for (let i = 0; i < inner.length; i++) if (res.mask[i]) { mean += gray[i]; if (gray[i] < 40) dark++; }
      const hullA = (() => { const hm = fillPolygon(B.convexHull(B.boundaryCorners(res.mask, w, h)), w, h); let a = 0; for (let i = 0; i < hm.length; i++) a += hm[i]; return a; })();
      res.solidity = area / Math.max(1, hullA); res.darkFrac = dark / area; res.meanGrey = mean / area;
      if (res.solidity < 0.88 || res.darkFrac > 0.15 || res.meanGrey < 60) res.ok = false;
    }
    if (res.ok) res.widthPx = B.minCaliperWidth(B.convexHull(B.boundaryCorners(res.mask, w, h)));
    return res;
  };

  /* ----------------------------------------------------------- midline shift */

  /** Anatomical midline from the skull: the mid-points of the cavity rows (central 60 % of its AP extent), line-fitted with outlier trimming. Returns x = a + b*y. */
  B.midline = function (mask, w, h) {
    let y0 = h, y1 = -1; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) { if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (y1 - y0 < 20) return null;
    const H = y1 - y0, pts = [];
    for (let y = Math.round(y0 + 0.2 * H); y <= Math.round(y1 - 0.2 * H); y++) {
      let l = -1, r = -1; for (let x = 0; x < w; x++) if (mask[y * w + x]) { if (l < 0) l = x; r = x; }
      if (l >= 0) pts.push([y, (l + r) / 2]);
    }
    if (pts.length < 10) return null;
    let use = pts, a = 0, b = 0;
    for (let it = 0; it < 3; it++) {
      const n = use.length; let sy = 0, sx = 0, syy = 0, sxy = 0; use.forEach(([y, x]) => { sy += y; sx += x; syy += y * y; sxy += y * x; });
      const den = n * syy - sy * sy; b = den ? (n * sxy - sy * sx) / den : 0; a = (sx - b * sy) / n;
      const res = pts.map(([y, x]) => Math.abs(x - (a + b * y))).sort((p, q) => p - q), lim = Math.max(1.5, 2.5 * res[Math.floor(res.length / 2)]);
      use = pts.filter(([y, x]) => Math.abs(x - (a + b * y)) <= lim); if (use.length < 8) break;
    }
    return { a, b, y0, y1 };
  };
  /** Signed horizontal distance (px, + = image right) of a point from the midline, measured perpendicular to the line. */
  /** Interhemispheric line found directly: best thin ridge (falx / fissure) along a straight line, searched over offset and tilt inside the cavity. conf = best ridge strength / 90th percentile of all candidates. */
  B.falx = function (gray, mask, w, h, pxMm, opt) {
    opt = opt || {};
    let y0 = h, y1 = -1, xl = w, xr = -1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) { if (y < y0) y0 = y; if (y > y1) y1 = y; if (x < xl) xl = x; if (x > xr) xr = x; }
    if (y1 - y0 < 20) return null;
    const H = y1 - y0, W = xr - xl, cx = (xl + xr) / 2, ym = h / 2; // lines are parameterised at the image's mid-row so slices are comparable
    const G = B.blur(gray, w, h, 1.2), d = Math.max(2, Math.round(3 / pxMm));
    const at = (x, y) => { const xi = Math.floor(x), f = x - xi, yi = Math.round(y); if (xi < 0 || xi + 1 >= w || yi < 0 || yi >= h) return NaN; return G[yi * w + xi] * (1 - f) + G[yi * w + xi + 1] * f; };
    const ys = []; for (let y = Math.round(y0 + 0.12 * H); y <= Math.round(y1 - 0.12 * H); y += 2) ys.push(y);
    const xc = opt.xc != null ? opt.xc : cx + (opt.bc || 0) * 0, R = opt.xTolMm ? opt.xTolMm / pxMm : 0.15 * W;
    const bLo = opt.bc != null ? opt.bc - opt.bTol : -0.2, bHi = opt.bc != null ? opt.bc + opt.bTol : 0.2, step = opt.bc != null ? 0.01 : 0.02, res = [];
    for (let b = bLo; b <= bHi + 1e-9; b += step) for (let a0 = xc - R; a0 <= xc + R; a0 += 1) {
      const a = a0 - b * ym; let s = 0, n = 0;
      for (const y of ys) { const x = a + b * y; if (!mask[y * w + Math.round(x)]) continue; const c = at(x, y), l = at(x - d, y), r = at(x + d, y); if (isNaN(c + l + r)) continue; s += c - 0.5 * (l + r); n++; }
      if (n > 0.6 * ys.length) res.push({ a, b, s: s / n });
    }
    if (!res.length) return null;
    let best = res[0]; for (const r of res) if (Math.abs(r.s) > Math.abs(best.s)) best = r;
    const sc = res.map((r) => Math.abs(r.s)).sort((p, q) => p - q), p90 = sc[Math.floor(0.9 * sc.length)];
    return { a: best.a, b: best.b, s: best.s, conf: Math.abs(best.s) / (p90 + 1e-6), y0, y1 };
  };
  /**
   * One midline per slice of a stack. A CT stack is a rigid head: the interhemispheric line has (nearly) the same position and tilt on every
   * slice, but is only clearly visible on some (vault levels). So: find it on every slice, take the consensus of the confident ones,
   * then re-search each slice only within a small tolerance of that consensus (tilt ±0.04, ±8 mm). Slices with no ridge of their own
   * get the consensus line. Returns [{a,b,y0,y1,conf,method:'falx'|'consensus'}|null].
   */
  B.falxStack = function (slices, masks, w, h, pxMm) {
    const first = slices.map((g, z) => (masks[z] ? B.falx(g, masks[z], w, h, pxMm) : null)), ym = h / 2;
    const good = first.filter((r) => r && r.conf >= 3), med = (a) => { a = a.slice().sort((p, q) => p - q); return a[a.length >> 1]; };
    if (good.length < 2) return first.map((r) => (r && r.conf >= 2.5 ? Object.assign(r, { method: 'falx' }) : null));
    const bc = med(good.map((r) => r.b)), xc = med(good.map((r) => r.a + r.b * ym)), strength = med(good.map((r) => Math.abs(r.s)));
    return slices.map((g, z) => {
      if (!masks[z]) return null;
      let y0 = h, y1 = -1; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (masks[z][y * w + x]) { if (y < y0) y0 = y; if (y > y1) y1 = y; }
      const r = B.falx(g, masks[z], w, h, pxMm, { bc, bTol: 0.04, xc, xTolMm: 8 });
      if (r && Math.abs(r.s) >= 0.5 * strength && r.conf >= 2) return Object.assign(r, { method: 'falx' });
      return { a: xc - bc * ym, b: bc, y0, y1, conf: 0, method: 'consensus' };
    });
  };

  B.distFromMidline = function (ml, x, y) { return (x - (ml.a + ml.b * y)) / Math.sqrt(1 + ml.b * ml.b); };

  /**
   * Automatic (approximate) midline shift for one slice, from the frontal horns: the septum pellucidum lies between the medial
   * walls of the two lateral ventricles. Left/right ventricle = the largest dark (CSF) blobs on each side of the skull midline
   * in the anterior-middle part of the cavity; septum = mid-point of their facing edges. If only one ventricle is visible (the
   * other is effaced), the septum is taken at the visible ventricle's medial wall and the result is flagged `oneSided`.
   * Returns shift in mm (+ = towards image right) or null.
   */
  B.autoShiftSlice = function (stack, seg, z) {
    const { w, h } = stack, intra = seg.intra[z]; if (!intra.ok || seg.ref == null) return null;
    const ml = B.midline(intra.mask, w, h); if (!ml) return null;
    const pxMm = seg.p.pxMm, bl = B.blur(stack.slices[z], w, h, Math.max(0.8, 1.0 / pxMm)), thr = seg.ref - 38, band = 30 / pxMm, H = ml.y1 - ml.y0;
    const inner = B.erode(intra.mask, w, h, Math.max(2, Math.round(10 / pxMm))), csf = new Uint8Array(w * h);
    for (let y = Math.round(ml.y0 + 0.22 * H); y <= Math.round(ml.y0 + 0.62 * H); y++) for (let x = 0; x < w; x++) { const i = y * w + x; if (inner[i] && bl[i] < thr && Math.abs(B.distFromMidline(ml, x, y)) <= band) csf[i] = 1; }
    const L = B.labelVolume(csf, w, h, 1), minPx = 30 / (pxMm * pxMm), comp = {};
    for (let i = 0; i < csf.length; i++) { const l = L.labels[i]; if (!l || L.sizes[l] < minPx) continue; const x = i % w, y = (i / w) | 0, d = B.distFromMidline(ml, x, y), c = comp[l] || (comp[l] = { n: 0, sd: 0, lo: 1e9, hi: -1e9 }); c.n++; c.sd += d; if (d < c.lo) c.lo = d; if (d > c.hi) c.hi = d; }
    let left = null, right = null;
    for (const c of Object.values(comp)) { c.mean = c.sd / c.n; if (c.mean < 0 && (!left || c.n > left.n)) left = c; if (c.mean > 0 && (!right || c.n > right.n)) right = c; }
    const mm = (px) => px * pxMm;
    if (left && right) { const medL = left.hi, medR = right.lo; if (medR - medL > 14 / pxMm) return null; return { shiftMm: mm((medL + medR) / 2), oneSided: false, ml }; }
    const only = left || right; if (!only || only.n * pxMm * pxMm < 60) return null;
    return { shiftMm: mm(left ? left.hi : right.lo), oneSided: true, ml };
  };

  /** Median automatic shift over the slices that carry the haematoma (areas > 0). Returns {shiftMm, n, zBest} or null. */
  B.autoShift = function (stack, seg, areasPx) {
    const vals = [];
    for (let z = 0; z < stack.slices.length; z++) { if (!(areasPx[z] > 0)) continue; const r = B.autoShiftSlice(stack, seg, z); if (r) vals.push({ z, v: r.shiftMm, one: r.oneSided }); }
    if (!vals.length) return null;
    const srt = vals.map((x) => x.v).sort((a, b) => a - b), med = srt[Math.floor(srt.length / 2)], best = vals.reduce((a, b) => (Math.abs(b.v) > Math.abs(a.v) ? b : a));
    const q1 = srt[Math.floor(srt.length * 0.25)], q3 = srt[Math.floor(srt.length * 0.75)], oneSided = vals.filter((x) => x.one).length > vals.length / 2;
    // only trust it when several slices agree and both ventricles were usually seen
    return { shiftMm: med, maxMm: best.v, zMax: best.z, n: vals.length, iqr: q3 - q1, oneSided, reliable: vals.length >= 4 && q3 - q1 <= 3 && !oneSided };
  };

  /**
   * Suspected intraventricular extension: bright candidate regions (not part of the selected clot) lying in the periventricular
   * zone around the skull midline and spanning >= 2 slices. A SUGGESTION only: choroid-plexus calcification looks the same.
   */
  B.ivhCandidates = function (seg, sel) {
    const { w, h, d } = seg, wh = w * h, pxMm = seg.p.pxMm, voxMl = (pxMm * pxMm * seg.p.spacingMm) / 1000;
    const mls = seg.intra.map((i) => (i.ok ? B.midline(i.mask, w, h) : null)), st = {};
    for (let i = 0; i < seg.labels.length; i++) {
      const l = seg.labels[i]; if (!l || sel.has(l)) continue; const z = (i / wh) | 0, ml = mls[z]; if (!ml) continue;
      const x = i % w, y = ((i % wh) / w) | 0, H = ml.y1 - ml.y0, c = st[l] || (st[l] = { n: 0, zone: 0, z0: 1e9, z1: -1 });
      c.n++; if (Math.abs(B.distFromMidline(ml, x, y)) <= 35 / pxMm && y >= ml.y0 + 0.2 * H && y <= ml.y0 + 0.8 * H) c.zone++; if (z < c.z0) c.z0 = z; if (z > c.z1) c.z1 = z;
    }
    const ids = new Set(); let vox = 0;
    for (const [l, c] of Object.entries(st)) if (c.n * voxMl >= 0.15 && c.zone / c.n >= 0.7 && c.z1 - c.z0 >= 1) { ids.add(+l); vox += c.n; }
    return { ids, volMl: vox * voxMl };
  };

  /** ICH score (Hemphill et al., Stroke 2001). gcs 3-15, age in years, volMl, ivh / infra booleans. */
  B.ichScore = function (o) {
    const gcsPts = o.gcs <= 4 ? 2 : o.gcs <= 12 ? 1 : 0, volPts = o.volMl >= 30 ? 1 : 0, ivhPts = o.ivh ? 1 : 0, infPts = o.infra ? 1 : 0, agePts = o.age >= 80 ? 1 : 0;
    const total = gcsPts + volPts + ivhPts + infPts + agePts;
    const MORT = ['0-10 %', '7-13 %', '30-44 %', '56-78 %', '70-100 %', '~100 %', '~100 %'];
    return { total, parts: { gcs: gcsPts, volume: volPts, ivh: ivhPts, infratentorial: infPts, age: agePts }, mortality: MORT[total] };
  };



  /** Intracranial masks for the whole stack. stack = {slices:[Uint8Array], w, h}. */
  B.computeIntra = function (stack, p) {
    const closePx = Math.max(2, Math.min(8, Math.round((p.closeMm || 3) / p.pxMm)));
    return stack.slices.map((g) => B.intracranialMask(g, stack.w, stack.h, { boneThr: p.boneThr || 240, closePx, pxMm: p.pxMm }));
  };

  /**
   * Estimate the width of the intracranial cavity (px) as a ruler: the 90th percentile over slices of the smallest
   * caliper width of the intracranial region. Pixel size = assumedWidthMm / widthPx.
   */
  B.estimateHeadWidthPx = function (intra) {
    const ws = intra.filter((s) => s.ok).map((s) => s.widthPx).sort((a, b) => a - b);
    if (!ws.length) return 0;
    return ws[Math.min(ws.length - 1, Math.floor(0.9 * ws.length))];
  };

  /* ----------------------------------------------------------- segmentation */

  /** Brain-window → grey level helpers. */
  B.huToGray = (hu, W, L) => Math.max(0, Math.min(255, ((hu - (L - W / 2)) / W) * 255));
  B.grayToHu = (g, W, L) => (g / 255) * W + (L - W / 2);

  function blurred(stack, sigma) {
    stack._blur = stack._blur || {};
    const key = sigma.toFixed(2);
    if (!stack._blur[key]) stack._blur[key] = stack.slices.map((g) => B.blur(g, stack.w, stack.h, sigma));
    return stack._blur[key];
  }

  /**
   * Parameters (p):
   *  pxMm, spacingMm (slice-to-slice), win:{W,L}, threshMode: 'auto'|'absolute'|'manual',
   *  dHU (auto: HU above parenchyma peak, default 15), absHU (default 50), manualGray,
   *  sigmaMm (denoise, 0.8), marginMm (inner-table margin, 2), openMm (1.5), minAreaMm2 (15),
   *  compMode: 'largest' | 'all', minVolMl (all-mode, 0.5)
   */
  B.defaults = {
    pxMm: 0.7, spacingMm: 5, win: { W: 80, L: 40 }, threshMode: 'auto', dHU: 10, absHU: 50, manualGray: 160,
    sigmaMm: 0.8, marginMm: 2, openMm: 1.5, minAreaMm2: 15, compMode: 'largest', minVolMl: 0.5, boneThr: 240, closeMm: 3,
  };

  B.parenchymaPeak = function (stack, intra, p) {
    const bl = blurred(stack, Math.max(0.5, p.sigmaMm / p.pxMm));
    const hist = new Float64Array(256), mPx = Math.round(p.marginMm / p.pxMm);
    stack.slices.forEach((_, i) => {
      if (!intra[i].ok) return;
      const m = B.erode(intra[i].mask, stack.w, stack.h, mPx);
      const b = bl[i];
      for (let j = 0; j < m.length; j++) if (m[j]) hist[Math.max(0, Math.min(255, Math.round(b[j])))]++;
    });
    const sm = new Float64Array(256);
    for (let i = 0; i < 256; i++) { let s = 0, c = 0; for (let k = -4; k <= 4; k++) { const j = i + k; if (j >= 0 && j < 256) { s += hist[j]; c++; } } sm[i] = s / c; }
    let best = 100, bv = -1;
    for (let i = 50; i <= 190; i++) if (sm[i] > bv) { bv = sm[i]; best = i; }
    return bv > 0 ? best : null;
  };

  B.thresholdGray = function (stack, intra, p) {
    const { W, L } = p.win;
    let thr, ref = null;
    if (p.threshMode === 'manual') thr = p.manualGray;
    else if (p.threshMode === 'absolute') thr = B.huToGray(p.absHU, W, L);
    else {
      ref = B.parenchymaPeak(stack, intra, p);
      thr = ref == null ? B.huToGray(p.absHU, W, L) : ref + (p.dHU * 255) / W;
    }
    return { thr: Math.max(100, Math.min(235, thr)), ref };
  };

  function candidates(stack, intra, p, thr) {
    const { w, h } = stack, sigma = Math.max(0.5, p.sigmaMm / p.pxMm), bl = blurred(stack, sigma);
    const mPx = Math.round(p.marginMm / p.pxMm), oPx = p.openMm / p.pxMm, minPx = p.minAreaMm2 / (p.pxMm * p.pxMm);
    return stack.slices.map((_, i) => {
      const out = new Uint8Array(w * h);
      if (!intra[i].ok) return out;
      const inside = B.erode(intra[i].mask, w, h, mPx), b = bl[i];
      for (let j = 0; j < out.length; j++) out[j] = inside[j] && b[j] >= thr ? 1 : 0;
      let m = oPx >= 1 ? B.open(out, w, h, oPx) : out;
      const L = B.labelVolume(m, w, h, 1);
      if (L.count) {
        const o2 = new Uint8Array(w * h);
        for (let j = 0; j < o2.length; j++) o2[j] = L.labels[j] && L.sizes[L.labels[j]] >= minPx ? 1 : 0;
        m = o2;
      }
      return m;
    });
  }

  /** Run the whole segmentation. Returns the 3D candidate labelling; choose components with B.select(). */
  B.segment = function (stack, intra, p) {
    p = Object.assign({}, B.defaults, p, { win: Object.assign({}, B.defaults.win, p.win) });
    const { w, h } = stack, d = stack.slices.length, wh = w * h;
    const { thr, ref } = B.thresholdGray(stack, intra, p);
    const cand = candidates(stack, intra, p, thr);
    const vol = new Uint8Array(wh * d);
    cand.forEach((m, i) => vol.set(m, i * wh));
    const L = B.labelVolume(vol, w, h, d);
    const voxMl = (p.pxMm * p.pxMm * p.spacingMm) / 1000;
    const comps = [];
    const zmin = new Int32Array(L.count + 1).fill(1e9), zmax = new Int32Array(L.count + 1).fill(-1);
    for (let i = 0; i < L.labels.length; i++) { const l = L.labels[i]; if (l) { const z = (i / wh) | 0; if (z < zmin[l]) zmin[l] = z; if (z > zmax[l]) zmax[l] = z; } }
    for (let l = 1; l <= L.count; l++) comps.push({ id: l, voxels: L.sizes[l], volMl: L.sizes[l] * voxMl, z0: zmin[l], z1: zmax[l] });
    comps.sort((a, b) => b.voxels - a.voxels);
    return { p, thr, ref, intra, cand, labels: L.labels, comps, w, h, d };
  };

  /** Default component selection according to p.compMode. Returns Set of label ids. */
  B.autoSelect = function (seg) {
    const sel = new Set();
    if (!seg.comps.length) return sel;
    if (seg.p.compMode === 'all') { seg.comps.forEach((c) => { if (c.volMl >= seg.p.minVolMl) sel.add(c.id); }); if (!sel.size) sel.add(seg.comps[0].id); }
    else sel.add(seg.comps[0].id);
    return sel;
  };

  B.selectionMasks = function (seg, sel) {
    const { w, h, d, labels } = seg, wh = w * h, out = [];
    for (let z = 0; z < d; z++) {
      const m = new Uint8Array(wh);
      for (let i = 0; i < wh; i++) if (sel.has(labels[z * wh + i])) m[i] = 1;
      out.push(m);
    }
    return out;
  };

  /* ------------------------------------------------------------ measurement */

  /**
   * Volume from per-slice masks. Planimetric (sum of area × spacing) is the primary number;
   * ABC/2 (Kothari, with the 75 % / 25 % rule for C) is reported for comparison.
   */
  B.measure = function (masks, w, h, pxMm, spacingMm, spans) {
    const areasPx = masks.map((m) => { let c = 0; for (let i = 0; i < m.length; i++) c += m[i]; return c; });
    const areasMm2 = areasPx.map((a) => a * pxMm * pxMm);
    if (spans && spans.length !== masks.length) spans = null; // per-frame spans (from image numbers) apply only to the frames they were read for
    const volMl = (areasMm2.reduce((s, a, i) => s + a * (spans ? spans[i] : spacingMm), 0)) / 1000;
    let iMax = 0; areasPx.forEach((a, i) => { if (a > areasPx[iMax]) iMax = i; });
    const res = { volMl, areasPx, areasMm2, nSlices: areasPx.filter((a) => a > 0).length, abc: null, spans: spans || null };
    if (areasPx[iMax] > 0) {
      const hull = B.convexHull(B.boundaryCorners(masks[iMax], w, h));
      let A = 0, ai = 0, aj = 0;
      for (let i = 0; i < hull.length; i++) for (let j = i + 1; j < hull.length; j++) {
        const dd = Math.hypot(hull[i][0] - hull[j][0], hull[i][1] - hull[j][1]);
        if (dd > A) { A = dd; ai = i; aj = j; }
      }
      const ux = (hull[aj][0] - hull[ai][0]) / (A || 1), uy = (hull[aj][1] - hull[ai][1]) / (A || 1);
      let lo = Infinity, hi = -Infinity;
      for (const p of hull) { const t = -p[0] * uy + p[1] * ux; if (t < lo) lo = t; if (t > hi) hi = t; }
      let Cn = 0;
      let Cmm = 0; areasPx.forEach((a, i) => { const r = a / areasPx[iMax]; Cmm += (r >= 0.75 ? 1 : r >= 0.25 ? 0.5 : 0) * (spans ? spans[i] : spacingMm); });
      const Amm = A * pxMm, Bmm = (hi - lo) * pxMm;
      res.abc = { sliceIndex: iMax, Amm, Bmm, Cmm, volMl: (Amm * Bmm * Cmm) / 2 / 1000 };
    }
    return res;
  };

  /** Volume range when the threshold moves by ±dHU (keeps only voxels linked to the current selection). */
  /* ---- slice numbering & accuracy checks ---- */
  /** Viewer image numbers read by OCR (null = unread) → a clean monotonic sequence. Outliers (misread digits) are dropped by longest-monotonic-subsequence, gaps interpolated. */
  B.cleanImageNumbers = function (raw) {
    const n = raw.length, idx = []; raw.forEach((v, i) => { if (v != null && isFinite(v)) idx.push(i); });
    if (idx.length < 3) return { ok: false, read: idx.length, nums: null, dropped: [], interpolated: 0, dir: 0 };
    const sl = []; for (let a = 0; a < idx.length; a++) for (let b = a + 1; b < idx.length; b++) sl.push((raw[idx[b]] - raw[idx[a]]) / (idx[b] - idx[a]));
    sl.sort((x, y) => x - y); const dir = sl[sl.length >> 1] >= 0 ? 1 : -1;
    const m = idx.length, len = new Array(m).fill(1), prev = new Array(m).fill(-1);
    for (let i = 0; i < m; i++) for (let j = 0; j < i; j++) if (dir * (raw[idx[i]] - raw[idx[j]]) >= 0 && len[j] + 1 > len[i]) { len[i] = len[j] + 1; prev[i] = j; }
    let end = 0; for (let i = 1; i < m; i++) if (len[i] > len[end]) end = i;
    const keep = new Set(); for (let k = end; k >= 0; k = prev[k]) keep.add(idx[k]);
    const kept = idx.filter((i) => keep.has(i)), dropped = idx.filter((i) => !keep.has(i));
    const slope = (() => { const d = []; for (let i = 1; i < kept.length; i++) d.push((raw[kept[i]] - raw[kept[i - 1]]) / (kept[i] - kept[i - 1])); d.sort((x, y) => x - y); return d.length ? d[d.length >> 1] : dir; })();
    const nums = new Array(n); let interp = 0;
    for (let i = 0; i < n; i++) {
      if (keep.has(i)) { nums[i] = raw[i]; continue; }
      interp++; let lo = -1, hi = -1; for (const k of kept) { if (k < i) lo = k; else if (k > i && hi < 0) hi = k; }
      nums[i] = lo >= 0 && hi >= 0 ? raw[lo] + ((raw[hi] - raw[lo]) * (i - lo)) / (hi - lo) : lo >= 0 ? raw[lo] + slope * (i - lo) : raw[hi] - slope * (hi - i);
    }
    return { ok: true, read: idx.length, nums, dropped, interpolated: interp, dir };
  };
  /** Slice thickness each kept frame stands for: half the image-number distance to each neighbour (ends: half a gap plus half an image). Σ spans = thickness × images covered. */
  B.spansFromImageNumbers = function (nums, thickness) {
    const n = nums.length; if (n < 2) return null;
    const g = []; for (let i = 0; i < n - 1; i++) g.push(Math.max(0.5, Math.abs(nums[i + 1] - nums[i])));
    return nums.map((_, i) => thickness * ((i === 0 ? g[0] / 2 + 0.5 : i === n - 1 ? g[n - 2] / 2 + 0.5 : (g[i - 1] + g[i]) / 2)));
  };
  /**
   * Independent checks on the slice numbering and the volume. ctx: { areasMm2, nums|null, thickness|null, spacing (uniform mm), volMl, abcMl|null,
   * imgInfo: {read, dropped, interpolated}|null, pxAssumed }. Returns [{id, status:'ok'|'warn'|'fail'|'na', title, text}].
   */
  B.volumeChecks = function (ctx) {
    const A = ctx.areasMm2, n = A.length, out = [], add = (id, status, title, text) => out.push({ id, status, title, text });
    const pos = A.map((a, i) => (a > 0 ? i : -1)).filter((i) => i >= 0), pct = (x) => Math.round(100 * x) + ' %';
    const volOf = (ids) => {
      const sp = ctx.nums && ctx.thickness ? B.spansFromImageNumbers(ids.map((i) => ctx.nums[i]), ctx.thickness) : null; if (ids.length < 2) return null;
      let stride = (ids[ids.length - 1] - ids[0]) / (ids.length - 1) || 1; return ids.reduce((s, i, k) => s + A[i] * (sp ? sp[k] : ctx.spacing * stride), 0) / 1000;
    };
    // 1. numbering
    if (!ctx.nums) add('numbers', 'warn', 'Image numbers', 'Viewer image numbers were not read, so the spacing between kept frames is an assumption or an average. Run “Read overlay text (OCR)”, or enter the spacing and series length yourself.');
    else {
      const ii = ctx.imgInfo || {}, drop = ii.dropped || 0;
      add('numbers', drop + (ii.interpolated || 0) > 0.1 * n ? 'warn' : 'ok', 'Image numbers', `Read on ${ii.read} of ${n} frames${drop ? `, ${drop} implausible reading(s) discarded` : ''}${ii.interpolated ? `, ${ii.interpolated} frame number(s) interpolated` : ''}; numbers increase steadily along the frames.${ii.merged ? ` ${ii.merged} repeated frame(s) showing an image already captured were merged.` : ''}`);
      let dup = 0; for (let i = 1; i < n; i++) if (Math.abs(ctx.nums[i] - ctx.nums[i - 1]) < 0.5) dup++;
      add('dupes', dup ? 'warn' : 'ok', 'No repeated images', dup ? `${dup} neighbouring frame pair(s) show the same image number: a duplicate may not have been merged (it would be counted twice).` : 'Every kept frame has a different image number, so no slice is counted twice.');
    }
    // 2. coverage in the haematoma range
    if (ctx.nums && pos.length) {
      const f0 = pos[0], f1 = pos[pos.length - 1], imgs = Math.abs(ctx.nums[f1] - ctx.nums[f0]) + 1, got = f1 - f0 + 1, skipped = Math.max(0, imgs - got), fr = imgs ? skipped / imgs : 0;
      add('coverage', fr > 0.75 ? 'fail' : fr > 0.5 ? 'warn' : 'ok', 'Images captured over the haematoma', `The haematoma spans about ${Math.round(imgs)} images; ${got} were captured, ${Math.round(skipped)} (${pct(fr)}) were skipped by the scrolling and are covered by interpolation. ${fr > 0.5 ? 'Scroll more slowly over the haematoma and re-record for a firmer number.' : ''}`.trim());
    } else if (!ctx.nums) add('coverage', 'na', 'Images captured over the haematoma', 'Needs image numbers.');
    // 3. sub-sampling stability: result must not depend on which frames were kept
    if (pos.length >= 6) {
      const all = A.map((_, i) => i), ev = all.filter((i) => i % 2 === 0), od = all.filter((i) => i % 2 === 1), v2 = [volOf(ev), volOf(od)];
      const th = [0, 1, 2].map((k) => volOf(all.filter((i) => i % 3 === k)));
      const rel = (v) => (v.every((x) => x != null) && (v[0] + v[1]) ? Math.abs(v[0] - v[1]) / ((v[0] + v[1]) / 2) : null), r2 = rel(v2);
      const mt = th.every((x) => x != null) ? th.reduce((s, x) => s + x, 0) / 3 : null, r3 = mt ? (Math.max(...th) - Math.min(...th)) / mt : null;
      if (r2 != null) add('subsample', r2 > 0.25 ? 'fail' : r2 > 0.1 ? 'warn' : 'ok', 'Same volume from different frames', `Using only every other frame gives ${v2[0].toFixed(1)} mL (even frames) and ${v2[1].toFixed(1)} mL (odd frames), a difference of ${pct(r2)}${r3 != null ? `; every third frame ranges over ${pct(r3)}` : ''}. A reliable volume does not depend on which frames happened to be kept.`);
    } else add('subsample', 'na', 'Same volume from different frames', 'Fewer than 6 haematoma slices: too few to split the frames.');
    // 4. per-frame spans vs one average spacing
    if (ctx.nums && ctx.thickness) {
      const sp = B.spansFromImageNumbers(ctx.nums, ctx.thickness), vs = A.reduce((s, a, i) => s + a * sp[i], 0) / 1000, mean = sp.reduce((s, x) => s + x, 0) / n, vu = A.reduce((s, a) => s + a * mean, 0) / 1000, r = vs ? Math.abs(vs - vu) / vs : 0;
      add('spans', r > 0.15 ? 'warn' : 'ok', 'Uneven scrolling speed', `Per-frame spacing (${Math.min(...sp).toFixed(1)}–${Math.max(...sp).toFixed(1)} mm) gives ${vs.toFixed(1)} mL, one average spacing (${mean.toFixed(2)} mm) would give ${vu.toFixed(1)} mL (${pct(r)} apart).`);
    }
    // 5. truncation and internal gaps
    if (pos.length) {
      add('ends', pos[0] === 0 || pos[pos.length - 1] === n - 1 ? 'warn' : 'ok', 'Haematoma fully captured', pos[0] === 0 || pos[pos.length - 1] === n - 1 ? 'The haematoma reaches the first or last frame: part of it may be outside the recording, so the volume is a lower bound.' : 'The haematoma starts and ends inside the recorded slices.');
      const hole = []; for (let i = pos[0]; i <= pos[pos.length - 1]; i++) if (A[i] === 0) hole.push(i + 1);
      add('holes', hole.length ? 'warn' : 'ok', 'No empty frame inside the haematoma', hole.length ? `Frame(s) ${hole.join(', ')} have no haematoma between slices that do: a blank or mis-detected frame (check the viewer).` : 'No frame without haematoma between slices that contain it.');
    }
    // 6. comparison with ABC/2 and scale
    if (ctx.abcMl && ctx.volMl) { const r = ctx.abcMl / ctx.volMl; add('abc', r < 0.5 || r > 1.5 ? 'warn' : 'ok', 'Agrees with ABC/2', `ABC/2 gives ${ctx.abcMl.toFixed(1)} mL, ${pct(r)} of the planimetric ${ctx.volMl.toFixed(1)} mL (ABC/2 typically runs 10-30 % lower for irregular clots).`); }
    if (ctx.nums && (ctx.pitch || ctx.thickness)) {
      const pm = ctx.pitch || ctx.thickness, imgs = Math.abs(Math.max(...ctx.nums) - Math.min(...ctx.nums)) + 1, ext = imgs * pm, est = ctx.thickSrc && /^estimated/.test(ctx.thickSrc);
      if (est) add('thickness', 'warn', 'Slice thickness', `Not printed on the image, so inferred from anatomy (${ctx.thickSrc}); precision about ±20 %, and volume scales with it directly. Enter the real thickness if you know it.`);
      else add('thickness', ext > 200 ? 'warn' : 'ok', 'Slice thickness plausible', ext > 200 ? `${imgs} images × ${pm.toFixed(2)} mm = ${Math.round(ext)} mm, longer than a head: the thickness or image numbers may have been misread.` : `${ctx.thickness ? ctx.thickness + ' mm thickness' : ''}${ctx.pitch ? (ctx.thickness ? ', ' : '') + 'interslice distance ' + ctx.pitch.toFixed(2) + ' mm' : ''}; ${imgs} images cover about ${Math.round(ext)} mm.`);
      if (ctx.pitch && ctx.thickness && Math.abs(ctx.pitch - ctx.thickness) / ctx.thickness > 0.15) add('pitch', 'warn', 'Thickness vs interslice distance', `Thickness ${ctx.thickness} mm but centres are ${ctx.pitch.toFixed(2)} mm apart (${ctx.pitch > ctx.thickness ? 'gaps between slices' : 'overlapping slices'}); the volume uses the centre-to-centre distance.`);
    }
    if (ctx.pxAssumed) add('scale', 'warn', 'Pixel scale', 'The pixel size comes from an assumed 130 mm intracranial width: volume scales with its square (about ±10–16 %). Use the ruler or enter the head width to remove this uncertainty.');
    return out;
  };

  B.sensitivity = function (stack, seg, sel, deltaHU) {
    deltaHU = deltaHU || 5;
    const { p, w, h, d } = seg, wh = w * h, selMasks = B.selectionMasks(seg, sel);
    const selVol = new Uint8Array(wh * d); selMasks.forEach((m, i) => selVol.set(m, i * wh));
    const gDelta = (deltaHU * 255) / p.win.W, out = {};
    for (const [name, thr] of [['lo', seg.thr - gDelta], ['hi', seg.thr + gDelta]]) {
      const cand = candidates(stack, seg.intra, p, thr);
      const vol = new Uint8Array(wh * d); cand.forEach((m, i) => vol.set(m, i * wh));
      let final;
      if (name === 'hi') { final = vol; for (let i = 0; i < final.length; i++) if (!selVol[i]) final[i] = 0; }
      else {
        const L = B.labelVolume(vol, w, h, d), keep = new Uint8Array(L.count + 1);
        for (let i = 0; i < vol.length; i++) if (selVol[i] && L.labels[i]) keep[L.labels[i]] = 1;
        final = new Uint8Array(vol.length); for (let i = 0; i < vol.length; i++) if (keep[L.labels[i]]) final[i] = 1;
      }
      let c = 0; for (let i = 0; i < final.length; i++) c += final[i];
      out[name] = (c * p.pxMm * p.pxMm * p.spacingMm) / 1000;
    }
    return out;
  };

  /* ------------------------------------------------------ frame extraction */

  B.downsample = function (gray, w, h, tw, th) {
    const out = new Uint8Array(tw * th);
    for (let ty = 0; ty < th; ty++) {
      const y0 = Math.floor((ty * h) / th), y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * h) / th));
      for (let tx = 0; tx < tw; tx++) {
        const x0 = Math.floor((tx * w) / tw), x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * w) / tw));
        let s = 0, c = 0;
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { s += gray[y * w + x]; c++; }
        out[ty * tw + tx] = s / c;
      }
    }
    return out;
  };

  /** Variance of the Laplacian (higher = sharper). */
  B.sharpness = function (gray, w, h) {
    let s = 0, s2 = 0, n = 0;
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x, l = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - w] - gray[i + w];
      s += l; s2 += l * l; n++;
    }
    return n ? s2 / n - (s / n) * (s / n) : 0;
  };

  B.meanAbsDiff = function (a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };

  /** A frame signature used for grouping: 48×48 box-downsample + sharpness on a 128-px version. */
  B.frameSignature = function (gray, w, h) {
    const m = Math.max(w, h), k = Math.min(1, 128 / m);
    const sw = Math.max(8, Math.round(w * k)), sh = Math.max(8, Math.round(h * k));
    return { sig: B.downsample(gray, w, h, 48, 48), sharp: B.sharpness(B.downsample(gray, w, h, sw, sh), sw, sh) };
  };

  /**
   * Choose distinct slices from a time-ordered list of samples [{sig, sharp}].
   * A new group starts whenever a sample differs from the previous sample by more than `thr` (mean abs grey diff on
   * the 48×48 signature; 0.4 suits screen recordings (pauses differ by <0.2, adjacent slices by >0.9); use 1.5–4 for a phone filming a monitor). The sharpest sample represents each group. Short (≤2 sample), clearly blurred groups (motion blur
   * during fast scrolling) are dropped. Returns indices into `samples`.
   */
  /**
   * Pick the duplicate threshold from the data: frame-to-frame differences are bimodal when the video has pauses
   * (duplicates: tiny codec/sensor noise; new slice: much larger). 2-means in log space; accepted only if the two
   * cluster centres are ≥ 4× apart, the largest diff of the low cluster and the smallest of the high one are ≥ 2.5× apart
   * (a real gap), and both clusters hold ≥ 10 % of the diffs — otherwise (e.g. continuous scrolling)
   * fall back to 0.4, which suits clean screen recordings.
   */
  B.autoDupThreshold = function (samples) {
    const d = []; for (let i = 1; i < samples.length; i++) d.push(Math.log(Math.max(0.02, B.meanAbsDiff(samples[i].sig, samples[i - 1].sig))));
    if (d.length < 10) return 0.4;
    let lo = Math.min(...d), hi = Math.max(...d), a = lo, b = hi;
    for (let it = 0; it < 30; it++) {
      const mid = (a + b) / 2; let sa = 0, na = 0, sb = 0, nb = 0;
      for (const v of d) { if (v < mid) { sa += v; na++; } else { sb += v; nb++; } }
      if (!na || !nb) return 0.4; a = sa / na; b = sb / nb;
    }
    const mid = (a + b) / 2, loV = d.filter((v) => v < mid), hiV = d.filter((v) => v >= mid);
    const lowMax = Math.max(...loV), upMin = Math.min(...hiV);
    // accept only a genuine empty gap in the data (≥ 2.5×) between the two clusters
    if (Math.exp(b - a) < 4 || loV.length < 0.1 * d.length || hiV.length < 0.1 * d.length || Math.exp(upMin - lowMax) < 2.5) return 0.4;
    return Math.max(0.25, Math.min(6, Math.exp((lowMax + upMin) / 2)));
  };

  /** Exposure-invariant signature: zero mean, unit variance (phone auto-exposure / moiré flicker cancels). */
  B.normSig = function (sig) { let m = 0; for (let i = 0; i < sig.length; i++) m += sig[i]; m /= sig.length; let v = 0; for (let i = 0; i < sig.length; i++) v += (sig[i] - m) * (sig[i] - m); const sd = Math.sqrt(v / sig.length) || 1, o = new Float32Array(sig.length); for (let i = 0; i < sig.length; i++) o[i] = (sig[i] - m) / sd; return o; };
  /** Auto threshold on normalised diffs: 2-means in log space; needs a real gap, else 0.05. */
  B.autoDupThresholdNorm = function (ns) {
    const d = []; for (let i = 1; i < ns.length; i++) { const v = B.meanAbsDiff(ns[i], ns[i - 1]); if (v > 1e-4) d.push(Math.log(v)); }
    if (d.length < 10) return 0.05;
    let a = Math.min(...d), b = Math.max(...d); const q = (p) => d.slice().sort((x, y) => x - y)[Math.floor(p * (d.length - 1))]; a = q(0.25); b = q(0.75);
    for (let it = 0; it < 40; it++) { const mid = (a + b) / 2; let sa = 0, na = 0, sb = 0, nb = 0; for (const v of d) { if (v < mid) { sa += v; na++; } else { sb += v; nb++; } } if (!na || !nb) return 0.05; a = sa / na; b = sb / nb; }
    if (Math.exp(b - a) < 3) return 0.05;
    return Math.max(0.008, Math.min(0.3, Math.exp((a + b) / 2)));
  };
  B.selectDistinct = function (samples, opts) {
    opts = opts || {};
    const norm = !!opts.norm, ns = norm ? samples.map((s) => B.normSig(s.sig)) : null;
    const thr = opts.thr === 'auto' ? (norm ? B.autoDupThresholdNorm(ns) : B.autoDupThreshold(samples)) : opts.thr == null ? (norm ? 0.05 : 0.4) : opts.thr, minSharp = opts.minSharpRatio == null ? 0.5 : opts.minSharpRatio, maxFrames = opts.maxFrames || 120;
    const groups = []; let cur = null, mean = null;
    samples.forEach((s, i) => {
      let d;
      if (norm) d = i ? B.meanAbsDiff(ns[i], mean) : Infinity; // against the running mean of the group: noise averages out, no chaining across slow drift
      else d = i ? B.meanAbsDiff(s.sig, samples[i - 1].sig) : Infinity;
      if (d > thr) { cur = { best: i, size: 1 }; groups.push(cur); if (norm) mean = Float32Array.from(ns[i]); }
      else { cur.size++; if (s.sharp > samples[cur.best].sharp) cur.best = i; if (norm) for (let k = 0; k < mean.length; k++) mean[k] += (ns[i][k] - mean[k]) / cur.size; }
    });
    const sharps = groups.map((g) => samples[g.best].sharp).sort((a, b) => a - b);
    const med = sharps.length ? sharps[Math.min(sharps.length - 1, Math.floor(0.75 * sharps.length))] : 0; // 75th pct: blurred transition groups can outnumber sharp ones
    // norm mode judges blur against the NEIGHBOURING groups (sharpness drifts along a series with anatomy/focus), classic mode against the global 75th percentile
    const ref = (k) => { if (!norm) return med; const v = []; for (let j = Math.max(0, k - 3); j <= Math.min(groups.length - 1, k + 3); j++) if (j !== k) v.push(samples[groups[j].best].sharp); v.sort((x, y) => x - y); return v.length ? v[Math.floor(0.75 * (v.length - 1))] : med; };
    let kept = groups.filter((g, k) => !(g.size <= 2 && samples[g.best].sharp < minSharp * ref(k))).map((g) => g.best);
    kept.groups = groups.length; kept.sampled = samples.length;
    if (kept.length > maxFrames) { const step = kept.length / maxFrames; const k2 = Array.from({ length: maxFrames }, (_, i) => kept[Math.floor(i * step)]); k2.groups = kept.groups; k2.sampled = kept.sampled; k2.capped = kept.length; kept = k2; }
    kept.thr = thr;
    return kept;
  };

  /** Evenly spaced timestamps for the "default" mode. */
  B.uniformTimes = function (duration, n) {
    const t0 = duration * 0.02, t1 = duration * 0.98;
    return Array.from({ length: n }, (_, i) => (n === 1 ? duration / 2 : t0 + ((t1 - t0) * i) / (n - 1)));
  };

  /**
   * Find the CT image inside a screen recording: the bounding box of the largest bright (bone) component,
   * padded and squared. gray is w*h; returns normalised {x0,y0,x1,y1}.
   */
  /**
   * Bounding box of the head (bright skull components) in one frame: union of every bright component that is at least 20 % the size of the
   * largest (a skull on a phone-filmed monitor often breaks into several pieces), ignoring tiny text and full-frame glare. null if none.
   */
  B.headBox = function (gray, w, h) {
    const g = B.blur(gray, w, h, 1), sorted = Float32Array.from(g).sort(), p995 = sorted[Math.floor(0.995 * sorted.length)];
    // The skull is not always the brightest thing in a phone-filmed frame (UI bars, text, glare, exposure drift), so try several bone thresholds
    // and keep the one whose skull-like piece is biggest.
    const cand = [...new Set([235, 215, 195, 175, 155, Math.round(0.85 * p995)].filter((t) => t >= 120 && t <= 240))];
    let best = null;
    for (const thr of cand) { const r = headBoxAt(g, w, h, thr); if (r && (!best || r.size > best.size)) best = r; }
    return best ? { x0: best.x0, y0: best.y0, x1: best.x1, y1: best.y1, w, h } : null;
  };
  function headBoxAt(g, w, h, thr) {
    let m = new Uint8Array(g.length); for (let i = 0; i < g.length; i++) m[i] = g[i] >= thr ? 1 : 0;
    m = B.dilate(m, w, h, Math.max(1, Math.round(0.008 * w))); // bridge small gaps so a broken skull ring stays one piece
    const L = B.labelVolume(m, w, h, 1); if (!L.count) return null;
    // per-component bounding boxes; drop bars/strips/lines (UI chrome, bezels, text rows) and specks
    const bb = Array.from({ length: L.count + 1 }, () => ({ x0: w, y0: h, x1: -1, y1: -1 }));
    for (let i = 0; i < g.length; i++) { const k = L.labels[i]; if (!k) continue; const x = i % w, y = (i / w) | 0, q = bb[k]; if (x < q.x0) q.x0 = x; if (x > q.x1) q.x1 = x; if (y < q.y0) q.y0 = y; if (y > q.y1) q.y1 = y; }
    const ok = new Uint8Array(L.count + 1); let big = 0;
    for (let k = 1; k <= L.count; k++) {
      const q = bb[k], cw = q.x1 - q.x0 + 1, ch = q.y1 - q.y0 + 1, asp = cw / ch;
      if (asp > 2.6 || asp < 0.38 || Math.max(cw, ch) < 0.06 * Math.min(w, h) || (cw > 0.97 * w && ch > 0.97 * h)) continue;
      ok[k] = 1; if (!big || L.sizes[k] > L.sizes[big]) big = k;
    }
    if (!big) return null;
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let k = 1; k <= L.count; k++) if (ok[k] && L.sizes[k] >= 0.2 * L.sizes[big]) { const q = bb[k]; if (q.x0 < x0) x0 = q.x0; if (q.x1 > x1) x1 = q.x1; if (q.y0 < y0) y0 = q.y0; if (q.y1 > y1) y1 = q.y1; }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1, area = (bw * bh) / (w * h), asp = bw / bh;
    if (area < 0.008 || area > 0.9 || asp < 0.5 || asp > 2.0) return null;
    return { x0, y0, x1: x1 + 1, y1: y1 + 1, size: L.sizes[big] };
  }
  /** Crop box from several frames spread through the video: robust union (10th/90th percentile of the per-frame head boxes) + margin, square. */
  B.autoCropMulti = function (grays, w, h) {
    let boxes = grays.map((g) => B.headBox(g, w, h)).filter(Boolean); const full = { x0: 0, y0: 0, x1: 1, y1: 1, found: false, n: boxes.length };
    if (!boxes.length) return full;
    const ar = (b) => (b.x1 - b.x0) * (b.y1 - b.y0), med = boxes.map(ar).sort((x, y) => x - y)[boxes.length >> 1];
    boxes = boxes.filter((b) => ar(b) >= 0.4 * med && ar(b) <= 2.5 * med); // a frame that caught only text or a fragment is not evidence of where the head is
    const q = (arr, p) => { const a = arr.slice().sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.max(0, Math.round(p * (a.length - 1))))]; };
    const lo = boxes.length >= 6 ? 0.05 : 0, hi = boxes.length >= 6 ? 0.95 : 1; // err on the side of including the whole skull
    const x0 = q(boxes.map((b) => b.x0), lo), y0 = q(boxes.map((b) => b.y0), lo), x1 = q(boxes.map((b) => b.x1), hi), y1 = q(boxes.map((b) => b.y1), hi);
    const mg = 0.14 * Math.max(x1 - x0, y1 - y0); // margin on every side (the old square x1.2 clipped wide/landscape heads)
    return { x0: Math.max(0, x0 - mg) / w, y0: Math.max(0, y0 - mg) / h, x1: Math.min(w, x1 + mg) / w, y1: Math.min(h, y1 + mg) / h, found: true, n: boxes.length };
  };

  /** Signed distance (px, positive inside) of a binary mask, two-pass chamfer 3-4. */
  B.sdf = function (m, w, h) {
    const INF = 1e9, dt = (inside) => { const d = new Float32Array(w * h); for (let i = 0; i < d.length; i++) d[i] = (m[i] ? 1 : 0) === inside ? INF : 0;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x; let v = d[i]; if (x > 0) v = Math.min(v, d[i - 1] + 3); if (y > 0) { v = Math.min(v, d[i - w] + 3); if (x > 0) v = Math.min(v, d[i - w - 1] + 4); if (x < w - 1) v = Math.min(v, d[i - w + 1] + 4); } d[i] = v; }
      for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) { const i = y * w + x; let v = d[i]; if (x < w - 1) v = Math.min(v, d[i + 1] + 3); if (y < h - 1) { v = Math.min(v, d[i + w] + 3); if (x < w - 1) v = Math.min(v, d[i + w + 1] + 4); if (x > 0) v = Math.min(v, d[i + w - 1] + 4); } d[i] = v; }
      return d; };
    const din = dt(1), dout = dt(0), out = new Float32Array(w * h); for (let i = 0; i < out.length; i++) out[i] = m[i] ? din[i] / 3 : -dout[i] / 3; return out;
  };
  /**
   * 3-D point cloud of the head for a visual check of slice thickness: boundary pixels of the intracranial mask of every usable frame
   * (type 0) and of the haematoma (type 1), at their real z in mm. Frame centres are zpos[i] when given (image number x pitch: the true
   * position), else cumulative spans / uniform spacing. fillPitch > 0 adds type-2 points for images that were never captured, by
   * shape interpolation (signed distance) between neighbouring captured frames: display only. Coordinates centred.
   * Returns { pts: Float32Array [x,y,z,type]*n, n, dims:{wMm,apMm,hMm}, zs }.
   */
  B.headCloud = function (intraMasks, hemaMasks, w, h, pxMm, spans, spacing, maxPts, zpos, fillPitch, stabilise) {
    maxPts = maxPts || 36000; const nF = intraMasks.length, zc = new Float64Array(nF), half = new Float64Array(nF);
    let acc = 0; for (let i = 0; i < nF; i++) { const sp = spans && spans[i] > 0 ? spans[i] : spacing; half[i] = sp / 2; zc[i] = zpos && isFinite(zpos[i]) ? zpos[i] : acc + sp / 2; acc += sp; }
    const ring = (m) => { const e = B.erode(m, w, h, 1), out = []; for (let k = 0; k < m.length; k++) if (m[k] && !e[k]) out.push(k); return out; };
    const rings = intraMasks.map((m) => (m ? ring(m) : null)), hr = hemaMasks ? hemaMasks.map((m) => (m ? ring(m) : null)) : [];
    // hand-held footage drifts from slice to slice: remove the fast jitter of each outline's box centre (a running median keeps the slow, real trend)
    const shx = new Float64Array(nF), shy = new Float64Array(nF);
    if (stabilise) {
      const cx = [], cy = [], at = [];
      for (let i = 0; i < nF; i++) { const r = rings[i]; if (!r || !r.length) continue; let a0 = 1e9, a1 = -1, b0 = 1e9, b1 = -1; for (let j = 0; j < r.length; j++) { const x = r[j] % w, y = (r[j] / w) | 0; if (x < a0) a0 = x; if (x > a1) a1 = x; if (y < b0) b0 = y; if (y > b1) b1 = y; } cx.push((a0 + a1) / 2); cy.push((b0 + b1) / 2); at.push(i); }
      const med = (arr, k) => { const lo = Math.max(0, k - 5), hi = Math.min(arr.length, k + 6), t = arr.slice(lo, hi).sort((p, q) => p - q); return t[t.length >> 1]; };
      at.forEach((i, k) => { shx[i] = med(cx, k) - cx[k]; shy[i] = med(cy, k) - cy[k]; });
    }
    let tot = 0; rings.forEach((r) => { if (r) tot += r.length; });
    const step = Math.max(1, Math.ceil(tot / maxPts)), pts = []; let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9, z0 = 1e9, z1 = -1e9, wF = 0, apF = 0;
    for (let i = 0; i < nF; i++) {
      const r = rings[i]; if (!r || !r.length) continue;
      let fx0 = 1e9, fx1 = -1e9, fy0 = 1e9, fy1 = -1e9;
      for (let j = 0; j < r.length; j++) { const x = ((r[j] % w) + shx[i]) * pxMm, y = (((r[j] / w) | 0) + shy[i]) * pxMm; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; if (x < fx0) fx0 = x; if (x > fx1) fx1 = x; if (y < fy0) fy0 = y; if (y > fy1) fy1 = y; }
      wF = Math.max(wF, fx1 - fx0); apF = Math.max(apF, fy1 - fy0); // a hand-held camera drifts, so the union of all frames over-states the head; the widest single frame does not
      if (zc[i] - half[i] < z0) z0 = zc[i] - half[i]; if (zc[i] + half[i] > z1) z1 = zc[i] + half[i];
      for (let j = (i % step); j < r.length; j += step) pts.push(((r[j] % w) + shx[i]) * pxMm, (((r[j] / w) | 0) + shy[i]) * pxMm, zc[i], 0);
    }
    if (x1 < x0) return { pts: new Float32Array(0), n: 0, dims: null, zs: zc };
    if (fillPitch > 0) { // fill the images the video never showed, between two usable frames
      const idx = []; for (let i = 0; i < nF; i++) if (intraMasks[i]) idx.push(i);
      for (let q = 0; q + 1 < idx.length; q++) {
        const A = idx[q], Bz = idx[q + 1], dz = zc[Bz] - zc[A]; if (dz < 1.6 * fillPitch) continue;
        const sa = B.sdf(intraMasks[A], w, h), sb = B.sdf(intraMasks[Bz], w, h), n = Math.round(dz / fillPitch);
        for (let k = 1; k < n; k++) {
          const t = k / n, m = new Uint8Array(w * h); for (let i = 0; i < m.length; i++) m[i] = (1 - t) * sa[i] + t * sb[i] > 0 ? 1 : 0;
          const r = ring(m), st = Math.max(1, Math.ceil(r.length / 260)); for (let j = 0; j < r.length; j += st) pts.push((r[j] % w) * pxMm, ((r[j] / w) | 0) * pxMm, zc[A] + t * dz, 2);
        }
      }
    }
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, cz = (z0 + z1) / 2;
    for (let i = 0; i < nF; i++) { const r = hr[i]; if (!r) continue; for (let j = 0; j < r.length; j += Math.max(1, Math.ceil(r.length / 400))) pts.push(((r[j] % w) + shx[i]) * pxMm, (((r[j] / w) | 0) + shy[i]) * pxMm, zc[i], 1); }
    const a = Float32Array.from(pts); for (let k = 0; k < a.length; k += 4) { a[k] -= cx; a[k + 1] -= cy; a[k + 2] -= cz; }
    return { pts: a, n: a.length / 4, dims: { wMm: x1 - x0, apMm: y1 - y0, hMm: z1 - z0, wFrame: wF, apFrame: apF }, zs: zc };
  };

  /**
   * Fit a 3-D skull model to the stack of intracranial cross-sections and return the spacing it implies.
   * Model: an ellipsoidal cavity with semi-axes (W/2, AP/2, c), whose axial cross-section area is A(u) = Amax * max(0, 1 - ((u - u0)/m)^2).
   * W and AP are measured on the slices (95th percentile of the per-slice extents), c = half the height expected for a whole adult cavity
   * (about 14 x 17 x 12-13 cm: height = 0.5 * (0.91 W + 0.75 AP)). The slices only give position in units u (frame index, or viewer image
   * number); (u0, m) are fitted by least squares on sqrt(area), so a truncated series, a missing skull base or a few bad frames still fit.
   * The spacing per unit is c / m (mm). frames: [{u, area (px^2), w, ap (mm)}] for slices with a usable skull outline.
   * Returns null if the fit is not usable, else { unitMm, u0, m, c, Hexp, W, AP, amax, relRmse, tspan:[t0,t1], n, run, coverage:'ok'|'partial', reason }.
   */
  B.fitSkull = function (frames) {
    const f = frames.filter((x) => x.area > 0 && isFinite(x.u)).sort((x, y) => x.u - y.u); if (f.length < 10) return null;
    const steps = []; for (let i = 1; i < f.length; i++) steps.push(f[i].u - f[i - 1].u); steps.sort((x, y) => x - y);
    const gapMax = 4 * Math.max(0.5, steps[steps.length >> 1] || 1), runs = []; let cur = [f[0]];
    for (let i = 1; i < f.length; i++) { if (f[i].u - f[i - 1].u <= gapMax) cur.push(f[i]); else { runs.push(cur); cur = [f[i]]; } } runs.push(cur);
    const run = runs.reduce((b, r) => (r.length > b.length ? r : b), runs[0]); if (run.length < 10) return null; // isolated frames with a skull-like outline (face, scanner table) are not the head
    const q = (arr, p) => { const a = arr.slice().sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.round(p * (a.length - 1)))]; };
    const W = q(run.map((x) => x.w), 0.95), AP = q(run.map((x) => x.ap), 0.95), Hexp = 0.5 * (0.91 * W + 0.75 * AP), c = Hexp / 2;
    const u = run.map((x) => x.u), sa = run.map((x) => Math.sqrt(x.area)), span = Math.max(1e-6, u[u.length - 1] - u[0]); let best = null;
    for (let i0 = 0; i0 <= 160; i0++) {
      const u0 = u[0] + (span * i0) / 160;
      for (let k = 0; k <= 200; k++) {
        const m = span * (0.45 + (1.2 * k) / 200); let sgsa = 0, sgsg = 0; const g = new Float64Array(u.length);
        for (let j = 0; j < u.length; j++) { const t = (u[j] - u0) / m, v = 1 - t * t; g[j] = v > 0 ? Math.sqrt(v) : 0; sgsa += g[j] * sa[j]; sgsg += g[j] * g[j]; }
        if (sgsg < 1e-9) continue; const kk = sgsa / sgsg; let r = 0; for (let j = 0; j < u.length; j++) { const d = sa[j] - kk * g[j]; r += d * d; }
        if (!best || r < best.r) best = { r, u0, m, amax: kk * kk };
      }
    }
    const relRmse = Math.sqrt(best.r / u.length) / Math.sqrt(best.amax), t0 = (u[0] - best.u0) / best.m, t1 = (u[u.length - 1] - best.u0) / best.m;
    let coverage = 'ok', reason = '';
    if (relRmse > 0.12) { coverage = 'partial'; reason = 'the slice areas do not follow a head-shaped profile (fit error ' + Math.round(relRmse * 100) + ' %)'; }
    else if (t1 - t0 < 1.1) { coverage = 'partial'; reason = 'the series covers too little of the head height to fit the model'; }
    return { unitMm: c / best.m, u0: best.u0, m: best.m, c, Hexp, W, AP, amax: best.amax, relRmse, tspan: [t0, t1], n: run.length, run: u, coverage, reason };
  };

  /**
   * Spacing per kept frame from the series length: when the viewer header gives the number of images in the series and the slice
   * thickness is known, and the video scrolls through the whole series, spacing = images x thickness / kept frames (each kept frame stands for an equal slab of the series).
   * Combined with the skull-model estimate: agree within 25 % -> weighted mean; otherwise the model is kept and the anchor is flagged.
   */
  B.anchorSpacing = function (seriesCount, thicknessMm, nKept, modelMm) {
    if (!(seriesCount >= 10 && thicknessMm > 0 && nKept >= 10)) return null;
    const anchor = (seriesCount * thicknessMm) / nKept, r = modelMm > 0 ? anchor / modelMm : NaN;
    const agree = isFinite(r) && r >= 0.8 && r <= 1.25;
    return { anchor, ratio: r, agree, spacing: agree ? Math.exp(0.7 * Math.log(anchor) + 0.3 * Math.log(modelMm)) : modelMm };
  };

  /** Cranial capacity implied by the fitted ellipsoid (mL). Adult CT series: mean about 1375 (women) to 1480 (men), SD about 110 mL. */
  B.capacityMl = (W, AP, H) => (Math.PI / 6) * W * AP * H / 1000;

  /**
   * Phone tilt from the long straight near-horizontal edges of the screen (header bar, panel bottom) in full-frame grey images.
   * Radon-style search over angle and offset on the vertical gradient. Returns { rollDeg, keystoneDeg, scaleRatio } or null.
   * scaleRatio = vertical scale on the right edge / left edge (1 = no keystone).
   */
  B.screenTilt = function (grays, w, h) {
    const peaks = [];
    for (const g0 of grays) {
      const g = B.blur(g0, w, h, 1.5), gy = new Float32Array(w * h);
      for (let y = 1; y < h - 1; y++) for (let x = 0; x < w; x++) gy[y * w + x] = g[(y + 1) * w + x] - g[(y - 1) * w + x];
      const angs = []; for (let a = -8; a <= 8.001; a += 0.25) angs.push(a); const best = []; // per angle: accumulate |gy| along the line, keep sign too
      const acc = angs.map((a) => { const tn = Math.tan((a * Math.PI) / 180), A = new Float32Array(h + 2 * w); const off = w; for (let x = 4; x < w - 4; x += 2) { const dy = tn * (x - w / 2); for (let y = 2; y < h - 2; y += 1) { const y0 = Math.round(y - dy); const k = y0 + off; if (k >= 0 && k < A.length) A[k] += gy[y * w + x]; } } return A; });
      // lines: strongest positive and negative step at any angle, then the pair (top edge, bottom edge) with the same near sign structure
      const cand = []; acc.forEach((A, ai) => { for (let k = 0; k < A.length; k++) { const y0 = k - w; if (y0 < 0 || y0 > h) continue; cand.push({ ai, y0, v: A[k] }); } });
      cand.sort((p, q) => Math.abs(q.v) - Math.abs(p.v)); const lines = [];
      const straight = (c) => { // a screen edge is a sharp step along most of the width; skull outlines and text are not
        const tn = Math.tan((angs[c.ai] * Math.PI) / 180), sg = Math.sign(c.v); let hit = 0, tot = 0;
        for (let x = 4; x < w - 4; x += 2) { const yc = Math.round(c.y0 + tn * (x - w / 2)); let mx = 0; for (let d = -2; d <= 2; d++) { const y = yc + d; if (y > 1 && y < h - 2) mx = Math.max(mx, sg * gy[y * w + x]); } tot++; if (mx > 14) hit++; }
        return hit / tot >= 0.75; };
      let tried = 0;
      for (const c of cand) { if (lines.length >= 2 || ++tried > 600) break; if (lines.every((l) => Math.abs(l.y0 - c.y0) > 0.2 * h) && straight(c)) lines.push(c); }
      if (lines.length === 2) peaks.push(lines.map((l) => ({ a: angs[l.ai], y0: l.y0, v: l.v })).sort((p, q) => p.y0 - q.y0));
    }
    if (peaks.length < 2) return null;
    const med = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
    const aTop = med(peaks.map((p) => p[0].a)), aBot = med(peaks.map((p) => p[1].a)), y0t = med(peaks.map((p) => p[0].y0)), y0b = med(peaks.map((p) => p[1].y0));
    const tt = Math.tan((aTop * Math.PI) / 180), tb = Math.tan((aBot * Math.PI) / 180), H0 = y0b + tb * (0 - w / 2) - (y0t + tt * (0 - w / 2)), H1 = y0b + tb * (w / 2) - (y0t + tt * (w / 2));
    if (!(H0 > 0.2 * h && H1 > 0.2 * h)) return null;
    return { rollDeg: (aTop + aBot) / 2, keystoneDeg: aBot - aTop, scaleRatio: H1 / H0, n: peaks.length };
  };

  /** Change between consecutive kept slices (mean abs difference of blurred, normalised thumbnails): a rough proxy for how far the viewer moved. */
  B.sliceChange = function (slices, w, h) {
    const T = slices.map((g) => { const k = 64, o = new Float32Array(k * k); for (let y = 0; y < k; y++) for (let x = 0; x < k; x++) o[y * k + x] = g[Math.min(h - 1, (((y + 0.5) * h) / k) | 0) * w + Math.min(w - 1, (((x + 0.5) * w) / k) | 0)]; const b = B.blur(o, k, k, 1.5); let m = 0, s2 = 0; for (let i = 0; i < b.length; i++) m += b[i]; m /= b.length; for (let i = 0; i < b.length; i++) s2 += (b[i] - m) * (b[i] - m); const sd = Math.sqrt(s2 / b.length) || 1; for (let i = 0; i < b.length; i++) b[i] = (b[i] - m) / sd; return b; });
    const d = []; for (let i = 0; i + 1 < T.length; i++) { let s = 0; for (let j = 0; j < T[i].length; j++) s += Math.abs(T[i][j] - T[i + 1][j]); d.push(s / T[i].length); } return d;
  };

  /**
   * How much could the volume change if the viewer scrolled unevenly? Equal spacing per kept frame (what a no-numbers video assumes) versus gaps
   * weighted by the change between neighbouring slices. On a real 2 mm scroll with known image numbers the equal-spacing volume was 25 % low and the
   * change-weighted one 13 % low, so this is reported as a sensitivity range, not applied.
   */
  B.scrollSensitivity = function (areasMm2, change, totalMm) {
    const n = areasMm2.length; if (n < 8 || change.length !== n - 1) return null;
    const vol = (gaps) => { let v = 0; for (let i = 0; i < n; i++) v += areasMm2[i] * (((i > 0 ? gaps[i - 1] : gaps[0]) + (i < n - 1 ? gaps[i] : gaps[n - 2])) / 2); return v / 1000; };
    const eq = new Array(n - 1).fill(totalMm / (n - 1)), s = change.reduce((a, b) => a + Math.max(b, 1e-3), 0), wt = change.map((c) => (totalMm * Math.max(c, 1e-3)) / s);
    const ve = vol(eq), vw = vol(wt); return { equal: ve, weighted: vw, spread: Math.abs(vw - ve) / Math.max(ve, vw, 1e-9) };
  };
  B.STD_THICKNESS = [0.5, 0.625, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 7, 8, 10];
  B.snapThickness = (v) => B.STD_THICKNESS.reduce((b, x) => (Math.abs(Math.log(x / v)) < Math.abs(Math.log(b / v)) ? x : b), B.STD_THICKNESS[0]);

  B.autoCropBox = function (gray, w, h) {
    const g = B.blur(gray, w, h, 1);
    const sorted = Float32Array.from(g).sort(); let thr = 235;
    const cnt = (t) => { let c = 0; for (let i = 0; i < g.length; i++) if (g[i] >= t) c++; return c; };
    if (cnt(thr) < 0.002 * g.length) thr = Math.max(120, sorted[Math.floor(0.992 * sorted.length)]);
    const m = new Uint8Array(g.length); for (let i = 0; i < g.length; i++) m[i] = g[i] >= thr ? 1 : 0;
    const L = B.labelVolume(m, w, h, 1);
    const full = { x0: 0, y0: 0, x1: 1, y1: 1, found: false };
    if (!L.count) return full;
    let best = 1; for (let i = 2; i <= L.count; i++) if (L.sizes[i] > L.sizes[best]) best = i;
    let x0 = w, y0 = h, x1 = 0, y1 = 0;
    for (let i = 0; i < g.length; i++) if (L.labels[i] === best) { const x = i % w, y = (i / w) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    if (bw * bh < 0.04 * w * h) return full;
    const side = Math.max(bw, bh) * 1.16, cx = (x0 + x1 + 1) / 2, cy = (y0 + y1 + 1) / 2;
    let a0 = cx - side / 2, b0 = cy - side / 2, a1 = cx + side / 2, b1 = cy + side / 2;
    if (a0 < 0) { a1 -= a0; a0 = 0; } if (b0 < 0) { b1 -= b0; b0 = 0; }
    if (a1 > w) { a0 -= a1 - w; a1 = w; } if (b1 > h) { b0 -= b1 - h; b1 = h; }
    return { x0: Math.max(0, a0) / w, y0: Math.max(0, b0) / h, x1: Math.min(w, a1) / w, y1: Math.min(h, b1) / h, found: true };
  };

  /* -------------------------------------------------- overlay-text parsing */

  const num = (s) => parseFloat(String(s).replace(',', '.'));
  const SIGN = { S: 1, R: 1, A: 1, H: 1, I: -1, L: -1, P: -1, F: -1 };

  /**
   * Parse the burned-in text of a CT viewer (from OCR). Returns whatever could be found:
   * { thicknessMm, locMm, win:{W,L}, imageNo, imageTotal, fovMm }.
   */
  B.parseOverlayText = function (text) {
    const t = String(text || '').replace(/[|]/g, ' ');
    const out = {};
    let m;
    if ((m = t.match(/\b(?:slice\s*)?(?:thickness|thk)\b\s*[:=]?\s*(\d+(?:[.,]\d+)?)/i))) out.thicknessMm = num(m[1]);
    else if ((m = t.match(/\bST\s*[:=]\s*(\d+(?:[.,]\d+)?)/))) out.thicknessMm = num(m[1]);
    else if ((m = t.match(/\bSL\s*[:=]?\s*(\d+(?:[.,]\d+)?)\s*(?:mm)?(?!\d)/))) out.thicknessMm = num(m[1]);
    if ((m = t.match(/\b(?:loc|location|pos)\b\.?\s*[:=]?\s*([SIRLAPHF])?\s*(-?\d+(?:[.,]\d+)?)/i))) {
      let v = num(m[2]); const sg = m[1] ? SIGN[m[1].toUpperCase()] : 1; out.locMm = v * (v < 0 ? 1 : sg);
    }
    if ((m = t.match(/\bW{1,2}\s*[:=]?\s*(\d{2,4})\s*[,;/ ]*\s*(?:W?L|C)\s*[:=]?\s*(-?\d{1,4})/i))) out.win = { W: num(m[1]), L: num(m[2]) };
    else if ((m = t.match(/\bC\s*[:=]?\s*(-?\d{1,4})\s*[,;/ ]*\s*W\s*[:=]?\s*(\d{2,4})/i))) out.win = { W: num(m[2]), L: num(m[1]) };
    if ((m = t.match(/\b(?:im|image|img)\s*[:=#]?\s*(\d+)\s*(?:\/|of)\s*(\d+)/i))) { out.imageNo = +m[1]; out.imageTotal = +m[2]; }
    if (out.imageNo == null && (m = t.match(/(?:^|[^A-Za-z])(?:I?m|Im|Image|Img)\s*[:=#]\s*(\d{1,4})\b/))) out.imageNo = +m[1]; // viewer corner label "Im:22" (the I is often clipped by a screen recording)
    if (out.thicknessMm == null && (m = t.match(/\b(?:AXIAL|AX|BRAIN|HEAD|ROUTINE)\b\D{0,14}?(\d+(?:[.,]\d+)?)\s*M{1,2}\b/i))) out.thicknessMm = num(m[1]); // series name e.g. "BRAIN AXIAL 2MM"
    if ((m = t.match(/\bfov\s*[:=]?\s*(\d+(?:[.,]\d+)?)/i))) out.fovMm = num(m[1]);
    if ((m = t.match(/(?:^|[^\d.,])(\d{2,4})\s*images?\b/i)) && +m[1] >= 10) out.seriesCount = +m[1]; // header "(81 of 81 images)" (OCR garbles the rest, but "81 Images)" survives): the series length, whatever image is shown
    return out;
  };

  /** Combine per-frame OCR results (ordered like the kept frames, with their frame indices). */
  B.combineOverlay = function (items) {
    const med = (a) => { a = a.filter((x) => isFinite(x)).sort((x, y) => x - y); return a.length ? a[a.length >> 1] : null; };
    const sc = items.map((o) => o.info.seriesCount).filter((x) => x > 0), scMode = sc.length >= 2 ? sc.slice().sort((a, b) => a - b)[sc.length >> 1] : null; // needs two agreeing reads
    const res = { thicknessMm: med(items.map((o) => o.info.thicknessMm)), win: null, spacingMm: null, frames: items.length, seriesCount: scMode && sc.filter((x) => x === scMode).length >= 2 ? scMode : null };
    const wins = items.map((o) => o.info.win).filter(Boolean);
    if (wins.length) res.win = { W: med(wins.map((x) => x.W)), L: med(wins.map((x) => x.L)) };
    // Slice locations vs frame index: median of all pairwise slopes, then re-median after dropping slopes far from it.
    // This tolerates an OCR digit error in one frame and a few dropped frames (effective spacing per kept frame).
    const withLoc = items.filter((o) => o.info.locMm != null).sort((a, b) => a.index - b.index), slopes = [];
    for (let i = 0; i < withLoc.length; i++) for (let j = i + 1; j < withLoc.length; j++) {
      const di = withLoc[j].index - withLoc[i].index; if (di > 0) slopes.push(Math.abs(withLoc[j].info.locMm - withLoc[i].info.locMm) / di);
    }
    if (slopes.length) { const m1 = med(slopes); res.spacingMm = med(slopes.filter((x) => x >= 0.6 * m1 && x <= 1.6 * m1)); }
    if (res.spacingMm != null && !(res.spacingMm > 0.05)) res.spacingMm = null;
    // Viewer image numbers vs frame index: images advanced per kept frame (a fast scroll skips images). × thickness = effective spacing.
    const withNo = items.filter((o) => o.info.imageNo != null).sort((a, b) => a.index - b.index), isl = [];
    for (let i = 0; i < withNo.length; i++) for (let j = i + 1; j < withNo.length; j++) {
      const di = withNo[j].index - withNo[i].index; if (di > 0) isl.push(Math.abs(withNo[j].info.imageNo - withNo[i].info.imageNo) / di);
    }
    if (isl.length) { const m1 = med(isl); res.imgPerFrame = med(isl.filter((x) => x >= 0.6 * m1 && x <= 1.6 * m1)); }
    if (res.spacingMm == null && res.thicknessMm && res.imgPerFrame >= 0.5 && res.imgPerFrame <= 20) { res.spacingMm = res.thicknessMm * res.imgPerFrame; res.fromImages = true; }
    return res;
  };

  return B;
});
