/*
 * BEHaVE — minimal offline DICOM reader for CT head series. No dependencies; runs in the browser (window.DICOM) and in Node.
 * Reads: explicit/implicit VR little endian (native pixel data) and RLE lossless. JPEG / JPEG-LS / JPEG 2000 / deflate are
 * recognised and reported as unsupported (export the series uncompressed). Only the tags needed for geometry and Hounsfield
 * conversion are read; patient name, ID and birth date are never read. Research prototype, not a medical device.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(); else root.DICOM = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const D = {};
  const LONG_VR = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'SV', 'UC', 'UN', 'UR', 'UT', 'UV']);
  // value representation of the tags we read (needed for implicit-VR files)
  const TAGS = {
    '00020010': 'UI', '00080008': 'CS', '00080060': 'CS', '0008103e': 'LO', '00180050': 'DS', '00180088': 'DS', '00181120': 'DS',
    '0020000e': 'UI', '00200011': 'IS', '00200013': 'IS', '00200032': 'DS', '00200037': 'DS', '00201041': 'DS',
    '00280002': 'US', '00280004': 'CS', '00280010': 'US', '00280011': 'US', '00280030': 'DS', '00280100': 'US', '00280101': 'US',
    '00280103': 'US', '00281050': 'DS', '00281051': 'DS', '00281052': 'DS', '00281053': 'DS', '00280120': 'US', '00101010': 'AS',
  };
  const SYNTAX = {
    '1.2.840.10008.1.2': ['implicit', 'Implicit VR Little Endian'], '1.2.840.10008.1.2.1': ['explicit', 'Explicit VR Little Endian'],
    '1.2.840.10008.1.2.5': ['rle', 'RLE Lossless'], '1.2.840.10008.1.2.2': [null, 'Explicit VR Big Endian'], '1.2.840.10008.1.2.1.99': [null, 'Deflated'],
  };
  const syntaxName = (uid) => (SYNTAX[uid] ? SYNTAX[uid][1] : /^1\.2\.840\.10008\.1\.2\.4\.(5\d|6\d|7\d)$/.test(uid) ? 'JPEG' : /^1\.2\.840\.10008\.1\.2\.4\.(8\d|9\d)/.test(uid) ? 'JPEG-LS / JPEG 2000' : uid);

  const str = (u8, a, b) => { let s = ''; for (let i = a; i < b; i++) s += String.fromCharCode(u8[i]); return s.replace(/[\0 ]+$/g, '').replace(/^ +/, ''); };
  const nums = (s) => s.split('\\').map((x) => parseFloat(x.trim())).filter((x) => isFinite(x));

  /** Parse one DICOM file. Returns { ok:true, ... } or { ok:false, reason, unsupported? }. */
  D.parse = function (buf, opts) {
    opts = opts || {}; const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf), dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), n = u8.length;
    let pos = 0, hasPre = false;
    if (n > 132 && str(u8, 128, 132) === 'DICM') { pos = 132; hasPre = true; }
    const out = { ok: false }, M = {};
    let ts = SYNTAX['1.2.840.10008.1.2.1'][0], tsUid = '', pix = null;

    /** read one element header at p; returns {g,e,vr,len,hdr,undef} */
    function head(p, explicit) {
      if (p + 8 > n) return null;
      const g = dv.getUint16(p, true), e = dv.getUint16(p + 2, true);
      if (g === 0xfffe) return { g, e, vr: '', len: dv.getUint32(p + 4, true), hdr: 8, undef: dv.getUint32(p + 4, true) === 0xffffffff };
      if (explicit) {
        const vr = String.fromCharCode(u8[p + 4], u8[p + 5]);
        if (LONG_VR.has(vr)) { if (p + 12 > n) return null; const l = dv.getUint32(p + 8, true); return { g, e, vr, len: l, hdr: 12, undef: l === 0xffffffff }; }
        return { g, e, vr, len: dv.getUint16(p + 6, true), hdr: 8, undef: false };
      }
      const l = dv.getUint32(p + 4, true), key = hex(g, e); return { g, e, vr: TAGS[key] || '', len: l, hdr: 8, undef: l === 0xffffffff };
    }
    const hex = (g, e) => ('0000' + g.toString(16)).slice(-4) + ('0000' + e.toString(16)).slice(-4);
    /** skip the content of an undefined-length sequence / item starting at p; returns the position after its delimiter */
    function skipUndef(p, explicit, isItem) {
      for (;;) {
        const h = head(p, explicit); if (!h) return n;
        if (h.g === 0xfffe && ((isItem && h.e === 0xe00d) || (!isItem && h.e === 0xe0dd))) return p + 8;
        if (h.g === 0xfffe && h.e === 0xe000) { p = h.undef ? skipUndef(p + 8, explicit, true) : p + 8 + h.len; continue; }
        if (h.undef) { p = skipUndef(p + h.hdr, explicit, false); continue; }
        p += h.hdr + h.len;
      }
    }
    // --- file meta (always explicit little endian)
    if (hasPre) {
      for (;;) {
        const h = head(pos, true); if (!h || h.g !== 2) break;
        if (h.e === 0x10) { tsUid = str(u8, pos + h.hdr, pos + h.hdr + h.len); }
        pos += h.hdr + h.len;
      }
      if (!SYNTAX[tsUid] && tsUid) return { ok: false, unsupported: true, reason: `compressed with ${syntaxName(tsUid)} (${tsUid})` };
      if (tsUid && SYNTAX[tsUid][0] === null) return { ok: false, unsupported: true, reason: `transfer syntax ${syntaxName(tsUid)} is not supported` };
      ts = tsUid ? SYNTAX[tsUid][0] : 'explicit';
    } else {
      // raw dataset without preamble: guess explicit/implicit from the first element
      const a = String.fromCharCode(u8[4] || 0, u8[5] || 0); ts = /^[A-Z]{2}$/.test(a) ? 'explicit' : 'implicit';
      if (n < 16 || dv.getUint16(0, true) > 0x7fe0) return { ok: false, reason: 'not a DICOM file' };
    }
    const explicit = ts !== 'implicit';
    let guard = 0;
    while (pos < n && guard++ < 20000) {
      const h = head(pos, explicit); if (!h) break;
      if (h.g === 0x7fe0 && h.e === 0x10) { pix = { off: pos + h.hdr, len: h.len, undef: h.undef }; break; }
      if (h.g === 0xfffe) { pos += 8; continue; }
      if (h.undef || h.vr === 'SQ') { pos = h.undef ? skipUndef(pos + h.hdr, explicit, false) : pos + h.hdr + h.len; continue; }
      const key = hex(h.g, h.e), vr = TAGS[key] ? (h.vr && h.vr !== 'UN' ? h.vr : TAGS[key]) : null, a = pos + h.hdr, b = a + h.len;
      if (vr && b <= n) {
        if (vr === 'US') M[key] = h.len >= 2 ? dv.getUint16(a, true) : null;
        else if (vr === 'SS') M[key] = dv.getInt16(a, true);
        else M[key] = str(u8, a, b);
      }
      pos = b;
    }
    const get = (g) => M[g], num = (g) => (get(g) != null ? nums(String(get(g)))[0] : undefined);
    out.rows = get('00280010'); out.cols = get('00280011'); out.bits = get('00280100') || 16; out.pixRep = get('00280103') || 0;
    out.photometric = get('00280004') || 'MONOCHROME2'; out.samples = get('00280002') || 1;
    if (!out.rows || !out.cols) return { ok: false, reason: 'no image rows/columns (not an image file)' };
    if (!pix) return { ok: false, reason: 'no pixel data' };
    if (out.samples !== 1) return { ok: false, unsupported: true, reason: 'colour images are not supported' };
    if (out.bits !== 16 && out.bits !== 8) return { ok: false, unsupported: true, reason: out.bits + '-bit pixels are not supported' };
    const ps = nums(String(get('00280030') || '')); out.pxRow = ps[0]; out.pxCol = ps[1] != null ? ps[1] : ps[0];
    out.slope = num('00281053') != null ? num('00281053') : 1; out.intercept = num('00281052') != null ? num('00281052') : 0;
    out.wc = num('00281050'); out.ww = num('00281051');
    out.thickness = num('00180050'); out.spacingBetween = num('00180088'); out.sliceLocation = num('00201041');
    out.ipp = nums(String(get('00200032') || '')); out.iop = nums(String(get('00200037') || ''));
    out.instance = num('00200013'); out.modality = get('00080060') || ''; out.desc = get('0008103e') || ''; out.seriesUid = get('0020000e') || '';
    out.imageType = get('00080008') || ''; out.padding = get('00280120');
    const am = /^(\d+)\s*([DWMY])/.exec(get('00101010') || ''); out.ageYears = am ? Math.round(+am[1] / ({ D: 365, W: 52, M: 12, Y: 1 }[am[2]])) : undefined;
    if (opts.headerOnly) { out.ok = true; return out; }
    // --- pixels
    const N = out.rows * out.cols, bytes = out.bits / 8;
    let raw;
    if (ts === 'rle') {
      if (!pix.undef) return { ok: false, reason: 'RLE data not encapsulated' };
      let p = pix.off; const bot = head(p, explicit); if (!bot || bot.e !== 0xe000) return { ok: false, reason: 'bad RLE offset table' }; p += 8 + bot.len;
      const it = head(p, explicit); if (!it || it.e !== 0xe000) return { ok: false, reason: 'bad RLE fragment' }; p += 8; // first fragment = one frame (single fragment per frame assumed)
      const nSeg = dv.getUint32(p, true), offs = []; for (let i = 0; i < nSeg; i++) offs.push(dv.getUint32(p + 4 + 4 * i, true));
      if (nSeg !== bytes) return { ok: false, reason: 'unexpected RLE segment count' };
      raw = new Uint8Array(N * bytes);
      for (let s = 0; s < nSeg; s++) {
        let q = p + offs[s], o = 0; const end = s + 1 < nSeg ? p + offs[s + 1] : p + it.len, plane = bytes - 1 - s; // segment 0 = most significant byte
        while (o < N && q < end) {
          const c = (u8[q++] << 24) >> 24;
          if (c >= 0) { for (let k = 0; k <= c && o < N; k++) raw[(o++) * bytes + plane] = u8[q++]; } else if (c !== -128) { const v = u8[q++]; for (let k = 0; k < 1 - c && o < N; k++) raw[(o++) * bytes + plane] = v; }
        }
      }
    } else {
      if (pix.undef) return { ok: false, unsupported: true, reason: 'compressed pixel data' };
      if (pix.off + N * bytes > n) return { ok: false, reason: 'pixel data truncated' };
      raw = u8.subarray(pix.off, pix.off + N * bytes);
    }
    let px;
    if (bytes === 1) { px = new Int16Array(N); for (let i = 0; i < N; i++) px[i] = out.pixRep ? (raw[i] << 24) >> 24 : raw[i]; }
    else { px = new Int16Array(N); const d2 = new DataView(raw.buffer, raw.byteOffset, raw.byteLength); for (let i = 0; i < N; i++) px[i] = out.pixRep ? d2.getInt16(2 * i, true) : Math.min(32767, d2.getUint16(2 * i, true)); }
    out.pixels = px; out.ok = true; return out;
  };

  /** Hounsfield units of a parsed slice (Float32Array). MONOCHROME1 is inverted. */
  D.toHU = function (s) {
    const N = s.pixels.length, hu = new Float32Array(N), inv = s.photometric === 'MONOCHROME1';
    for (let i = 0; i < N; i++) { const v = inv ? -s.pixels[i] : s.pixels[i]; hu[i] = v * s.slope + s.intercept; }
    return hu;
  };
  /** 8-bit grey of a window (same mapping as BEHaVE.grayToHu: grey 0 = L - W/2, grey 255 = L + W/2). */
  D.toGray = function (hu, W, L) {
    const g = new Uint8ClampedArray(hu.length), lo = L - W / 2, k = 255 / W;
    for (let i = 0; i < hu.length; i++) g[i] = Math.round((hu[i] - lo) * k);
    return g;
  };

  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const median = (a) => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };

  /**
   * Choose the head CT series among parsed header objects (items: {meta, ref}) and order it along the slice normal.
   * Returns { items (sorted), z (mm along the normal), pitch, thickness, pxMm, warnings, desc, nSeries } or { error }.
   */
  D.pickSeries = function (items) {
    const ok = items.filter((it) => it.meta && it.meta.ok && (!it.meta.modality || it.meta.modality === 'CT' || it.meta.modality === 'OT'));
    if (!ok.length) return { error: 'no CT image files were found among the selected files' };
    const groups = new Map(); for (const it of ok) { const k = (it.meta.seriesUid || 'none') + '|' + it.meta.rows + 'x' + it.meta.cols; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(it); }
    const score = (g) => {
      const m = g[0].meta, desc = (m.desc || '') + ' ' + (m.imageType || ''); let sc = g.length;
      if (/localizer|scout|topogram|dose|report|screen|patient protocol|summary/i.test(desc)) sc *= 0.01;
      if (/bone|lung|angio|cta|mip|coronal|sagittal|3d|vrt|perfusion/i.test(desc)) sc *= 0.3;
      if (/brain|head|axial|cerebr|ich|soft/i.test(desc)) sc *= 1.5;
      const n = m.iop && m.iop.length === 6 ? cross(m.iop.slice(0, 3), m.iop.slice(3)) : null; if (n && Math.abs(n[2]) < 0.7) sc *= 0.1; // not axial
      if (m.thickness > 6) sc *= 0.5; if (g.length < 8) sc *= 0.2; return sc;
    };
    const ranked = [...groups.values()].map((g) => ({ g, sc: score(g) })).sort((a, b) => b.sc - a.sc), g = ranked[0].g, m0 = g[0].meta, warnings = [];
    if (g.length < 4) return { error: `only ${g.length} slice(s) in the best series — select the whole series` };
    const nrm = m0.iop && m0.iop.length === 6 ? cross(m0.iop.slice(0, 3), m0.iop.slice(3)) : [0, 0, 1];
    const zOf = (m) => (m.ipp && m.ipp.length === 3 ? m.ipp[0] * nrm[0] + m.ipp[1] * nrm[1] + m.ipp[2] * nrm[2] : m.sliceLocation != null ? m.sliceLocation : m.instance);
    let have = g.every((it) => isFinite(zOf(it.meta)));
    const list = g.map((it, i) => ({ it, z: have ? zOf(it.meta) : (it.meta.instance != null ? it.meta.instance : i) })).sort((a, b) => a.z - b.z);
    if (!have) warnings.push('slice positions are missing: the order and spacing come from instance numbers and the slice thickness');
    const uniq = []; for (const e of list) { if (!uniq.length || Math.abs(e.z - uniq[uniq.length - 1].z) > 0.05) uniq.push(e); }
    if (uniq.length < list.length) warnings.push(`${list.length - uniq.length} duplicate slice position(s) ignored`);
    const z = uniq.map((e) => e.z), gaps = z.slice(1).map((v, i) => v - z[i]);
    let pitch = median(gaps); if (!have || !(pitch > 0)) pitch = g[0].meta.spacingBetween || g[0].meta.thickness || 5;
    if (have && gaps.some((x) => Math.abs(x - pitch) > 0.15 * pitch)) warnings.push('slice spacing is uneven (gaps of ' + Math.min(...gaps).toFixed(2) + '–' + Math.max(...gaps).toFixed(2) + ' mm): per-slice spans are used');
    if (nrm && Math.abs(nrm[2]) < 0.95) warnings.push('the series is tilted relative to the scanner axis: it is treated as axial, and the volume is slightly approximate');
    if (m0.pxRow && m0.pxCol && Math.abs(m0.pxRow - m0.pxCol) > 0.02 * m0.pxRow) warnings.push('non-square pixels: the mean pixel size is used');
    const px = (m0.pxRow + m0.pxCol) / 2;
    return { items: uniq.map((e) => e.it), z, pitch, thickness: m0.thickness || null, pxMm: px > 0 ? px : null, warnings, desc: m0.desc || '', nSeries: groups.size, rows: m0.rows, cols: m0.cols, ageYears: m0.ageYears,
      wc: m0.wc, ww: m0.ww, reversed: false };
  };

  /** Spans (mm each slice stands for) from slice positions: half the gap on each side. */
  D.spans = function (z) {
    const n = z.length, s = new Array(n);
    for (let i = 0; i < n; i++) { const a = i > 0 ? z[i] - z[i - 1] : z[1] - z[0], b = i < n - 1 ? z[i + 1] - z[i] : z[n - 1] - z[n - 2]; s[i] = (a + b) / 2; }
    return s;
  };

  /**
   * Bounding box of the skull from bone voxels (HU > 300) on slices in the middle of the series, as fractions of the image.
   * hus: array of Float32Array (HU) for ~7 slices, rows, cols. The largest bone component is taken, so the table and head holder are mostly excluded.
   */
  D.headBox = function (hus, rows, cols) {
    const k = Math.max(1, Math.round(Math.max(rows, cols) / 128)), w = Math.ceil(cols / k), h = Math.ceil(rows / k), m = new Uint8Array(w * h);
    for (const hu of hus) for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) if (hu[y * cols + x] > 300) m[((y / k) | 0) * w + ((x / k) | 0)] = 1;
    const lab = new Int32Array(w * h); let best = null, id = 0;
    for (let i = 0; i < w * h; i++) {
      if (!m[i] || lab[i]) continue; id++; const st = [i]; lab[i] = id; let cnt = 0, x0 = w, y0 = h, x1 = 0, y1 = 0;
      while (st.length) { const p = st.pop(), x = p % w, y = (p / w) | 0; cnt++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (const q of [p - 1, p + 1, p - w, p + w]) { if (q < 0 || q >= w * h || !m[q] || lab[q]) continue; if ((q === p - 1 && x === 0) || (q === p + 1 && x === w - 1)) continue; lab[q] = id; st.push(q); } }
      if (!best || cnt > best.cnt) best = { cnt, x0, y0, x1, y1 };
    }
    if (!best || best.cnt < 30) return null;
    const padX = 0.06 * (best.x1 - best.x0 + 1), padY = 0.06 * (best.y1 - best.y0 + 1);
    const cl = (v) => Math.max(0, Math.min(1, v));
    return { x0: cl((best.x0 - padX) / w), x1: cl((best.x1 + 1 + padX) / w), y0: cl((best.y0 - padY) / h), y1: cl((best.y1 + 1 + padY) / h) };
  };

  D.explain = (reason) => `This DICOM series cannot be read here: ${reason}. Export or convert it as uncompressed (Explicit VR Little Endian) or RLE DICOM, then load it again.`;
  return D;
});
