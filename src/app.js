/* BEHaVE UI — glue between the browser (video / camera / images / canvas) and BEHaVE core. Everything is local. */
(() => {
  'use strict';
  const B = window.BEHaVE;
  const $ = (id) => document.getElementById(id);
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const MAXW = 256; // working grid: longest side of the cropped image

  const S = {
    src: null,            // {type:'video'|'images'|'live', name, files?}
    full: { w: 0, h: 0 }, // size of the source frames
    crop: { x0: 0, y0: 0, x1: 1, y1: 1 },
    preview: null,        // canvas with the frame shown in the crop box
    W: 0, H: 0,
    frames: [],           // {t, gray, fileIndex?}
    mode: 'auto',
    stack: null, intra: null, seg: null, sel: new Set(), masks: null, meas: null, sens: null, geo: null,
    z: 0, tool: null, rulerPts: [], ocrInfo: null, ocrWorker: null,
  };
  window.__BEHAVE__ = S; // handy for tests / debugging

  function toast(msg, ms = 3200) {
    const d = document.createElement('div'); d.className = 'toast'; d.textContent = msg; document.body.appendChild(d);
    setTimeout(() => d.remove(), ms);
  }
  const fmt = (v, d = 1) => (v == null || !isFinite(v) ? '–' : v.toFixed(d));
  const unlock = (...ids) => ids.forEach((i) => $(i).classList.remove('locked'));

  /* ------------------------------------------------------------ video helpers */
  const once = (el, ev, ms = 8000) => new Promise((res, rej) => {
    const to = setTimeout(() => { el.removeEventListener(ev, h); rej(new Error('timeout waiting for ' + ev)); }, ms);
    const h = () => { clearTimeout(to); el.removeEventListener(ev, h); res(); };
    el.addEventListener(ev, h);
  });
  async function seek(v, t) {
    if (Math.abs(v.currentTime - t) < 1e-3 && v.readyState >= 2) return;
    const p = once(v, 'seeked', 6000).catch(() => {});
    v.currentTime = Math.max(0, Math.min(v.duration - 0.001, t));
    await p;
  }
  function fullCanvas(el, sw, sh, maxW) {
    const k = Math.min(1, maxW / sw), c = document.createElement('canvas');
    c.width = Math.round(sw * k); c.height = Math.round(sh * k);
    c.getContext('2d').drawImage(el, 0, 0, c.width, c.height);
    return c;
  }
  const srcSize = (el) => (el.videoWidth ? [el.videoWidth, el.videoHeight] : [el.width, el.height]);

  /**
   * Sample a video by letting it play (muted, 2×) and grabbing a frame whenever playback passes each target time.
   * Much more reliable on phones than frame-by-frame seeking (iOS/Android often never fire `seeked`).
   */
  /** Camera frame rate of the loaded video, measured from the frame timestamps the browser reports during a short muted playback. */
  async function detectFps(v) {
    if (!('requestVideoFrameCallback' in v)) return null;
    const ts = []; let stop = false;
    const cb = (now, meta) => { if (typeof meta.mediaTime === 'number' && (!ts.length || meta.mediaTime > ts[ts.length - 1])) ts.push(meta.mediaTime); if (!stop && ts.length < 40) v.requestVideoFrameCallback(cb); };
    const keep = { t: v.currentTime, m: v.muted, r: v.playbackRate };
    try { v.muted = true; v.playbackRate = 1; v.currentTime = 0; v.requestVideoFrameCallback(cb); await v.play(); } catch (e) { return null; }
    const t0 = performance.now(); while (ts.length < 40 && performance.now() - t0 < 2500 && !v.ended) await new Promise((r) => setTimeout(r, 50));
    stop = true; v.pause(); try { v.currentTime = keep.t; v.muted = keep.m; v.playbackRate = keep.r; } catch (e) { /* ignore */ }
    const d = []; for (let i = 1; i < ts.length; i++) d.push(ts[i] - ts[i - 1]); if (d.length < 5) return null;
    d.sort((a, b) => a - b); const fps = 1 / d[Math.floor(d.length / 2)];
    const std = [15, 24, 25, 30, 48, 50, 60]; const near = std.find((x) => Math.abs(fps - x) / x < 0.04);
    return near || Math.round(fps);
  }
  async function playSample(v, times, onSample, onProgress) {
    S.cancel = false; v.pause(); v.muted = true; v.playbackRate = v.duration > 60 ? 2 : 1; // normal speed unless the video is long: fewer skipped frames
    try { v.currentTime = 0; } catch (e) { /* ignore */ }
    await new Promise((r) => setTimeout(r, 150));
    let i = 0, lastT = -1, lastMove = performance.now();
    try { await v.play(); } catch (e) { throw new Error('the browser would not play the video (' + e.message + ')'); }
    await new Promise((resolve, reject) => {
      const step = () => {
        if (S.cancel) { cleanup(); return reject(new Error('cancelled')); }
        const t = v.currentTime;
        if (t !== lastT) { lastT = t; lastMove = performance.now(); }
        else if (performance.now() - lastMove > 8000) { cleanup(); return reject(new Error('video playback stalled')); }
        while (i < times.length && t >= times[i]) { onSample(times[i], i); i++; if (onProgress) onProgress(i / times.length); }
        if (i >= times.length || v.ended) { cleanup(); return resolve(); }
        schedule();
      };
      const schedule = () => ('requestVideoFrameCallback' in v ? v.requestVideoFrameCallback(() => step()) : setTimeout(step, 30));
      // requestVideoFrameCallback does not fire while paused/stalled, so a timer backs it up
      const watchdog = setInterval(() => { if (v.paused && !v.ended && i < times.length) v.play().catch(() => {}); }, 1000);
      const poll = setInterval(step, 250);
      const cleanup = () => { clearInterval(watchdog); clearInterval(poll); v.pause(); };
      schedule();
    });
  }

  function computeWork() {
    const cw = (S.crop.x1 - S.crop.x0) * S.full.w, ch = (S.crop.y1 - S.crop.y0) * S.full.h, k = MAXW / Math.max(cw, ch);
    S.W = Math.max(32, Math.round(cw * k)); S.H = Math.max(32, Math.round(ch * k));
  }
  /** Draw the crop region of a video/image/bitmap into the working grid and return 8-bit grey. */
  function grabGray(el) {
    const [sw, sh] = srcSize(el), c = $('work'), ctx = c.getContext('2d', { willReadFrequently: true });
    c.width = S.W; c.height = S.H; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(el, S.crop.x0 * sw, S.crop.y0 * sh, (S.crop.x1 - S.crop.x0) * sw, (S.crop.y1 - S.crop.y0) * sh, 0, 0, S.W, S.H);
    return B.rgbaToGray(ctx.getImageData(0, 0, S.W, S.H).data, S.W * S.H);
  }
  const naturalSort = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });

  /* ------------------------------------------------------------------- inputs */
  /** Phones decode no frame until the video has played once. Play for a moment, then pause. */
  async function prime(v) { try { v.muted = true; await v.play(); await sleep(350); v.pause(); } catch (e) { /* the sampler reports real problems later */ } }
  async function loadVideo(file) {
    stopLive();
    const v = $('video'); if (v.dataset.url) URL.revokeObjectURL(v.dataset.url);
    v.dataset.url = URL.createObjectURL(file); v.srcObject = null; v.src = v.dataset.url; v.muted = true;
    $('videoWrap').hidden = false; $('liveRow').hidden = true;
    try {
      await once(v, 'loadedmetadata', 15000);
      if (!isFinite(v.duration)) { v.currentTime = 1e7; await once(v, 'durationchange', 4000).catch(() => {}); await once(v, 'seeked', 4000).catch(() => {}); v.currentTime = 0; }
      await prime(v); await seek(v, v.duration * 0.5); await sleep(250);
    } catch (e) { toast('Could not read this video (' + e.message + '). Try an MP4 (H.264) or WebM file.'); return; }
    S.src = { type: 'video', name: file.name }; S.full = { w: v.videoWidth, h: v.videoHeight };
    $('srcInfo').textContent = `${file.name} — ${v.videoWidth}×${v.videoHeight}, ${v.duration.toFixed(1)} s`;
    S.preview = fullCanvas(v, v.videoWidth, v.videoHeight, 960);
    afterSource();
  }
  async function loadImages(files) {
    files = [...files].sort(naturalSort); if (!files.length) return;
    stopLive(); $('videoWrap').hidden = true;
    const bm = await createImageBitmap(files[0]);
    S.src = { type: 'images', name: files.length + ' images', files }; S.full = { w: bm.width, h: bm.height };
    S.preview = fullCanvas(bm, bm.width, bm.height, 960); bm.close();
    $('srcInfo').textContent = `${files.length} image(s), ${S.full.w}×${S.full.h} — used in file-name order, one image per slice.`;
    afterSource();
  }
  /** DICOM series: real pixel size, slice positions and Hounsfield units. Rendered to the brain window (W80/L40) and fed to the same pipeline. */
  async function loadDicom(fileList) {
    const files = [...fileList]; if (!files.length) return; const DC = window.DICOM;
    stopLive(); $('videoWrap').hidden = true; $('srcInfo').textContent = `Reading ${files.length} file(s)…`;
    const items = []; let unsupported = null, skipped = 0;
    for (let i = 0; i < files.length; i++) {
      try { const meta = DC.parse(await files[i].arrayBuffer(), { headerOnly: true }); if (meta.ok) items.push({ file: files[i], meta }); else if (meta.unsupported) unsupported = unsupported || meta.reason; else skipped++; } catch (e) { skipped++; }
      if (i % 25 === 24) { $('srcInfo').textContent = `Reading ${i + 1}/${files.length}…`; await tick(); }
    }
    const sel = DC.pickSeries(items);
    if (sel.error) { const m = !items.length && unsupported ? DC.explain(unsupported) : 'No usable head CT series: ' + sel.error + '.'; $('srcInfo').textContent = m; toast(m); return; }
    // head box from bone on slices through the middle of the series
    const n = sel.items.length, mid = [0.3, 0.4, 0.5, 0.6, 0.7].map((f) => Math.min(n - 1, Math.round(f * (n - 1)))), hus = [];
    for (const k of [...new Set(mid)]) { const s0 = DC.parse(await sel.items[k].file.arrayBuffer()); if (!s0.ok) { toast('Could not decode the pixel data: ' + s0.reason); return; } hus.push(DC.toHU(s0)); }
    const box = DC.headBox(hus, sel.rows, sel.cols) || { x0: 0, y0: 0, x1: 1, y1: 1 };
    const cv = document.createElement('canvas'); cv.width = sel.cols; cv.height = sel.rows; const g0 = DC.toGray(hus[hus.length >> 1], 80, 40), id = cv.getContext('2d').createImageData(sel.cols, sel.rows);
    for (let i = 0; i < g0.length; i++) { id.data[4 * i] = id.data[4 * i + 1] = id.data[4 * i + 2] = g0[i]; id.data[4 * i + 3] = 255; } cv.getContext('2d').putImageData(id, 0, 0);
    S.src = { type: 'dicom', name: `DICOM series, ${n} slices`, files: sel.items.map((it) => it.file) }; S.full = { w: sel.cols, h: sel.rows };
    S.dcm = { z: sel.z, pitch: sel.pitch, thickness: sel.thickness, pxMm: sel.pxMm, spans: DC.spans(sel.z), cols: sel.cols, rows: sel.rows, crop: box, desc: sel.desc };
    S.preview = fullCanvas(cv, sel.cols, sel.rows, 960);
    const typed = S.userThick > 0 && sel.thickness && Math.abs(S.userThick - sel.thickness) > 0.01 ? ` The thickness you typed (${S.userThick} mm) is ignored: the DICOM header says ${fmt(sel.thickness, 2)} mm.` : '';
    afterSource(); S.crop = Object.assign({}, box); syncSliders(); drawCrop();
    S.thickness = sel.thickness || sel.pitch; S.thickSrc = 'DICOM header'; S.pitch = sel.pitch; S.pitchSrc = 'DICOM slice positions'; S.useSpans = true; $('gSpacing').value = fmt(sel.pitch, 2);
    if (sel.ageYears > 0 && !$('ichAge').value) $('ichAge').value = sel.ageYears;
    $('srcInfo').textContent = `DICOM${sel.desc ? ' “' + sel.desc + '”' : ''}: ${n} slices, ${sel.cols}×${sel.rows}, thickness ${sel.thickness ? fmt(sel.thickness, 2) : '?'} mm, slice spacing ${fmt(sel.pitch, 2)} mm, pixel ${sel.pxMm ? fmt(sel.pxMm, 3) : '?'} mm.` +
      (sel.nSeries > 1 ? ` ${sel.nSeries - 1} other series in the selection were ignored.` : '') + (skipped ? ` ${skipped} non-DICOM file(s) skipped.` : '') + (sel.warnings.length ? ' Note: ' + sel.warnings.join('; ') + '.' : '') + typed;
  }
  async function extractDicom() {
    const d = S.dcm, files = S.src.files, DC = window.DICOM, cv = document.createElement('canvas'); cv.width = d.cols; cv.height = d.rows;
    const cx = cv.getContext('2d', { willReadFrequently: true }), id = cx.createImageData(d.cols, d.rows);
    $('gW').value = 80; $('gL').value = 40;
    for (let i = 0; i < files.length; i++) {
      if (S.cancel) throw new Error('cancelled');
      const s = DC.parse(await files[i].arrayBuffer()); if (!s.ok) throw new Error('slice ' + (i + 1) + ': ' + s.reason);
      const g = DC.toGray(DC.toHU(s), 80, 40); for (let k = 0; k < g.length; k++) { id.data[4 * k] = id.data[4 * k + 1] = id.data[4 * k + 2] = g[k]; id.data[4 * k + 3] = 255; }
      cx.putImageData(id, 0, 0); S.frames.push({ t: i, fileIndex: i, gray: grabGray(cv), imgNo: (d.z[i] - d.z[0]) / d.pitch });
      progress((i + 1) / files.length, `DICOM slice ${i + 1}/${files.length}`); if (i % 4 === 3) await tick();
    }
    S.imgInfo = { read: files.length, dropped: 0, interpolated: 0, merged: 0, dicom: true };
    S.thickness = d.thickness || d.pitch; S.thickSrc = 'DICOM header'; S.pitch = d.pitch; S.pitchSrc = 'DICOM slice positions'; S.useSpans = true; $('gSpacing').value = fmt(d.pitch, 2);
  }
  let liveStream = null;
  async function startLive() {
    try {
      liveStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 } }, audio: false });
    } catch (e) { toast('Camera not available: ' + e.message); return; }
    const v = $('video'); v.srcObject = liveStream; v.controls = false; v.muted = true; await v.play();
    $('videoWrap').hidden = false; $('liveRow').hidden = false;
    S.src = { type: 'live', name: 'live camera' };
    await once(v, 'loadeddata', 4000).catch(() => {});
    S.full = { w: v.videoWidth, h: v.videoHeight }; S.preview = fullCanvas(v, v.videoWidth, v.videoHeight, 960);
    $('srcInfo').textContent = `Live camera ${v.videoWidth}×${v.videoHeight}. Frame the CT image, scroll the study and tap “Capture this slice” on each slice (manual mode).`;
    S.frames = []; setMode('manual'); afterSource(true);
  }
  function stopLive() {
    if (liveStream) { liveStream.getTracks().forEach((t) => t.stop()); liveStream = null; }
    const v = $('video'); v.controls = true; if (v.srcObject) v.srcObject = null; $('liveRow').hidden = true;
  }
  function afterSource(keepFrames) {
    S.thickness = S.pitch = S.thickSrc = S.pitchSrc = null; S.useSpans = false; S.imgInfo = null; // new recording: forget the previous one's geometry
    if (S.userThick > 0) { S.thickness = S.userThick; S.thickSrc = 'entered by you'; $('gSpacing').value = S.userThick; } // a thickness typed in step 1 applies to every recording until cleared
    if (!keepFrames) { S.frames = []; resetResults(); }
    unlock('s2'); $('btnDefault').disabled = false;
    S.crop = { x0: 0, y0: 0, x1: 1, y1: 1 };
    autoCrop(true);
    $('s2').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  function resetResults() {
    S.stack = S.intra = S.seg = S.masks = S.meas = S.sens = null; S.sel = new Set(); S.edit = { add: {}, del: {} }; S.undo = []; renderStrip(); $('result').innerHTML = '';
    ['s3', 's4', 's5'].forEach((i) => $(i).classList.add('locked'));
  }

  /* --------------------------------------------------------------------- crop */
  function drawCrop() {
    const c = $('cropCanvas'), p = S.preview; if (!p) return;
    if (c.width !== p.width || c.height !== p.height) { c.width = p.width; c.height = p.height; }
    c.getContext('2d').drawImage(p, 0, 0); placeFrame();
  }
  function placeFrame() {
    const f = $('cropFrame'), { x0, y0, x1, y1 } = S.crop;
    f.style.left = x0 * 100 + '%'; f.style.top = y0 * 100 + '%'; f.style.width = (x1 - x0) * 100 + '%'; f.style.height = (y1 - y0) * 100 + '%';
  }
  /** Drag the green frame to move it, drag a corner dot to resize. Touching outside the frame still scrolls the page. */
  function initCropDrag() {
    const frame = $('cropFrame'), wrap = $('cropWrap'), clamp = (v, a, b) => Math.max(a, Math.min(b, v)); let d = null;
    frame.addEventListener('pointerdown', (e) => {
      const r = wrap.getBoundingClientRect(); d = { h: e.target.dataset.h || 'move', x: e.clientX, y: e.clientY, w: r.width, hh: r.height, c: Object.assign({}, S.crop) };
      frame.setPointerCapture(e.pointerId); e.preventDefault();
    });
    frame.addEventListener('pointermove', (e) => {
      if (!d) return; const dx = (e.clientX - d.x) / d.w, dy = (e.clientY - d.y) / d.hh, c = Object.assign({}, d.c), MIN = 0.1;
      if (d.h === 'move') { const w = c.x1 - c.x0, h = c.y1 - c.y0; c.x0 = clamp(d.c.x0 + dx, 0, 1 - w); c.y0 = clamp(d.c.y0 + dy, 0, 1 - h); c.x1 = c.x0 + w; c.y1 = c.y0 + h; }
      else {
        if (d.h.includes('l')) c.x0 = clamp(d.c.x0 + dx, 0, d.c.x1 - MIN); if (d.h.includes('r')) c.x1 = clamp(d.c.x1 + dx, d.c.x0 + MIN, 1);
        if (d.h.includes('t')) c.y0 = clamp(d.c.y0 + dy, 0, d.c.y1 - MIN); if (d.h.includes('b')) c.y1 = clamp(d.c.y1 + dy, d.c.y0 + MIN, 1);
      }
      S.cropTouched = Date.now(); S.crop = c; placeFrame(); syncSliders();
    });
    const end = () => { d = null; }; frame.addEventListener('pointerup', end); frame.addEventListener('pointercancel', end);
  }
  function syncSliders() { $('cropL').value = S.crop.x0 * 100; $('cropR').value = S.crop.x1 * 100; $('cropT').value = S.crop.y0 * 100; $('cropB').value = S.crop.y1 * 100; }
  /** Locate the head by looking at several frames spread through the video (or several images), not just one: robust to blur, glare and skull-base slices. */
  async function cropSamples() {
    const grab = (el, sw, sh) => { const k = Math.min(1, 480 / sw), c = document.createElement('canvas'); c.width = Math.round(sw * k); c.height = Math.round(sh * k); const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(el, 0, 0, c.width, c.height); return { w: c.width, h: c.height, g: B.rgbaToGray(x.getImageData(0, 0, c.width, c.height).data, c.width * c.height) }; };
    const out = [];
    if (S.src && S.src.type === 'video') {
      const v0 = $('video'), v = document.createElement('video'); // a private copy, so sampling never moves the video the user is looking at or capturing from
      v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = v0.currentSrc || v0.src;
      try {
        await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error('crop video load')); setTimeout(() => rej(new Error('crop video timeout')), 8000); });
        for (const f of [0.05, 0.12, 0.2, 0.28, 0.36, 0.44, 0.52, 0.6, 0.68, 0.76, 0.84, 0.92]) { await seek(v, v.duration * f); await sleep(40); out.push(grab(v, v.videoWidth, v.videoHeight)); }
      } catch (e) { console.warn('crop sampling', e); }
      v.removeAttribute('src'); v.load();
    } else if (S.src && S.src.type === 'images' && S.src.files.length > 1) {
      const n = S.src.files.length, ids = [...new Set(Array.from({ length: Math.min(8, n) }, (_, k) => Math.round((k * (n - 1)) / Math.max(1, Math.min(8, n) - 1))))];
      for (const i of ids) { try { const bm = await createImageBitmap(S.src.files[i]); out.push(grab(bm, bm.width, bm.height)); bm.close(); } catch (e) { /* ignore */ } }
    }
    return out;
  }
  async function autoCrop(silent) {
    const p = S.preview; if (!p) return;
    if (S.src && S.src.type === 'dicom' && S.dcm) { if (!(silent && S.cropTouched)) { S.crop = Object.assign({}, S.dcm.crop); syncSliders(); drawCrop(); } return; } // DICOM: the skull box comes from the bone voxels
    const gen = S.cropGen = (S.cropGen || 0) + 1; // a newer request (new recording) supersedes any search still running
    const mine = S.cropBusy = (async () => {
      let box = null; const t0 = Date.now();
      try {
        const smp = (await cropSamples()).filter((s, _, arr) => s.w === arr[0].w && s.h === arr[0].h);
        if (smp.length >= 3) box = B.autoCropMulti(smp.map((s) => s.g), smp[0].w, smp[0].h);
        if (smp.length >= 3 && S.src && S.src.type === 'video') { try { S.tilt = B.screenTilt([3, 5, 7, 9].filter((i) => i < smp.length).map((i) => smp[i].g), smp[0].w, smp[0].h); } catch (e) { S.tilt = null; } } else S.tilt = null;
      } catch (e) { console.warn(e); }
      if (!box || !box.found) {
        const k = Math.min(1, 320 / p.width), c = document.createElement('canvas'); c.width = Math.round(p.width * k); c.height = Math.round(p.height * k);
        const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(p, 0, 0, c.width, c.height);
        box = B.autoCropBox(B.rgbaToGray(x.getImageData(0, 0, c.width, c.height).data, c.width * c.height), c.width, c.height);
      }
      if (gen !== S.cropGen) return; // stale: belongs to a previous recording
      if (silent && S.cropTouched > t0) return; // the user adjusted the frame while it was being searched: keep their box
      S.crop = { x0: box.x0, y0: box.y0, x1: box.x1, y1: box.y1 };
      syncSliders(); drawCrop();
      if (!silent) toast(box.found ? 'CT image located — adjust the sliders if needed.' : 'Could not find the skull automatically; using the full frame.');
    })();
    try { await mine; } finally { if (S.cropBusy === mine) S.cropBusy = null; }
  }
  function onCropSlider() {
    S.cropTouched = Date.now();
    const L = +$('cropL').value / 100, R = +$('cropR').value / 100, T = +$('cropT').value / 100, Bm = +$('cropB').value / 100;
    S.crop = { x0: Math.min(L, R - 0.1), x1: Math.max(R, L + 0.1), y0: Math.min(T, Bm - 0.1), y1: Math.max(Bm, T + 0.1) };
    drawCrop();
  }

  /* --------------------------------------------------------------- extraction */
  function setMode(m) {
    S.mode = m; document.querySelector(`input[name=slmode][value=${m}]`).checked = true;
    $('optAuto').hidden = m !== 'auto'; $('optManual').hidden = m !== 'manual'; $('optDefault').hidden = m !== 'default';
    $('btnExtract').hidden = m === 'manual' && S.src && S.src.type !== 'images';
  }
  function status(text, err) { const e = $('exProg'); e.hidden = !text; e.textContent = text || ''; e.classList.toggle('err', !!err); }
  function progress(frac, text) { $('exBar').hidden = frac == null; if (frac != null) $('exBar').value = frac * 100; if (text) status(text); }

  async function extract() {
    if (!S.src) return;
    $('btnExtract').disabled = true; $('btnCancel').hidden = false; computeWork(); S.frames = []; S.anchorInfo = null; S.seriesCount = null; resetResults(); status('Starting…');
    try {
      if (S.src.type === 'images') await extractImages();
      else if (S.src.type === 'dicom') await extractDicom();
      else if (S.src.type === 'video') {
        if (S.mode === 'auto') await extractAuto(); else if (S.mode === 'default') await extractDefault();
        else { toast('Manual mode: scrub the video and press “Capture current frame as slice”.'); }
      }
    } catch (e) { console.error(e); if (e.message === 'cancelled') status('Cancelled.'); else status('Could not read slices automatically: ' + e.message + '.\nUse “Manual” (scrub the video, tap Capture on each slice) or “Choose images”.', true); }
    progress(null, ''); if (S.frames.length) status(''); $('btnExtract').disabled = false; $('btnCancel').hidden = true; afterFrames();
    if (S.frames.length >= 2 && gmode() === 'extract' && S.src.type !== 'live' && S.src.type !== 'dicom' && (await ocrAvailable())) { try { await runOcr(); } catch (e) { console.error(e); } }
  }
  async function extractImages() {
    const files = S.src.files;
    for (let i = 0; i < files.length; i++) {
      const bm = await createImageBitmap(files[i]); S.frames.push({ t: i, fileIndex: i, gray: grabGray(bm) }); bm.close();
      progress((i + 1) / files.length, `image ${i + 1}/${files.length}`); if (i % 4 === 3) await tick();
    }
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /** Seek-based sampler with short timeouts: the fallback when playback sampling fails. */
  async function seekSample(v, times, onProgress) {
    const out = []; let fails = 0;
    for (let i = 0; i < times.length; i++) {
      if (S.cancel) throw new Error('cancelled');
      const t = times[i], ok = await new Promise((res) => {
        const to = setTimeout(() => { v.removeEventListener('seeked', h); res(false); }, 2500), h = () => { clearTimeout(to); res(true); };
        v.addEventListener('seeked', h, { once: true }); try { v.currentTime = Math.min(t, v.duration - 0.05); } catch (e) { clearTimeout(to); res(false); }
      });
      if (!ok) { if (++fails >= 3 && !out.length) throw new Error('this browser does not let the page step through the video'); continue; }
      await sleep(30); out.push({ t, gray: grabGray(v) }); onProgress((i + 1) / times.length);
    }
    return out;
  }
  /** Returns [{t, gray}] for the target times — playback first (works on most phones), then seeking. */
  async function sampleVideo(times, label) {
    const v = $('video'); let out = [];
    status(`${label}: playing the video to read frames…`);
    try {
      await playSample(v, times, (t) => out.push({ t, gray: grabGray(v) }), (fr) => progress(fr, `${label}: ${Math.round(fr * 100)} %  (${out.length} frames)`));
      if (out.length >= 2) return out;
      throw new Error('too few frames');
    } catch (e) {
      if (e.message === 'cancelled') throw e;
      status(`Playback sampling failed (${e.message}). Trying frame-stepping…`); out = [];
    }
    out = await seekSample(v, times, (fr) => progress(fr, `${label} (frame-stepping): ${Math.round(fr * 100)} %`));
    if (out.length < 2) throw new Error('no frames could be read from this video');
    return out;
  }
  async function extractAuto() {
    const v = $('video'); let fps = +$('fps').value;
    if (!S.fpsUser) { if (!S.nativeFps) { status('Measuring the camera frame rate…'); S.nativeFps = await detectFps(v); } if (S.nativeFps) fps = Math.min(60, S.nativeFps); }
    const n = Math.min(900, Math.max(2, Math.floor(v.duration * fps)));
    fps = n / v.duration; $('fps').value = Math.round(Math.min(60, fps)); $('fpsO').textContent = Math.round(Math.min(60, fps)) + (S.nativeFps && !S.fpsUser ? ' (camera ' + S.nativeFps + ' fps, auto)' : '');
    const times = Array.from({ length: n }, (_, i) => ((i + 0.5) / n) * v.duration);
    const raw = await sampleVideo(times, 'Reading slices');
    const samples = raw.map((r) => { const f = B.frameSignature(r.gray, S.W, S.H); return { t: r.t, gray: r.gray, sig: f.sig, sharp: f.sharp }; });
    status('Choosing distinct slices…');
    S._samples = samples.map((q) => ({ t: q.t, sig: q.sig, sharp: q.sharp }));
    const idx = B.selectDistinct(samples, { thr: $('dupAuto').checked ? 'auto' : +$('dupThr').value, maxFrames: 300, norm: true });
    if ($('dupAuto').checked) { $('dupThr').value = idx.thr.toFixed(3); $('dupO').textContent = idx.thr.toFixed(3); }
    // viewer placeholders ("Loading image…" on a black field) are not slices
    const blank = (g) => { let n = 0; for (let k = 0; k < g.length; k += 7) if (g[k] > 40) n++; return n < 0.004 * (g.length / 7); };
    const real = idx.filter((i) => !blank(samples[i].gray)); S.droppedBlank = idx.length - real.length;
    S.frames = real.map((i) => ({ t: samples[i].t, gray: samples[i].gray }));
    S.autoStats = { sampled: samples.length, groups: idx.groups, kept: real.length, blank: S.droppedBlank, thr: idx.thr, capped: idx.capped || 0 };
    if (real.length < 4) { S.frames = []; await extractDefault(); S.autoStats = null; toast('Too few distinct slices detected — fell back to evenly spaced frames.'); }
  }
  async function extractDefault() {
    const v = $('video'), n = Math.max(4, Math.min(120, +$('nDefault').value || 24)), ts = B.uniformTimes(v.duration, n);
    S.frames = (await sampleVideo(ts, 'Reading slices')).map((r) => ({ t: r.t, gray: r.gray }));
  }
  function captureCurrent() {
    const v = $('video'); if (!S.src) return;
    if (!S.W) computeWork();
    S.frames.push({ t: S.src.type === 'live' ? null : v.currentTime, gray: grabGray(v) });
    afterFrames(true);
  }
  function afterFrames(quiet) {
    $('sum2').textContent = S.frames.length ? `${S.frames.length} slices · tap to open` : 'advanced · tap to open';
    renderStrip();
    if (S.frames.length >= 2) { unlock('s3', 's4'); buildStack(); renderViewer(); ensureGeoDefaults(); }
    else if (!quiet) toast('Fewer than 2 slices were found — change the settings or use manual capture.');
  }
  function buildStack() { S.stack = { slices: S.frames.map((f) => f.gray), w: S.W, h: S.H }; S.z = Math.min(S.z, S.frames.length - 1); $('slider').max = S.frames.length - 1; }
  function renderStrip() {
    const el = $('strip'); el.innerHTML = '';
    S.frames.forEach((f, i) => {
      const d = document.createElement('div'); d.className = 'th';
      const c = document.createElement('canvas'); c.width = S.W; c.height = S.H; drawGray(c, f.gray, S.W, S.H);
      c.onclick = () => { S.z = i; $('slider').value = i; renderViewer(); $('view').scrollIntoView({ behavior: 'smooth', block: 'center' }); };
      const b = document.createElement('b'); b.textContent = i + 1;
      const x = document.createElement('i'); x.textContent = '×'; x.title = 'remove';
      x.onclick = (e) => { e.stopPropagation(); S.frames.splice(i, 1); S.seg = null; afterFrames(true); if (S.frames.length < 2) resetResults(); };
      d.append(c, b, x); el.appendChild(d);
    });
    const a = S.autoStats && S.mode === 'auto' && S.src && S.src.type === 'video' ? ` (from ${S.autoStats.sampled} sampled frames, grouped into ${S.autoStats.groups} distinct images)` : '';
    const ser = +$('gSeries').value, miss = ser && S.autoStats && S.mode === 'auto' && Math.abs(S.frames.length - ser) > 0.08 * ser ? ` You entered ${ser} images in the series but ${S.frames.length} were found: if far apart, adjust “Duplicate sensitivity” (lower = more slices) or the sample rate.` : '';
    $('stripInfo').textContent = S.frames.length ? `${S.frames.length} slices${a}. Tap × to drop a bad frame (blur, glare, wrong series). Each kept frame is treated as the next slice.${miss}` : '';
  }
  function drawGray(canvas, gray, w, h) {
    const x = canvas.getContext('2d'), im = x.createImageData(w, h);
    for (let i = 0, j = 0; i < gray.length; i++, j += 4) { im.data[j] = im.data[j + 1] = im.data[j + 2] = gray[i]; im.data[j + 3] = 255; }
    x.putImageData(im, 0, 0);
  }

  /* ----------------------------------------------------------------- geometry */
  function ensureGeoDefaults() { if (!S.geo) { S.geo = { src: {} }; applyGeoMode(); } updateGeoInfo(); }
  function gmode() { return document.querySelector('input[name=gmode]:checked').value; }
  function applyGeoMode() {
    const m = gmode(), assume = m === 'assume';
    if (assume) { S.useSpans = false; $('gSpacing').value = 5; $('gW').value = 80; $('gL').value = 40; $('gHead').value = 130; $('gSeries').value = ''; $('gCropW').value = ''; }
    ['gSpacing', 'gW', 'gL', 'gHead', 'gSeries'].forEach((i) => ($(i).disabled = assume));
    $('lblCropW').hidden = m !== 'manual'; $('btnOcr').hidden = m !== 'extract'; $('btnRuler').hidden = assume;
    updateGeoInfo();
  }
  function frameNums() { const v = S.frames.map((f) => f.imgNo); return v.length >= 2 && v.every((x) => typeof x === 'number' && isFinite(x)) ? v : null; }
  function pitchNow() { return S.pitch || S.thickness || null; } // centre-to-centre distance of neighbouring images
  function spansNow() { const n = frameNums(), pm = pitchNow(); return S.useSpans && pm && n ? B.spansFromImageNumbers(n, pm) : null; }
  function checksNow() {
    if (!S.meas || !S.seg) return [];
    const n = frameNums(), p = S.seg.p, g = S.geo.resolved || { src: {} };
    const list = B.volumeChecks({ areasMm2: S.meas.areasMm2, nums: n, thickness: S.thickness || null, pitch: S.pitch || null, thickSrc: S.thickSrc || null, pitchSrc: S.pitchSrc || null, spacing: p.spacingMm, volMl: S.meas.volMl, abcMl: S.meas.abc ? S.meas.abc.volMl : null, imgInfo: S.imgInfo, pxAssumed: !!g.src.pxAssumed });
    for (const f of [shapeCheck, anchorCheck, capacityCheck, tiltCheck, uniformCheck]) { try { const c = f(); if (c) list.push(c); } catch (e) { console.warn(e); } }
    return list;
  }
  function effSpacing() {
    const sp0 = spansNow(); if (sp0) return sp0.reduce((s, x) => s + x, 0) / sp0.length;
    const base = +$('gSpacing').value || 5, series = +$('gSeries').value;
    return series > 0 && S.frames.length ? base * (series / S.frames.length) : base;
  }
  function updateGeoInfo() {
    const e = effSpacing(); { const gi = S.frames.length ? geomInfo() : null; $('sum3').textContent = gi ? `${S.thickness ? 'thickness ' + fmt(S.thickness, 2) + ' mm · ' : ''}${spansNow() ? 'per-frame spacing from image numbers' : 'spacing ' + fmt(e, 2) + ' mm'} · tap to open` : 'advanced · tap to open'; }
    $('geoInfo').textContent = `Effective slice spacing used: ${fmt(e, 2)} mm` + (S.ocrInfo && S.ocrInfo.summary ? ' · ' + S.ocrInfo.summary : '');
  }

  const OCR_BASE = new URL('vendor/tesseract/', location.href).href;
  async function ocrAvailable() { try { const r = await fetch(OCR_BASE + 'lang/eng.traineddata.gz', { method: 'HEAD' }); return r.ok; } catch (e) { return false; } }
  function loadScript(src) { return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('cannot load ' + src)); document.head.appendChild(s); }); }
  async function getOcr() {
    if (S.ocrWorker) return S.ocrWorker;
    if (!(await ocrAvailable())) throw new Error('offline OCR files are not installed (run scripts/vendor-ocr.sh)');
    if (!window.Tesseract) await loadScript(OCR_BASE + 'tesseract.min.js');
    S.ocrWorker = await window.Tesseract.createWorker('eng', 1, { workerPath: OCR_BASE + 'worker.min.js', corePath: OCR_BASE, langPath: OCR_BASE + 'lang', workerBlobURL: false, gzip: true });
    await S.ocrWorker.setParameters({ tessedit_pageseg_mode: '11' }); // sparse text: overlay labels scattered over the image
    if (navigator.serviceWorker && navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage({ type: 'cache-ocr', urls: ['tesseract.min.js', 'worker.min.js', 'tesseract-core-lstm.wasm.js', 'tesseract-core-simd-lstm.wasm.js', 'tesseract-core-relaxedsimd-lstm.wasm.js', 'lang/eng.traineddata.gz'].map((f) => OCR_BASE + f) });
    }
    return S.ocrWorker;
  }
  async function frameCanvasForOcr(i) {
    const f = S.frames[i];
    let c;
    if (S.src.type === 'video') { const v = $('video'); await seek(v, f.t); c = fullCanvas(v, v.videoWidth, v.videoHeight, 1600); }
    else { const bm = await createImageBitmap(S.src.files[f.fileIndex]); c = fullCanvas(bm, bm.width, bm.height, 1600); bm.close(); }
    // OCR prefers dark text on a light background: grey + invert
    const x = c.getContext('2d'), im = x.getImageData(0, 0, c.width, c.height), d = im.data;
    for (let j = 0; j < d.length; j += 4) { const g = 255 - (d[j] * 0.299 + d[j + 1] * 0.587 + d[j + 2] * 0.114); d[j] = d[j + 1] = d[j + 2] = g; }
    x.putImageData(im, 0, 0); return c;
  }
  function wordsOf(d) { if (d.words && d.words.length) return d.words; const out = []; (d.blocks || []).forEach((b) => (b.paragraphs || []).forEach((p) => (p.lines || []).forEach((l) => (l.words || []).forEach((x) => out.push(x))))); return out; }
  async function readAllImageNumbers(w, items, picks, framesRef) {
    // locate the image-number label on one of the OCR'd frames: word like "Im:22" / "m:22"
    let box = null, scale = 1;
    for (const it of items) {
      if (!it.words) continue;
      for (let k = 0; k < it.words.length && !box; k++) {
        const t = it.words[k].text || '';
        if (/^(?:I?m|Im|Image|Img)[:=]?\d{1,4}$/i.test(t) || /^(?:I?m|Im)[:=]$/i.test(t)) { const b = it.words[k].bbox, nx = /[:=]$/.test(t) && it.words[k + 1] ? it.words[k + 1].bbox : null; box = { x0: b.x0, y0: b.y0, x1: nx ? nx.x1 : b.x1, y1: Math.max(b.y1, nx ? nx.y1 : 0) }; }
      }
      if (box) break;
    }
    if (!box) return;
    const raw = new Array(S.frames.length).fill(null);
    await w.setParameters({ tessedit_pageseg_mode: '7', tessedit_char_whitelist: 'Im:=0123456789' });
    try {
      for (let i = 0; i < S.frames.length; i++) {
        if (S.frames !== framesRef) throw new Error('the slices changed while reading'); $('geoInfo').textContent = `Reading image numbers… ${i + 1}/${S.frames.length}`;
        const c = await frameCanvasForOcr(i), pad = Math.round((box.y1 - box.y0) * 0.5), x0 = Math.max(0, box.x0 - pad), y0 = Math.max(0, box.y0 - pad), cw = Math.min(c.width - x0, box.x1 - box.x0 + 3 * pad + 20), ch = Math.min(c.height - y0, box.y1 - box.y0 + 2 * pad);
        const cc = document.createElement('canvas'); cc.width = cw * 2; cc.height = ch * 2; const cx = cc.getContext('2d'); cx.fillStyle = '#fff'; cx.fillRect(0, 0, cc.width, cc.height); cx.drawImage(c, x0, y0, cw, ch, 0, 0, cw * 2, ch * 2);
        const r = await w.recognize(cc), m = /(\d{1,4})/.exec((r.data.text || '').trim()); raw[i] = m ? +m[1] : null;
      }
    } finally { await w.setParameters({ tessedit_pageseg_mode: '11', tessedit_char_whitelist: '' }); }
    if (S.frames !== framesRef) return; S.rawNos = raw;
    { // sanity gate: a real series number changes from frame to frame. A constant such as "(81 of 81 images)" read on most frames, or reads on only a few frames, is not per-frame numbering.
      const vals = raw.filter((v) => v != null), cnt = {}; vals.forEach((v) => (cnt[v] = (cnt[v] || 0) + 1));
      const top = Math.max(0, ...Object.values(cnt)); if (vals.length < 0.5 * raw.length || top > Math.max(5, 0.2 * vals.length)) { S.imgInfo = null; S.noNumbersWhy = vals.length < 0.5 * raw.length ? 'image numbers could be read on fewer than half of the frames' : 'the same number was read on most frames (probably a total such as "81 of 81 images", not a per-frame number)'; return; }
    }
    const cl = B.cleanImageNumbers(raw);
    const gaps = cl.ok ? cl.nums.slice(1).map((v, i) => Math.abs(v - cl.nums[i])).sort((x, y) => x - y) : [], medGap = gaps.length ? gaps[gaps.length >> 1] : 0;
    if (cl.ok && cl.dropped.length <= 0.3 * cl.read && medGap <= 25) {
      { const L = items.filter((it) => it.info.locMm != null && cl.nums[it.index] != null), pr = []; for (let x = 0; x < L.length; x++) for (let y = x + 1; y < L.length; y++) { const dn = Math.abs(cl.nums[L[y].index] - cl.nums[L[x].index]); if (dn >= 1) pr.push(Math.abs(L[y].info.locMm - L[x].info.locMm) / dn); }
        pr.sort((p, q) => p - q); if (pr.length >= 3 && S.thickSrc !== 'entered by you') { const md = pr[pr.length >> 1]; if (md > 0.2 && md < 12) { S.pitch = md; S.pitchSrc = 'slice locations ÷ image numbers'; } } }
      cl.nums.forEach((v, i) => (S.frames[i].imgNo = v)); S.imgInfo = { read: cl.read, dropped: cl.dropped.length, interpolated: cl.interpolated, merged: 0 }; S.useSpans = !!(S.thickness || S.pitch);
      // frames that show the same viewer image are duplicates (noise or scroll blends split them): keep the sharpest of each run
      const keep = []; let i = 0;
      while (i < S.frames.length) { let j = i; while (j + 1 < S.frames.length && Math.abs(S.frames[j + 1].imgNo - S.frames[i].imgNo) < 0.5) j++; let best = i, bs = -1; for (let k = i; k <= j; k++) { const sh = B.frameSignature(S.frames[k].gray, S.W, S.H).sharp; if (sh > bs) { bs = sh; best = k; } } keep.push(best); i = j + 1; }
      if (keep.length < S.frames.length && !S.seg) { S.imgInfo.merged = S.frames.length - keep.length; const ks = new Set(keep), isRaw = (k) => raw[k] != null; S.imgInfo.read = keep.filter(isRaw).length; S.imgInfo.dropped = cl.dropped.filter((k) => ks.has(k)).length; S.imgInfo.interpolated = keep.filter((k) => !isRaw(k) || cl.dropped.includes(k)).length - S.imgInfo.dropped + 0; S.frames = keep.map((k) => S.frames[k]); afterFrames(true); }
    }
  }
  async function runOcr() {
    if (!S.frames.length) return toast('Extract slices first.');
    if (S.src.type === 'live') { $('geoInfo').textContent = 'OCR needs a video file or images, not live capture.'; return; }
    $('btnOcr').disabled = true; $('geoInfo').textContent = 'Starting offline OCR…';
    try {
      const w = await getOcr(), n = S.frames.length, framesRef = S.frames;
      const picks = [...new Set([0, 1, Math.floor(n / 2), Math.floor(n / 2) + 1, n - 2, n - 1, ...[1, 2, 3, 4, 5, 6, 7].map((k) => Math.round((k * (n - 1)) / 8))].filter((i) => i >= 0 && i < n))].sort((a, b) => a - b);
      const items = [];
      for (let k = 0; k < picks.length; k++) {
        $('geoInfo').textContent = `Reading overlay text… ${k + 1}/${picks.length}`;
        if (S.frames !== framesRef) throw new Error('the slices changed while reading'); const c = await frameCanvasForOcr(picks[k]), r = await w.recognize(c, {}, { text: true, blocks: true });
        items.push({ index: picks[k], text: r.data.text, words: wordsOf(r.data), info: B.parseOverlayText(r.data.text) });
      }
      const comb = B.combineOverlay(items); S.ocrInfo = { items, comb };
      S.seriesCount = comb.seriesCount || null; S.anchorInfo = null;
      // read the image number on EVERY kept frame (small crop around the label found above), then clean outliers
      const mine = S.thickSrc === 'entered by you' ? S.thickness : null; // a thickness typed by the user survives re-running OCR on the same recording
      S.useSpans = false; S.imgInfo = null; S.thickness = mine || comb.thicknessMm || null; S.thickSrc = mine ? 'entered by you' : comb.thicknessMm ? 'overlay text' : null; S.pitch = null; S.pitchSrc = null;
      try { if (S.frames !== framesRef) throw new Error('the slices changed while reading'); await readAllImageNumbers(w, items, picks, framesRef); } catch (e) { console.error(e); }
      if (!S.thickness && !S.pitch && frameNums()) { // nothing printed on the image: infer from anatomy (skull base to vertex ≈ 135 mm)
        const nn = frameNums(), imgs = Math.abs(nn[nn.length - 1] - nn[0]) + 1;
        if (imgs >= 25) { const raw = 135 / imgs, STD = [0.5, 0.625, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 7, 8, 10]; S.thickness = STD.reduce((b, v) => (Math.abs(v - raw) < Math.abs(b - raw) ? v : b), STD[0]); S.thickSrc = `estimated: ~135 mm head height ÷ ${imgs} images = ${raw.toFixed(2)} mm, rounded to a standard thickness`; S.useSpans = true; }
      }
      const found = [];
      if (S.useSpans && pitchNow() && frameNums()) { const sp = spansNow(), mean = sp.reduce((s, x) => s + x, 0) / sp.length; $('gSpacing').value = +pitchNow().toFixed(2); $('gSeries').value = ''; found.push(`${S.thickSrc && S.thickSrc.startsWith('estimated') ? 'thickness ~' + S.thickness + ' mm (' + S.thickSrc + ')' : S.thickness ? 'thickness ' + S.thickness + ' mm' : ''}${S.pitch ? ', interslice distance ' + fmt(S.pitch, 2) + ' mm (' + S.pitchSrc + ')' : ''}; image numbers read on ${S.imgInfo.read}/${S.frames.length} frames → per-frame spacing ${fmt(Math.min(...sp), 1)}–${fmt(Math.max(...sp), 1)} mm (mean ${fmt(mean, 2)})`); S.geo.src.spacing = S.thickSrc && S.thickSrc.startsWith('estimated') ? 'per-frame: image numbers × ESTIMATED thickness (' + S.thickness + ' mm)' : 'per-frame: viewer image numbers × ' + (S.pitch ? 'interslice distance' : 'thickness'); }
      else if (comb.spacingMm) { $('gSpacing').value = +comb.spacingMm.toFixed(2); $('gSeries').value = ''; found.push(comb.fromImages ? `spacing ${fmt(comb.spacingMm, 2)} mm (= ${comb.thicknessMm} mm thickness × ${fmt(comb.imgPerFrame, 2)} images per kept frame, from image numbers)` : `spacing ${fmt(comb.spacingMm, 2)} mm (from slice locations)`); S.geo.src.spacing = comb.fromImages ? 'overlay image numbers × thickness' : 'overlay slice locations'; }
      else if (comb.thicknessMm) { $('gSpacing').value = comb.thicknessMm; found.push(`thickness ${comb.thicknessMm} mm`); S.geo.src.spacing = 'overlay slice thickness (frames assumed contiguous)'; }
      if (comb.win && comb.win.W) { $('gW').value = comb.win.W; $('gL').value = comb.win.L; found.push(`window W${comb.win.W}/L${comb.win.L}`); S.geo.src.win = 'overlay text'; }
      S.ocrInfo.summary = found.length ? 'OCR found: ' + found.join(', ') : 'OCR found no thickness / location / window text — using the values below';
    } catch (e) { if (!/slices changed/.test(e.message)) console.error(e); S.ocrInfo = { summary: /slices changed/.test(e.message) ? 'OCR skipped (the slices were changed meanwhile)' : 'OCR unavailable: ' + e.message }; }
    $('btnOcr').disabled = false; updateGeoInfo(); if (S.seg) update();
  }

  /** Ruler: tap two points on the viewer, enter the real distance → pixel size. */
  function startRuler() {
    if (!S.stack) return;
    S.tool = 'ruler'; S.rulerPts = []; renderViewer(); $('view').scrollIntoView({ behavior: 'smooth', block: 'center' });
    toast('Tap the two ends of a structure of known length (e.g. a ruler, or the inner skull width).', 5000);
  }
  function rulerTap(x, y) {
    S.rulerPts.push([x, y]); renderViewer();
    if (S.rulerPts.length < 2) return;
    const [a, b] = S.rulerPts, px = Math.hypot(a[0] - b[0], a[1] - b[1]); S.tool = null;
    const mm = parseFloat((window.prompt('Real length of the line you drew (mm)?') || '').replace(',', '.'));
    S.rulerPts = [];
    if (mm > 0 && px > 3) {
      document.querySelector('input[name=gmode][value=manual]').checked = true; applyGeoMode();
      $('gCropW').value = ((mm / px) * S.W).toFixed(1); toast(`Pixel size set: ${(mm / px).toFixed(3)} mm/px`);
    }
    renderViewer();
  }

  /** Decide pixel size and parameters for the run. */
  function resolveParams() {
    const mode = gmode(), warnings = [], src = {};
    const win = { W: +$('gW').value || 80, L: +$('gL').value || 40 };
    const spacingMm = effSpacing();
    src.spacing = mode === 'assume' ? 'assumed 5 mm' : (S.geo.src.spacing || (mode === 'extract' ? 'default 5 mm - no thickness found in the overlay' : 'entered'));
    src.win = mode === 'assume' ? 'assumed W80/L40' : (S.geo.src.win || 'entered');
    let pxMm = null;
    if (S.dcm && S.dcm.pxMm && S.src && S.src.type === 'dicom') { const cw = (S.crop.x1 - S.crop.x0) * S.full.w; pxMm = (S.dcm.pxMm * cw) / S.W; src.px = `DICOM PixelSpacing ${S.dcm.pxMm.toFixed(3)} mm (exact)`; src.spacing = 'DICOM slice positions'; src.win = 'DICOM Hounsfield units rendered to W80/L40'; }
    const cropW = +$('gCropW').value;
    if (mode === 'manual' && cropW > 0) { pxMm = cropW / S.W; src.px = `manual (cropped image width ${cropW} mm)`; }
    if (!pxMm) {
      const intra0 = B.computeIntra(S.stack, { pxMm: 0.75 }), wpx = B.estimateHeadWidthPx(intra0), head = +$('gHead').value || 130;
      if (wpx > 20) { pxMm = head / wpx; src.px = `skull width: intracranial width assumed ${head} mm (measured ${wpx.toFixed(0)} px)`; src.pxAssumed = true; }
      else { pxMm = 0.7; src.px = 'fallback guess (skull not found)'; src.pxAssumed = true; warnings.push('Skull ring not detected — pixel size is a blind guess. Calibrate with the ruler tool.'); }
    }
    return {
      p: {
        pxMm, spacingMm, win, threshMode: document.querySelector('input[name=tmode]:checked').value, dHU: +$('dHU').value, absHU: +$('absHU').value,
        manualGray: +$('manG').value, marginMm: +$('pMargin').value, minAreaMm2: +$('pMinArea').value, compMode: $('pComp').value,
      }, src, warnings,
    };
  }

  /* ------------------------------------------------------------- segmentation */
  async function segment() {
    if (!S.stack || S.stack.slices.length < 2) return toast('Need at least 2 slices.');
    $('btnSegment').disabled = true; $('segInfo').textContent = 'Segmenting…'; await tick(); await tick();
    try {
      buildStack(); ensureGeoDefaults();
      const g = resolveParams(); S.geo = Object.assign(S.geo || {}, { resolved: g });
      S.intra = B.computeIntra(S.stack, g.p); await tick();
      S.seg = B.segment(S.stack, S.intra, g.p); S.sel = B.autoSelect(S.seg); S.sens = null; S.edit = { add: {}, del: {} }; S.undo = []; S.shift = null; S.ivhUser = null; S.ivh = null; S.autoShiftR = null; S._ml = {};
      const okN = S.intra.filter((s) => s.ok).length;
      $('segInfo').textContent = `Skull found on ${okN}/${S.frames.length} slices · threshold grey ${S.seg.thr.toFixed(0)} ≈ ${fmt(B.grayToHu(S.seg.thr, g.p.win.W, g.p.win.L), 0)} HU on W${g.p.win.W}/L${g.p.win.L}` + (S.seg.ref != null ? ` (parenchyma peak grey ${S.seg.ref})` : '') + ` · ${S.seg.comps.length} candidate region(s)`;
      unlock('s4', 's5');
      const best = S.seg.comps.length ? S.seg.comps[0] : null; if (best) { S.z = Math.round((best.z0 + best.z1) / 2); $('slider').value = S.z; }
      update();
    } catch (e) { console.error(e); toast('Segmentation failed: ' + e.message); $('segInfo').textContent = ''; }
    $('btnSegment').disabled = false;
  }

  function update() {
    if (!S.seg) return;
    const p = S.seg.p; p.spacingMm = effSpacing(); if (S.geo && S.geo.resolved && S.geo.src.spacing) S.geo.resolved.src.spacing = S.geo.src.spacing; S.masks = B.selectionMasks(S.seg, S.sel); applyEdits(); S.meas = B.measure(S.masks, S.stack.w, S.stack.h, p.pxMm, p.spacingMm, spansNow());
    renderViewer(); renderBars(); renderResult(); renderHead3d();
    clearTimeout(update.t); update.t = setTimeout(() => { if (!S.seg) return; S.sens = hasEdits() ? null : B.sensitivity(S.stack, S.seg, S.sel, 5); if (S.sens && S.meas && S.meas.spans) { const uni = S.meas.areasMm2.reduce((s, x) => s + x, 0) * S.seg.p.spacingMm / 1000, f = uni ? S.meas.volMl / uni : 1; S.sens = { lo: S.sens.lo * f, hi: S.sens.hi * f }; } computeExtras(); renderResult(); renderIch(); renderViewer(); }, 450);
  }

  /* ------------------------------------------------------------------- viewer */
  function renderViewer() {
    if (!S.stack) return;
    const c = $('view'), w = S.stack.w, h = S.stack.h; if (c.width !== w) { c.width = w; c.height = h; }
    const z = Math.max(0, Math.min(S.stack.slices.length - 1, S.z)), g = S.stack.slices[z], x = c.getContext('2d');
    const im = x.createImageData(w, h), d = im.data, a = +$('opac').value / 100, seg = S.seg, wh = w * h;
    const showCand = $('tCand').checked, showIntra = $('tIntra').checked, intraM = seg && seg.intra[z].ok ? seg.intra[z].mask : null;
    for (let i = 0, j = 0; i < wh; i++, j += 4) {
      let r = g[i], gg = g[i], b = g[i];
      if (seg) {
        const l = seg.labels[z * wh + i];
        if (!l && S.masks && S.masks[z][i]) { r = r * (1 - a) + 255 * a; gg = gg * (1 - a); b = b * (1 - a); }
        if (l) {
          const sel = S.masks ? S.masks[z][i] === 1 : S.sel.has(l);
          if (sel) { r = r * (1 - a) + 255 * a; gg = gg * (1 - a); b = b * (1 - a); }
          else if (S.ivh && S.ivh.ids.has(l)) { r = r * (1 - a * 0.8) + 230 * a * 0.8; gg = gg * (1 - a * 0.8) + 40 * a * 0.8; b = b * (1 - a * 0.8) + 230 * a * 0.8; }
          else if (showCand) { r = r * (1 - a * 0.7) + 240 * a * 0.7; gg = gg * (1 - a * 0.7) + 190 * a * 0.7; b = b * (1 - a * 0.7); }
        }
        if (showIntra && intraM && intraM[i] && (!intraM[i - 1] || !intraM[i + 1] || !intraM[i - w] || !intraM[i + w])) { r = 0; gg = 220; b = 220; }
      }
      d[j] = r; d[j + 1] = gg; d[j + 2] = b; d[j + 3] = 255;
    }
    x.putImageData(im, 0, 0);
    if (seg && $('tMid').checked) { const ml = midlineOf(z); if (ml) { x.strokeStyle = 'rgba(60,255,80,.9)'; x.lineWidth = 1.2; x.setLineDash([5, 4]); x.beginPath(); x.moveTo(ml.a + ml.b * ml.y0, ml.y0); x.lineTo(ml.a + ml.b * ml.y1, ml.y1); x.stroke(); x.setLineDash([]); } }
    if (S.shift && S.shift.z === z) { const sh = S.shift, ml = midlineOf(z); x.strokeStyle = x.fillStyle = '#ff40ff'; x.lineWidth = 1.6; x.beginPath(); x.arc(sh.x, sh.y, 3.5, 0, 7); x.fill(); if (ml) { const mx = ml.a + ml.b * sh.y; x.beginPath(); x.moveTo(mx, sh.y); x.lineTo(sh.x, sh.y); x.stroke(); } }
    if (S.rulerPts.length) {
      x.strokeStyle = '#ffd400'; x.fillStyle = '#ffd400'; x.lineWidth = 1.5;
      S.rulerPts.forEach((p) => { x.beginPath(); x.arc(p[0], p[1], 3, 0, 7); x.fill(); });
      if (S.rulerPts.length === 2) { x.beginPath(); x.moveTo(...S.rulerPts[0]); x.lineTo(...S.rulerPts[1]); x.stroke(); }
    }
    const f = S.frames[z], area = S.meas ? S.meas.areasMm2[z] : null;
    $('sliceInfo').textContent = `Slice ${z + 1}/${S.stack.slices.length}` + (f && f.t != null && S.src && S.src.type === 'video' ? ` · t=${f.t.toFixed(2)} s` : '') + (area != null ? ` · haematoma area ${fmt(area / 100, 2)} cm²` : '') + (seg && !seg.intra[z].ok ? ' · no skull ring found here (excluded)' : '');
    document.querySelectorAll('#bars div').forEach((b, i) => b.classList.toggle('cur', i === z));
  }
  function renderBars() {
    const el = $('bars'); el.innerHTML = ''; if (!S.meas) return;
    const mx = Math.max(1, ...S.meas.areasPx);
    S.meas.areasPx.forEach((a, i) => { const d = document.createElement('div'); d.style.height = Math.max(2, (a / mx) * 100) + '%'; d.title = `slice ${i + 1}: ${(S.meas.areasMm2[i] / 100).toFixed(2)} cm²`; d.onclick = () => { S.z = i; $('slider').value = i; renderViewer(); }; if (i === S.z) d.className = 'cur'; el.appendChild(d); });
  }

  /* ---------- manual marking: brush / eraser / grow, on top of the automatic selection ---------- */
  function hasEdits() { return Object.keys(S.edit.add).length > 0 || Object.keys(S.edit.del).length > 0; }
  function applyEdits() {
    for (const k of Object.keys(S.edit.add)) { const z = +k, m = S.masks[z], a = S.edit.add[k]; if (m) for (let i = 0; i < m.length; i++) if (a[i]) m[i] = 1; }
    for (const k of Object.keys(S.edit.del)) { const z = +k, m = S.masks[z], d = S.edit.del[k]; if (m) for (let i = 0; i < m.length; i++) if (d[i]) m[i] = 0; }
  }
  const editArr = (kind, z) => S.edit[kind][z] || (S.edit[kind][z] = new Uint8Array(S.stack.w * S.stack.h));
  function pushUndo(z) { S.undo.push({ z, add: S.edit.add[z] ? S.edit.add[z].slice() : null, del: S.edit.del[z] ? S.edit.del[z].slice() : null }); if (S.undo.length > 60) S.undo.shift(); }
  function undoEdit() {
    const u = S.undo.pop(); if (!u) { toast('Nothing to undo'); return; }
    if (u.add) S.edit.add[u.z] = u.add; else delete S.edit.add[u.z]; if (u.del) S.edit.del[u.z] = u.del; else delete S.edit.del[u.z];
    S.z = u.z; $('slider').value = u.z; update();
  }
  function paint(z, x, y, r, erase) {
    const w = S.stack.w, h = S.stack.h, A = editArr('add', z), D = editArr('del', z), r2 = r * r;
    for (let yy = Math.max(0, Math.floor(y - r)); yy <= Math.min(h - 1, Math.ceil(y + r)); yy++) for (let xx = Math.max(0, Math.floor(x - r)); xx <= Math.min(w - 1, Math.ceil(x + r)); xx++) {
      if ((xx - x) * (xx - x) + (yy - y) * (yy - y) > r2) continue; const i = yy * w + xx;
      if (erase) { D[i] = 1; A[i] = 0; } else { A[i] = 1; D[i] = 0; }
    }
  }
  /** Seeded 2D region growing from a tap: neighbours brighter than (segmentation threshold - slack), inside the skull. */
  function grow(z, x, y) {
    const w = S.stack.w, h = S.stack.h, g = S.seg ? blurSlice(z) : null, intra = S.seg.intra[z], thr = S.seg.thr - 14, x0 = Math.round(x), y0 = Math.round(y);
    if (x0 < 0 || y0 < 0 || x0 >= w || y0 >= h) return;
    let sx = x0, sy = y0, bv = -1; // best seed within 5 px of the tap (brightest)
    for (let dy = -5; dy <= 5; dy++) for (let dx = -5; dx <= 5; dx++) { const xx = x0 + dx, yy = y0 + dy; if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue; if (g[yy * w + xx] > bv) { bv = g[yy * w + xx]; sx = xx; sy = yy; } }
    if (bv < thr) { toast('Nothing bright enough here to grow from — use the brush.'); return; }
    pushUndo(z); const A = editArr('add', z), D = editArr('del', z), seen = new Uint8Array(w * h), q = [sy * w + sx]; seen[q[0]] = 1; let n = 0;
    const lim = 0.25 * w * h, ok = (i) => g[i] >= thr && (!intra.ok || intra.mask[i]);
    for (let k = 0; k < q.length && n < lim; k++) {
      const i = q[k]; A[i] = 1; D[i] = 0; n++; const px = i % w, py = (i / w) | 0;
      for (const j of [px > 0 ? i - 1 : -1, px < w - 1 ? i + 1 : -1, py > 0 ? i - w : -1, py < h - 1 ? i + w : -1]) if (j >= 0 && !seen[j] && ok(j)) { seen[j] = 1; q.push(j); }
    }
    update();
  }
  function blurSlice(z) { S._bl = S._bl || {}; if (!S._bl[z] || S._bl.stack !== S.stack) { if (S._bl.stack !== S.stack) S._bl = { stack: S.stack }; S._bl[z] = B.blur(S.stack.slices[z], S.stack.w, S.stack.h, 1.2); } return S._bl[z]; }
  function setEditTool(t) {
    S.etool = t; document.querySelectorAll('#editTools button[data-t]').forEach((b) => b.classList.toggle('primary', b.dataset.t === t));
    $('view').style.touchAction = (t === 'brush' || t === 'erase' || t === 'shift') ? 'none' : 'auto'; $('brushRow').hidden = !(t === 'brush' || t === 'erase');
    $('editHint').textContent = { region: 'Tap a red region to exclude it (all slices), or a yellow candidate to include it.', brush: 'Paint over the haematoma on this slice with finger or mouse. Touch outside the picture to scroll the page.', erase: 'Rub out anything wrongly outlined on this slice.', grow: 'Tap inside the clot: the bright connected area on this slice is added.', shift: 'Go to a slice with the frontal horns / septum pellucidum, then tap the septum (or third ventricle). The dashed green line is the skull midline.' }[t];
  }
  function initEdit() {
    const v = $('view'); let drag = null;
    const pos = (e) => { const r = v.getBoundingClientRect(); return [((e.clientX - r.left) / r.width) * v.width, ((e.clientY - r.top) / r.height) * v.height]; };
    const radius = () => Math.max(1, +$('brushSize').value / 2);
    v.addEventListener('pointerdown', (e) => {
      if (!S.seg || S.tool === 'ruler') return; const t = S.etool;
      if (t === 'brush' || t === 'erase') { e.preventDefault(); v.setPointerCapture(e.pointerId); pushUndo(S.z); drag = { z: S.z, erase: t === 'erase', last: null }; const [x, y] = pos(e); paint(S.z, x, y, radius(), drag.erase); drag.last = [x, y]; renderEditPreview(); }
      else if (t === 'grow') { const [x, y] = pos(e); e.preventDefault(); grow(S.z, x, y); S.growDone = true; }
      else if (t === 'shift') { const [x, y] = pos(e), ml = midlineOf(S.z); e.preventDefault(); if (!ml) { toast('No skull midline on this slice - pick a slice where the skull ring is found.'); return; } S.shift = { z: S.z, x, y, mm: B.distFromMidline(ml, x, y) * S.seg.p.pxMm }; $('tMid').checked = true; renderViewer(); renderResult(); renderIch(); }
    });
    v.addEventListener('pointermove', (e) => { if (!drag) return; const [x, y] = pos(e), [lx, ly] = drag.last, n = Math.ceil(Math.hypot(x - lx, y - ly)); for (let k = 1; k <= n; k++) paint(drag.z, lx + ((x - lx) * k) / n, ly + ((y - ly) * k) / n, radius(), drag.erase); drag.last = [x, y]; renderEditPreview(); });
    const end = () => { if (drag) { drag = null; update(); } }; v.addEventListener('pointerup', end); v.addEventListener('pointercancel', end);
    document.querySelectorAll('#editTools button[data-t]').forEach((b) => { b.onclick = () => setEditTool(b.dataset.t); });
    $('btnUndoEdit').onclick = undoEdit;
    $('btnClearEdits').onclick = () => { S.edit = { add: {}, del: {} }; S.undo = []; update(); toast('Hand edits cleared'); };
    $('brushSize').oninput = () => { $('brushSizeO').textContent = $('brushSize').value; };
    setEditTool('region');
  }
  let prevT = 0;
  function renderEditPreview() { const t = performance.now(); if (t - prevT < 40) return; prevT = t; S.masks = B.selectionMasks(S.seg, S.sel); applyEdits(); renderViewer(); }

  /* ---------- midline shift, IVH suggestion, ICH score ---------- */
  function midlineOf(z) {
    if (!S.seg || !S.seg.intra[z].ok) return null;
    if (S._mlSeg !== S.seg) { S._mlSeg = S.seg; S._ml = {}; S._mlAll = null; try { S._mlAll = B.falxStack(S.stack.slices, S.seg.intra.map((i) => (i.ok ? i.mask : null)), S.seg.w, S.seg.h, S.seg.p.pxMm); } catch (e) { console.error(e); } }
    if (S._ml[z] === undefined) { const sk = B.midline(S.seg.intra[z].mask, S.seg.w, S.seg.h), fx = S._mlAll && S._mlAll[z]; S._ml[z] = fx ? fx : sk ? Object.assign(sk, { method: 'skull' }) : null; }
    return S._ml[z];
  }
  function computeExtras() {
    if (!S.seg || !S.meas) return;
    S.ivh = B.ivhCandidates(S.seg, S.sel); S.autoShiftR = S.meas.nSlices ? B.autoShift(S.stack, S.seg, S.meas.areasPx) : null;
  }
  function clotSideX() { // mean x of the haematoma relative to the skull midline, on the largest slice (px, + = image right)
    if (!S.meas || !S.meas.nSlices || !S.masks) return null; const z = S.meas.abc ? S.meas.abc.sliceIndex : S.meas.areasPx.indexOf(Math.max(...S.meas.areasPx)), m = S.masks[z], w = S.seg.w, ml = midlineOf(z); if (!ml) return null;
    let sx = 0, n = 0; for (let i = 0; i < m.length; i++) if (m[i]) { sx += B.distFromMidline(ml, i % w, (i / w) | 0); n++; } return n ? sx / n : null;
  }
  function shiftText() {
    const side = (mm) => (mm < 0 ? 'image left' : 'image right'), cs = clotSideX(), pxMm = S.seg.p.pxMm;
    const rel = (mm) => (cs == null || Math.abs(mm) < 1 ? '' : (mm * cs < 0 ? ', away from the haematoma' : ', towards the haematoma side'));
    if (S.shift) { const mm = S.shift.mm, a = Math.abs(mm); return { main: `${fmt(a, 1)} mm to the ${side(mm)}${rel(mm)}`, sub: `measured by hand at slice ${S.shift.z + 1}` + (a >= 5 ? ' - significant (>= 5 mm)' : a < 2 ? ' - none / minimal' : ' - mild (< 5 mm)'), mm, sig: a >= 5 }; }
    const a = S.autoShiftR;
    if (a && a.reliable) { const mm = a.shiftMm, ab = Math.abs(mm); return { main: `about ${fmt(ab, 1)} mm to the ${side(mm)}${rel(mm)}`, sub: `automatic, approximate (septum from the lateral ventricles, ${a.n} slices)` + (ab >= 5 ? ' - possibly significant (>= 5 mm): confirm by hand' : ' - confirm by hand'), mm, sig: ab >= 5 }; }
    return { main: 'not measured', sub: 'automatic estimate unreliable on this series - tap the 📏 Midline shift button, then the septum pellucidum / third ventricle', mm: null, sig: false };
  }
  function ivhText() { const v = S.ivh; if (!v) return { main: '-', sub: '' }; return v.ids.size ? { main: 'suspected', sub: `${v.ids.size} bright region(s), about ${fmt(v.volMl, 1)} mL near the ventricles (shown magenta in the viewer) - confirm on the CT` } : { main: 'not suggested', sub: 'no bright region found in the periventricular zone (blood in a small ventricle can be missed)' }; }
  function ichInputs() { return { age: parseFloat($('ichAge').value), gcs: parseFloat($('ichGcs').value), ivh: $('ichIvh').checked, infra: $('ichInfra').checked, volMl: S.meas ? S.meas.volMl : NaN }; }
  function ichResult() { const o = ichInputs(); if (!(o.age >= 0) || !(o.gcs >= 3 && o.gcs <= 15) || !S.meas) return null; return Object.assign({ o }, B.ichScore(o)); }
  const ICH_TEXT = [
    'Lowest-risk group: in the derivation cohort every patient with a score of 0 survived 30 days.',
    'Low risk. Mortality in published cohorts is about 7-13 %.',
    'Intermediate risk. Reported 30-day mortality is about 30-44 %.',
    'High risk. Reported 30-day mortality is about 56-78 %.',
    'Very high risk. Reported 30-day mortality is about 70-100 %.',
    'Highest risk group: nearly all patients with a score of 5 died within 30 days in the derivation cohort.',
    'Highest risk group (maximum score).'];
  function renderIch() {
    const out = $('ichOut'); if (!S.meas) { out.innerHTML = '<span class="hint">Run the segmentation first.</span>'; return; }
    const sug = S.ivh && S.ivh.ids.size > 0; $('ichIvhHint').textContent = S.ivh ? `(automatic suggestion: ${sug ? 'blood suspected near the ventricles - magenta in the viewer' : 'none found'}; you decide)` : '';
    const r = ichResult(); if (!r) { out.innerHTML = '<span class="hint">Enter age and GCS to get the score. The haematoma volume (' + fmt(S.meas.volMl) + ' mL) is taken from this app.</span>'; return; }
    const P = r.parts, row = (n, v, pts) => `<tr><td>${n}</td><td>${v}</td><td><b>${pts}</b></td></tr>`;
    out.innerHTML = `<div><span class="score">${r.total}</span> / 6 &nbsp; <span class="risk">30-day mortality in published cohorts: ${r.mortality}</span></div>
      <table>${row('GCS', r.o.gcs, P.gcs)}${row('Age', r.o.age + ' y', P.age)}${row('Volume', fmt(r.o.volMl) + ' mL', P.volume)}${row('Intraventricular blood', r.o.ivh ? 'yes' : 'no', P.ivh)}${row('Infratentorial', r.o.infra ? 'yes' : 'no', P.infratentorial)}</table>
      <div>${ICH_TEXT[r.total]}</div>
      <div class="hint">Interpretation: the score ranks groups of patients; it is not an individual prognosis and should not on its own be used to limit treatment. Derived in one centre (1997-98). The volume shown here is a research estimate - recheck it on the scanner (ABC/2) before relying on the 30 mL cut-off.</div>`;
  }
  function viewerTap(ev) {
    if (S.etool && S.etool !== 'region' && S.tool !== 'ruler') return; // brush/erase/grow are handled by pointer events
    const c = $('view'), r = c.getBoundingClientRect(), x = ((ev.clientX - r.left) / r.width) * c.width, y = ((ev.clientY - r.top) / r.height) * c.height;
    if (S.tool === 'ruler') return rulerTap(x, y);
    if (!S.seg) return;
    const w = S.seg.w, h = S.seg.h, wh = w * h, z = S.z; let best = 0, bd = 1e9;
    const x0 = Math.round(x), y0 = Math.round(y);
    for (let dy = -6; dy <= 6; dy++) for (let dx = -6; dx <= 6; dx++) {
      const xx = x0 + dx, yy = y0 + dy; if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      const l = S.seg.labels[z * wh + yy * w + xx]; const dd = dx * dx + dy * dy; if (l && dd < bd) { bd = dd; best = l; }
    }
    if (!best) return;
    if (S.sel.has(best)) S.sel.delete(best); else S.sel.add(best);
    update();
  }

  /* ------------------------------------------------------------------- result */
  /** What was detected for slice geometry, in words: used by the screen, summary, CSV and PDF so they always agree. */
  function geomInfo() {
    const m = S.meas, p = S.seg ? S.seg.p : { spacingMm: effSpacing() }, g = (S.geo && S.geo.resolved) || { src: {} }, nums = frameNums(), sp = m && m.spans ? m.spans : null;
    const est = S.thickSrc && /^estimated/.test(S.thickSrc);
    const thickness = S.thickness ? `${fmt(S.thickness, 2)} mm (${est ? 'ESTIMATED from anatomy, about ±20 %' : S.thickSrc || 'entered'})` : 'not found - ' + (g.src.spacing || 'default').replace(/^per-frame.*/, 'default 5 mm assumed');
    const pitch = S.pitch ? `${fmt(S.pitch, 2)} mm (${S.pitchSrc})` : S.thickness ? `${fmt(S.thickness, 2)} mm (taken equal to thickness: contiguous slices assumed)` : '-';
    let used;
    if (sp) { const mean = sp.reduce((s, x) => s + x, 0) / sp.length; used = `per kept frame ${fmt(Math.min(...sp), 1)} to ${fmt(Math.max(...sp), 1)} mm, mean ${fmt(mean, 2)} mm (viewer image numbers x ${fmt(pitchNow(), 2)} mm)`; }
    else used = `${fmt(p.spacingMm, 2)} mm for every frame (${g.src.spacing || 'entered'})`;
    const imgs = nums ? `${Math.round(Math.min(...nums))}-${Math.round(Math.max(...nums))} (${Math.round(Math.abs(Math.max(...nums) - Math.min(...nums)) + 1)} images), ${S.frames.length} kept` + (S.imgInfo && S.imgInfo.merged ? `, ${S.imgInfo.merged} repeats merged` : '') : null;
    const extent = sp ? sp.reduce((s, x) => s + x, 0) : S.frames.length * p.spacingMm;
    return { thickness, pitch, used, imgs, extent, spans: sp };
  }
  function warningsList() {
    const w = [], g = S.geo.resolved, m = S.meas, seg = S.seg, n = S.frames.length;
    const sp = seg ? seg.p.spacingMm : 5, extentMm = S.meas && S.meas.spans ? S.meas.spans.reduce((s, x) => s + x, 0) : n * sp;
    if (extentMm > 230) w.push(`${n} slices x ${fmt(sp, 1)} mm = ${Math.round(extentMm)} mm, taller than a head (about 150-220 mm). The real slice thickness is probably smaller (for a skull-base-to-vertex series of ${n} slices, roughly ${fmt(170 / n, 1)}-${fmt(220 / n, 1)} mm). Enter the true thickness (and the number of images in the full series) in step 3, otherwise the volume is over-estimated in proportion.`);
    if (hasEdits()) w.push('The outline was edited by hand (brush / eraser / grow), so the +/-5 HU range is not shown.');
    if (g.warnings) w.push(...g.warnings);
    if (g.src.pxAssumed) w.push('Pixel size comes from an assumed skull width; adult intracranial width varies by roughly ±5–8 %, and the volume scales with its square (≈ ±10–16 %). Use the ruler for a measured scale.');
    if (/assum/.test(g.src.spacing)) w.push('Slice spacing is assumed (5 mm). Volume is directly proportional to it.');
    else if (/contiguous/.test(g.src.spacing)) w.push('Spacing taken from the slice thickness assuming no slices were skipped.');
    if (S.mode === 'default' && S.src && S.src.type === 'video' && !+$('gSeries').value) w.push('Evenly spaced sampling; if the video holds more slices than frames, set “slices in the original series” so spacing is corrected.');
    if (n < 6) w.push('Very few slices — a thin-sliced or sparsely sampled haematoma volume is unreliable.');
    const bad = S.intra.map((s, i) => (s.ok ? null : i + 1)).filter(Boolean);
    if (bad.length) w.push(`No skull ring on slice(s) ${bad.join(', ')} — nothing can be segmented there.`);
    if (m && m.nSlices) {
      const idx = m.areasPx.map((a, i) => (a > 0 ? i : -1)).filter((i) => i >= 0);
      if (idx[0] === 0 || idx[idx.length - 1] === n - 1) w.push('Haematoma reaches the first/last captured slice — it may extend beyond the slices captured, so the volume is a minimum.');
      const mPx = Math.round(seg.p.marginMm / seg.p.pxMm) + 2; let touch = false;
      idx.forEach((i) => { const inner = B.erode(S.intra[i].mask, S.stack.w, S.stack.h, mPx); const mk = S.masks[i]; for (let k = 0; k < mk.length; k++) if (mk[k] && !inner[k]) { touch = true; break; } });
      if (touch) w.push('Segmentation reaches the skull margin: skull-adjacent (extra-axial or cortical) blood is cut at the margin and may be under-counted.');
    }
    w.push('Intraventricular blood connected to the clot cannot be separated automatically — tap the region to exclude it if the outline includes it.');
    return w;
  }
  const CHK_ICON = { ok: '✔', warn: '⚠', fail: '✖', na: '–' };
  function checksHtml() {
    const cs = checksNow(); if (!cs.length) return '';
    const bad = cs.filter((c) => c.status === 'warn' || c.status === 'fail').length;
    return `<details class="checks" ${bad ? 'open' : ''}><summary><b>Accuracy checks</b> — ${cs.filter((c) => c.status === 'ok').length} passed${bad ? `, <span class="cw">${bad} to look at</span>` : ''}</summary><ul>${cs.map((c) => `<li class="chk ${c.status}"><span>${CHK_ICON[c.status]}</span><div><b>${c.title}.</b> ${c.text}</div></li>`).join('')}</ul></details>`;
  }

  /* ------------------------------------------------------------------- skull-shape audit of the slice spacing */
  function shapeInfo() {
    if (!S.seg) return null;
    const key = [S.frames.length, S.thickness, S.pitch, spansNow() ? 1 : 0, +$('gSpacing').value, +$('gSeries').value || 0].join('|');
    if (S._shape && S._shape.seg === S.seg && S._shape.key === key) return S._shape.v;
    const seg = S.seg, px = seg.p.pxMm, nums = spansNow() ? frameNums() : null, base = nums ? pitchNow() : effSpacing(), fr = [];
    seg.intra.forEach((o, i) => {
      if (!o || !o.ok) return; const m = o.mask, w = seg.w; let a = 0, x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1;
      for (let k = 0; k < m.length; k++) if (m[k]) { a++; const x = k % w, y = (k / w) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      if (a) fr.push({ i, u: nums ? nums[i] : i, area: a, w: (x1 - x0 + 1) * px, ap: (y1 - y0 + 1) * px });
    });
    let v = B.fitSkull(fr);
    if (v) { const ru = new Set(v.run); v.frames = fr.filter((f) => ru.has(f.u)); v.runIdx = new Set(v.frames.map((f) => f.i)); v.base = base; v.estimate = v.unitMm; v.factor = v.unitMm / base; v.spans = !!nums; v.px = px; }
    else v = { coverage: 'partial', reason: 'too few slices with a skull outline' };
    S._shape = { seg, key, v }; return v;
  }
  /** Compare the spacing in use with the skull shape; when nothing reliable was printed or typed, adopt the shape-based value. */
  /** No per-frame image numbers, but the viewer header gives the series length: spacing = images x thickness / kept frames, checked against the skull model. */
  function anchorStep(v) {
    if (v.spans || !S.seriesCount || !S.frames.length) return false;
    const typed = S.thickSrc === 'entered by you' || S.thickSrc === 'overlay text', nK = S.frames.length;
    const t = typed && S.thickness ? S.thickness : B.snapThickness((v.estimate * nK) / S.seriesCount), a = B.anchorSpacing(S.seriesCount, t, nK, v.estimate);
    if (!a) return false;
    S.anchorInfo = Object.assign({ t, inferred: !typed, N: S.seriesCount, n: nK, model: v.estimate }, a);
    if (!a.agree) return false;
    const sp = Math.round(a.spacing * 100) / 100; if (Math.abs((+$('gSpacing').value || 0) - sp) < 0.005 && !+$('gSeries').value) return false;
    $('gSpacing').value = sp; $('gSeries').value = '';
    if (!typed) { S.thickness = t; S.thickSrc = `inferred: ${S.seriesCount} images in the series, ${nK} kept frames, thickness snapped by the skull model`; }
    if (S.geo) S.geo.src.spacing = `series length: ${S.seriesCount} images × ${t} mm ÷ ${nK} kept frames (confirmed by the skull model)`;
    update(); updateGeoInfo(); S.shapeApplied = true; return true;
  }
  function shapeOptimise() {
    const v = shapeInfo(); if (!v || v.coverage !== 'ok') return v;
    if (anchorStep(v)) return shapeInfo();
    const ratio = v.factor, fine = ratio >= 0.75 && ratio <= 1.33;
    if (fine && S.thickSrc && /^estimated: /.test(S.thickSrc) && v.spans) { // the head-height guess is circular; the measured head proportions are an independent estimate
      const t = B.snapThickness(v.estimate); if (t !== S.thickness) { S.thickness = t; S.thickSrc = 'estimated from skull shape (about ±20 %)'; $('gSpacing').value = t; if (S.geo) S.geo.src.spacing = 'per-frame: viewer image numbers × thickness estimated from skull shape'; S.shapeApplied = true; update(); updateGeoInfo(); return shapeInfo(); }
    }
    if (fine) return v;
    if (S.thickSrc === 'entered by you' || (S.pitch && S.pitchSrc)) return v; // typed or location-derived values are not overridden
    const printed = S.thickSrc === 'overlay text';
    if (printed) return v; // printed thickness that disagrees with the skull: keep it, but flag it (see checks)
    if (v.spans) { // image numbers known, thickness only guessed (or absent): take the shape-based thickness
      const t = B.snapThickness(v.estimate); S.thickness = t; S.thickSrc = 'estimated from skull shape (about ±20 %)'; $('gSpacing').value = t;
      if (S.geo) S.geo.src.spacing = 'per-frame: viewer image numbers × thickness estimated from skull shape';
    } else { // no image numbers: effective spacing per kept frame from the head height
      const e = Math.round(v.estimate * 10) / 10; $('gSpacing').value = e; $('gSeries').value = '';
      S.thickness = e; S.thickSrc = 'estimated from skull shape: spacing per kept frame (about ±20 %)'; if (S.geo) S.geo.src.spacing = 'estimated from skull shape (spacing per kept frame, about ±20 %)';
    }
    update(); updateGeoInfo(); S.shapeApplied = true; return shapeInfo();
  }
  function shapeCheck() {
    const v = shapeInfo(); if (!v) return null;
    if (v.coverage !== 'ok') return { id: 'shape', status: 'na', title: 'Skull shape vs slice thickness', text: `Cannot be judged: ${v.reason}.` };
    const r = v.factor, f = (x) => fmt(x, 2), cur = f(v.base), est = f(v.estimate), unit = v.spans ? 'mm per image' : 'mm per kept frame';
    const head = `A 3-D skull model (ellipsoid, ${fmt(v.W / 10, 1)} × ${fmt(v.AP / 10, 1)} × ${fmt(v.Hexp / 10, 1)} cm: width and length measured, height from head proportions) fitted to the slice outlines (fit error ${fmt(100 * v.relRmse, 0)} %) implies ${est} ${unit}; ${cur} is in use.`;
    if (r >= 0.75 && r <= 1.33) return { id: 'shape', status: 'ok', title: 'Skull shape agrees with the slice thickness', text: `${head} They agree within the ±20 % precision of this check.` };
    if (S.shapeApplied && S.thickSrc && /skull shape/.test(S.thickSrc)) return { id: 'shape', status: 'warn', title: 'Slice spacing taken from skull shape', text: `${head} No thickness was printed or typed, so the spacing was set from the skull shape (about ±20 %). Enter the real value if you know it.` };
    return { id: 'shape', status: 'warn', title: 'Skull shape disagrees with the slice thickness', text: `${head} The head would look ${r < 1 ? 'stretched' : 'flattened'} at ${cur}. Check the thickness, whether the series is complete, and the pixel size; the 3D panel shows the effect.` };
  }

  function anchorCheck() {
    const a = S.anchorInfo; if (!a || spansNow()) return null; const f = (x) => fmt(x, 2);
    const base = `The header says the series has ${a.N} images and the thickness is ${a.inferred ? 'taken as ' : ''}${a.t} mm${a.inferred ? ' (the nearest standard value to what the skull model implies)' : ''}; with ${a.n} kept frames that is ${f(a.anchor)} mm per frame if the video scrolls through the whole series. The skull model gives ${f(a.model)} mm.${a.n > a.N ? ` There are more kept frames than images in the series, so some duplicate frames survived; the result is slightly less certain.` : ''}`;
    return a.agree ? { id: 'anchor', status: 'ok', title: 'Series length confirms the spacing', text: `${base} They agree (within 25 %), so ${f(a.spacing)} mm is used.` }
      : { id: 'anchor', status: 'warn', title: 'Series length and skull model disagree', text: `${base} They differ by more than 25 %: the video may not cover the whole series, or the thickness is wrong. The skull-model value was kept.` };
  }
  function capacityCheck() {
    const v = shapeInfo(); if (!v || v.coverage !== 'ok') return null;
    const H = 2 * v.m * v.base, cap = B.capacityMl(v.W, v.AP, H), lo = 1150, hi = 1750;
    const t = `The fitted skull (${fmt(v.W / 10, 1)} × ${fmt(v.AP / 10, 1)} × ${fmt(H / 10, 1)} cm) encloses about ${Math.round(cap / 10) * 10} mL. Adult head CT series give a cranial capacity of about 1,375 mL (women) to 1,480 mL (men), SD about 110 mL (Alshamrani 2023, 488 CTs).`;
    if (cap >= lo && cap <= hi) return { id: 'capacity', status: 'ok', title: 'Skull capacity is plausible', text: `${t} This one is inside the plausible range, so pixel size and slice spacing are not obviously wrong.` };
    return { id: 'capacity', status: 'warn', title: 'Skull capacity looks implausible', text: `${t} This one is outside ${lo}–${hi} mL: the pixel size (volume scales with its square), the spacing, or the cropped frame may be off. Check the ruler / crop width.` };
  }
  function tiltCheck() {
    const t = S.tilt; if (!t || !S.src || S.src.type !== 'video') return null; const ks = Math.abs(t.scaleRatio - 1) * 100;
    const txt = `Screen edges in the video: rolled ${fmt(t.rollDeg, 1)}° (no effect on volume) and keystone ${fmt(ks, 1)} % (vertical scale differs by that much between the left and right sides).`;
    if (ks < 3 && Math.abs(t.rollDeg) < 15) return { id: 'tilt', status: 'ok', title: 'Camera angle is acceptable', text: `${txt} The resulting area error is below about ${fmt(Math.max(1, 2 * ks), 0)} %, so no perspective correction is applied.` };
    return { id: 'tilt', status: 'warn', title: 'Camera was at a steep angle', text: `${txt} Areas are not corrected for perspective: film the monitor straight on, or expect up to about ${fmt(2 * ks, 0)} % area error.` };
  }
  function uniformCheck() {
    if (!S.meas || !S.stack || spansNow() || S.frames.length < 8) return null;
    if (!S._chg || S._chg.stack !== S.stack) S._chg = { stack: S.stack, d: B.sliceChange(S.stack.slices, S.stack.w, S.stack.h) };
    const n = S.frames.length, sn = B.scrollSensitivity(S.meas.areasMm2, S._chg.d, effSpacing() * n); if (!sn) return null;
    const txt = `No image numbers were readable, so every kept frame is assumed to be the same distance apart (${fmt(sn.equal, 0)} mL). A rough proxy that weights the gaps by the change between neighbouring slices gives ${fmt(sn.weighted, 0)} mL, ${fmt(100 * sn.spread, 0)} % different.`;
    const note = ' That proxy is itself unreliable (on test footage it was off by about 20 %), so this is a warning about uncertainty, not a correction. On a recording with known image numbers, equal spacing came out 25 % low because the scroll was fastest around the clot; on another video it was right.';
    if (sn.spread < 0.12) return { id: 'uniform', status: 'ok', title: 'Result is insensitive to uneven scrolling', text: txt };
    return { id: 'uniform', status: 'warn', title: 'Scroll speed cannot be checked: allow about ±25 %', text: txt + note + ' Scroll one image per step, or use a viewer that shows the image number.' };
  }

  /* ------------------------------------------------------------------- 3-D head shape (visual check of slice thickness) */
  const H3 = { yaw: 0.6, pitch: 0.35, t: null, cloud: null, key: '' };
  function h3Thickness() { return S.thickness || +$('gSpacing').value || effSpacing(); }
  function h3Cloud(k) {
    const seg = S.seg; if (!seg || !S.masks) return null;
    const key = [S.frames.length, (S.meas && S.meas.volMl) || 0, k, spansNow() ? 1 : 0, seg.p.pxMm].join('|'); if (H3.cloud && H3.key === key) return H3.cloud;
    const base = pitchNow() || +$('gSpacing').value || effSpacing(), scale = k / base, sp = spansNow(); // preview thickness k rescales the real per-frame spacing
    const sh0 = shapeInfo(), only = sh0 && sh0.runIdx; // frames outside the fitted head run (face, table, isolated mis-detections) are not drawn
    const intra = seg.intra.map((o, i) => (o && o.ok && (!only || only.has(i)) ? o.mask : null)), hema = S.masks.map((m, i) => (m && intra[i] && m.some((v) => v) ? m : null));
    const nums = sp ? frameNums() : null, zpos = nums ? nums.map((n) => (n - nums[0]) * k) : null; // true position of each frame = image number x spacing (not cumulative spans)
    H3.cloud = B.headCloud(intra, hema, seg.w, seg.h, seg.p.pxMm, sp ? sp.map((x) => x * scale) : null, effSpacing() * scale, 36000, zpos, zpos ? k : 0, true); H3.key = key;
    H3.cov = nums ? (() => { const used = nums.filter((_, i) => intra[i]), all = nums.slice().sort((a, b) => a - b); let gmax = 0; for (let i = 1; i < all.length; i++) gmax = Math.max(gmax, all[i] - all[i - 1]); return { frames: nums.length, first: all[0], last: all[all.length - 1], gmax, used: used.length }; })() : null;
    return H3.cloud;
  }
  function drawProfile(v, k) {
    const c = $('h3dProf'); if (!c) return; const x = c.getContext('2d'), W = c.width, H = c.height; x.clearRect(0, 0, W, H);
    if (!v || v.coverage !== 'ok') { x.fillStyle = '#9aa7b8'; x.font = '13px sans-serif'; x.fillText('Skull-model fit not available for this series' + (v && v.reason ? ': ' + v.reason : ''), 12, H / 2); return; }
    const uref = v.run[0], px2 = v.px * v.px / 100, zData = (u) => (u - uref) * k, zMod = (u) => (u - uref) * v.estimate, z0 = zMod(v.u0), amax = v.amax * px2;
    const lo = Math.min(zMod(v.u0) - v.c, zData(v.frames[0].u)), hi = Math.max(zMod(v.u0) + v.c, zData(v.frames[v.frames.length - 1].u)), L = 38, R = 10, T = 12, B2 = 24;
    const X = (z) => L + ((z - lo) / (hi - lo)) * (W - L - R), Y = (a) => H - B2 - (a / (amax * 1.15)) * (H - B2 - T);
    x.strokeStyle = '#2a3340'; x.lineWidth = 1; x.beginPath(); x.moveTo(L, T); x.lineTo(L, H - B2); x.lineTo(W - R, H - B2); x.stroke();
    x.fillStyle = '#9aa7b8'; x.font = '11px sans-serif'; x.fillText('area cm²', 2, 10); x.fillText('height (mm) →', W - 90, H - 6); x.fillText(String(Math.round(amax)), 6, Y(amax) + 4); x.fillText('0', 24, H - B2 + 4);
    x.strokeStyle = '#7fd1ae'; x.lineWidth = 2; x.beginPath(); let st = false; for (let i = 0; i <= 120; i++) { const z = z0 - v.c + (2 * v.c * i) / 120, a = amax * (1 - ((z - z0) / v.c) ** 2); if (a < 0) continue; if (!st) { x.moveTo(X(z), Y(a)); st = true; } else x.lineTo(X(z), Y(a)); } x.stroke();
    x.fillStyle = '#ff9f5a'; v.frames.forEach((f) => { x.beginPath(); x.arc(X(zData(f.u)), Y(f.area * px2), 2.6, 0, 6.3); x.fill(); });
    x.fillStyle = '#7fd1ae'; x.fillText('skull model', L + 8, T + 8); x.fillStyle = '#ff9f5a'; x.fillText('slices at the preview thickness', L + 90, T + 8);
  }
  function renderHead3d() {
    const box = $('head3d'); if (!box || !box.open || !S.seg) return;
    const cur = h3Thickness(), sl = $('h3dT'); if (H3.t == null) H3.t = cur; sl.value = H3.t; $('h3dTv').textContent = fmt(H3.t, 1) + ' mm';
    const cl = h3Cloud(H3.t), c = $('h3dCanvas'), x = c.getContext('2d'), W = c.width, Hh = c.height; x.clearRect(0, 0, W, Hh);
    if (!cl || !cl.n) { $('h3dInfo').textContent = 'No skull outline available yet — run segmentation first.'; return; }
    const d = cl.dims, R = Math.max(d.wMm, d.apMm, d.hMm, 175) / 2 * 1.12, sc = Math.min(W, Hh) / (2 * R);
    const cy = Math.cos(H3.yaw), sy = Math.sin(H3.yaw), cp = Math.cos(H3.pitch), sp2 = Math.sin(H3.pitch);
    const proj = (px, py, pz) => { const X = px * cy - py * sy, Y = px * sy + py * cy; return [W / 2 + X * sc, Hh / 2 - (pz * cp + Y * sp2) * sc, Y * cp - pz * sp2]; }; // z (scroll direction) is up at pitch 0
    // ghost reference ellipsoid: three orthogonal rings, 140 x 170 x 130 mm
    x.strokeStyle = 'rgba(160,170,185,.45)'; x.lineWidth = 1;
    const mv = shapeInfo(), ax = mv && mv.coverage === 'ok' ? [mv.W / 2, mv.AP / 2, mv.Hexp / 2] : [70, 85, 65]; [[0, 1], [0, 2], [1, 2]].forEach(([i, j]) => { x.beginPath(); for (let a = 0; a <= 64; a++) { const t = (a / 64) * 2 * Math.PI, v = [0, 0, 0]; v[i] = ax[i] * Math.cos(t); v[j] = ax[j] * Math.sin(t); const q = proj(v[0], v[1], v[2]); if (a) x.lineTo(q[0], q[1]); else x.moveTo(q[0], q[1]); } x.stroke(); });
    const pts = cl.pts, zr = Math.max(1, d.hMm / 2);
    for (let pass = 0; pass < 2; pass++) for (let k = 0; k < pts.length; k += 4) {
      if ((pts[k + 3] === 1) !== (pass === 1)) continue;
      if (pts[k + 3] === 2) { const q2 = proj(pts[k], pts[k + 1], pts[k + 2]); x.fillStyle = 'rgba(150,165,190,.35)'; x.fillRect(q2[0], q2[1], 1.3, 1.3); continue; }
      const q = proj(pts[k], pts[k + 1], pts[k + 2]), dep = Math.max(0, Math.min(1, 0.5 + q[2] / (2 * R)));
      if (pass === 0) { const g = Math.round(110 + 120 * dep), b = Math.round(150 + 90 * (0.5 + pts[k + 2] / (2 * zr) * 0.5)); x.fillStyle = `rgb(${g - 20},${g},${Math.min(255, b)})`; x.fillRect(q[0], q[1], 1.6, 1.6); }
      else { x.fillStyle = '#ff4d4d'; x.fillRect(q[0] - 1, q[1] - 1, 2.6, 2.6); }
    }
    x.fillStyle = '#9aa7b8'; x.font = '12px sans-serif'; x.fillText(`W ${fmt(d.wMm, 0)} × AP ${fmt(d.apMm, 0)} × H ${fmt(d.hMm, 0)} mm  (grey outline: ${ax.map((q) => fmt(2 * q, 0)).join(' × ')})`, 8, Hh - 8);
    drawProfile(mv, H3.t);
    const ratio = d.hMm / d.apMm, full = d.hMm >= 90;
    let verdict;
    if (mv && mv.coverage === 'ok') { const q = H3.t / mv.estimate; verdict = q >= 0.75 && q <= 1.33 ? `At ${fmt(H3.t, 1)} mm the slices follow the fitted skull model (model suggests ${fmt(mv.estimate, 2)} mm).` : q < 0.75 ? `At ${fmt(H3.t, 1)} mm the head is flattened against the skull model (it suggests ${fmt(mv.estimate, 2)} mm).` : `At ${fmt(H3.t, 1)} mm the head is stretched against the skull model (it suggests ${fmt(mv.estimate, 2)} mm).`; }
    else if (!full) verdict = 'The series covers only part of the head (height under 9 cm), so the shape cannot be judged — judge the width-to-length shape of the slices instead.';
    else if (ratio < 0.55) verdict = 'Flattened compared with a typical head: the slice thickness may be too small (or the series is incomplete).';
    else if (ratio > 0.98) verdict = 'Taller than a typical head: the slice thickness may be too large.';
    else verdict = 'Proportions are head-like (height/length ' + fmt(ratio, 2) + '; typical 0.6–0.9 for a whole cavity).';
    const sv = mv, shTxt = '';
    const cv = H3.cov, covTxt = cv ? ` Video shows ${cv.frames} of images ${fmt(cv.first, 0)}–${fmt(cv.last, 0)} (${fmt((100 * cv.frames) / (cv.last - cv.first + 1), 0)} %); the viewer skipped up to ${fmt(cv.gmax - 1, 0)} image(s) in a row (about ${fmt((cv.gmax - 1) * H3.t, 0)} mm). Each captured slice is drawn at its true position; faint dots are the skipped images, filled by interpolation for display only.` : '';
    $('h3dInfo').textContent = `Preview ${fmt(H3.t, 1)} mm${Math.abs(H3.t - cur) > 0.01 ? ' (report uses ' + fmt(cur, 2) + ' mm)' : ' = thickness used in the report'}. Intracranial cavity ${fmt(d.wMm / 10, 1)} × ${fmt(d.apMm / 10, 1)} × ${fmt(d.hMm / 10, 1)} cm. ${verdict} Anatomy varies about ±15 %, and slices above or below the cavity are not counted, so treat this as a sanity check, not a measurement.${shTxt}${covTxt}`;
  }
  function initHead3d() {
    const box = $('head3d'), c = $('h3dCanvas'); if (!box) return;
    box.addEventListener('toggle', () => { if (box.open) { H3.t = null; renderHead3d(); } });
    $('h3dT').addEventListener('input', () => { H3.t = +$('h3dT').value; renderHead3d(); });
    $('h3dReset').onclick = () => { H3.t = null; renderHead3d(); };
    $('h3dUse').onclick = () => { if (H3.t > 0) { $('inThick').value = H3.t; $('inThick').dispatchEvent(new Event('input')); H3.t = null; renderHead3d(); } };
    box.querySelectorAll('[data-h3]').forEach((b) => (b.onclick = () => { const m = { side: [Math.PI / 2, 0], front: [0, 0], top: [0, Math.PI / 2], obl: [0.6, 0.35] }[b.dataset.h3]; H3.yaw = m[0]; H3.pitch = m[1]; renderHead3d(); }));
    let drag = null; c.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, mouse: e.pointerType === 'mouse' }; c.setPointerCapture(e.pointerId); });
    c.addEventListener('pointermove', (e) => { if (!drag) return; H3.yaw += (e.clientX - drag.x) * 0.01; if (drag.mouse) H3.pitch = Math.max(-1.5, Math.min(1.5, H3.pitch + (e.clientY - drag.y) * 0.01)); drag.x = e.clientX; drag.y = e.clientY; renderHead3d(); });
    c.addEventListener('pointerup', () => (drag = null)); c.addEventListener('pointercancel', () => (drag = null));
  }
  function renderResult() {
    const el = $('result'); if (!S.meas || !S.geo.resolved) return;
    const m = S.meas, p = S.seg.p, g = S.geo.resolved, abc = m.abc;
    if (!m.nSlices) { el.innerHTML = '<div class="big">0 <small>mL</small></div><p>No haemorrhage region selected. Lower the threshold in Settings, or tap a yellow candidate on the slice viewer.</p>'; return; }
    const sens = S.sens ? `${fmt(S.sens.lo)} – ${fmt(S.sens.hi)} mL` : (hasEdits() ? 'n/a (hand-edited)' : 'computing…');
    const cm = (v) => fmt(v / 10, 1);
    const warns = warningsList(), sh = shiftText(), iv = ivhText(), gi = geomInfo();
    el.innerHTML = `
      <div class="big">${fmt(m.volMl)} <small>mL</small></div>
      <div class="hint">Planimetric volume: Σ(area × slice spacing) over ${m.nSlices} slice(s) — ${gi.spans ? 'per-frame spacing from image numbers' : fmt(p.spacingMm, 2) + ' mm each'}${S.thickness ? '; thickness ' + fmt(S.thickness, 2) + ' mm' : ''}</div>
      <div class="cards">
        <div class="card"><b>ABC/2 (Kothari) for comparison</b><span>${abc ? fmt(abc.volMl) : '–'} mL</span><br><small>${abc ? `${cm(abc.Amm)} × ${cm(abc.Bmm)} × ${cm(abc.Cmm)} cm` : ''}</small></div>
        <div class="card"><b>Threshold sensitivity (±5 HU)</b><span>${sens}</span></div>
        <div class="card"><b>Largest slice</b><span>${abc ? 'slice ' + (abc.sliceIndex + 1) : '–'}</span><br><small>${abc ? fmt(m.areasMm2[abc.sliceIndex] / 100, 1) + ' cm²' : ''}</small></div>
        <div class="card"><b>Pixel size</b><span>${p.pxMm.toFixed(3)} mm/px</span><br><small>${g.src.px}</small></div>
        <div class="card"><b>Slice thickness</b><span>${S.thickness ? fmt(S.thickness, 2) + ' mm' : 'not found'}</span><br><small>${gi.thickness}</small></div>
        <div class="card"><b>Slice spacing used</b><span>${gi.spans ? fmt(Math.min(...gi.spans), 1) + '–' + fmt(Math.max(...gi.spans), 1) + ' mm' : fmt(p.spacingMm, 2) + ' mm'}</span><br><small>${gi.used}${gi.imgs ? '<br>images ' + gi.imgs : ''}</small></div>
        <div class="card"><b>≥ 30 mL?</b><span>${m.volMl >= 30 ? 'yes' : 'no'}</span><br><small>ICH-score volume cut-off</small></div>
        <div class="card find"><b>Midline shift</b><span>${sh.main}</span><br><small>${sh.sub}</small></div>
        <div class="card find"><b>Intraventricular extension</b><span>${iv.main}</span><br><small>${iv.sub}</small></div>
      </div>
      <ul>${warns.map((x) => `<li class="warn">${x}</li>`).join('')}</ul>
      ${checksHtml()}
      <div class="disc">Research prototype, not a medical device and not clinically validated. Intended to support — never replace — review of the CT by a clinician. Estimates come from displayed grey levels in a recorded image.</div>`;
  }
  function summaryText() {
    const m = S.meas, p = S.seg.p, g = S.geo.resolved, a = m.abc;
    return [`CT-BeHaVe v${B.version} — intracerebral haemorrhage volume estimate (research prototype, not a medical device)`,
      `Volume (planimetric): ${fmt(m.volMl)} mL${S.sens ? ` (threshold ±5 HU: ${fmt(S.sens.lo)}–${fmt(S.sens.hi)} mL)` : ''}`,
      a ? `ABC/2: ${fmt(a.volMl)} mL  (A ${fmt(a.Amm / 10)} × B ${fmt(a.Bmm / 10)} × C ${fmt(a.Cmm / 10)} cm)` : '',
      `Slices: ${S.frames.length} used, haematoma on ${m.nSlices}; thickness ${S.thickness ? fmt(S.thickness, 2) + ' mm' : 'not found'}; spacing ${geomInfo().used}; pixel ${p.pxMm.toFixed(3)} mm (${g.src.px}); threshold grey ${S.seg.thr.toFixed(0)}`,
      `Midline shift: ${shiftText().main} (${shiftText().sub})`, `Intraventricular extension: ${ivhText().main}${$('ichIvh').checked ? ' (marked present)' : ''}`, (() => { const r = ichResult(); return r ? `ICH score ${r.total}/6 - 30-day mortality in published cohorts ${r.mortality}` : ''; })(),
      'Checks: ' + checksNow().map((c) => `${c.status.toUpperCase()} ${c.title}`).join('; '),
      'Caveats: ' + warningsList().join(' | ')].filter(Boolean).join('\n');
  }

  /* ---------- PDF report ---------- */
  const LOGO_KEY = 'behave-logo';
  function defaultLogo() { // the COPHE lab drawing shipped with the app (assets/cophe-logo.jpg)
    return new Promise((res) => { const im = new Image(); im.onload = () => { const c = document.createElement('canvas'); c.width = im.width; c.height = im.height; const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(im, 0, 0); res(c); }; im.onerror = () => { const c = document.createElement('canvas'); c.width = c.height = 10; c.getContext('2d').fillStyle = '#fff'; c.getContext('2d').fillRect(0, 0, 10, 10); res(c); }; im.src = 'assets/cophe-logo.jpg'; });
  }
  function logoCanvas() {
    return new Promise((res) => {
      let u = null; try { u = localStorage.getItem(LOGO_KEY); } catch (e) { /* no storage */ }
      if (!u) return defaultLogo().then(res);
      const im = new Image(); im.onload = () => { const c = document.createElement('canvas'); c.width = im.width; c.height = im.height; const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(im, 0, 0); res(c); }; im.onerror = () => defaultLogo().then(res); im.src = u;
    });
  }
  function setLogoFile(file) {
    const r = new FileReader(); r.onload = () => { const im = new Image(); im.onload = () => { const k = Math.min(1, 400 / Math.max(im.width, im.height)), c = document.createElement('canvas'); c.width = Math.round(im.width * k); c.height = Math.round(im.height * k); const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(im, 0, 0, c.width, c.height); try { localStorage.setItem(LOGO_KEY, c.toDataURL('image/jpeg', 0.9)); } catch (e) { /* keep for this session only */ } toast('Logo set for the PDF report'); }; im.src = r.result; }; r.readAsDataURL(file);
  }
  /** One slice as a JPEG data URL: grey CT with the selected haematoma outlined in red. */
  function sliceJpeg(z, scale) {
    const w = S.stack.w, h = S.stack.h, g = S.stack.slices[z], m = S.masks[z], c = document.createElement('canvas'); c.width = w * scale; c.height = h * scale; const x = c.getContext('2d');
    const t = document.createElement('canvas'); t.width = w; t.height = h; const tx = t.getContext('2d'), im = tx.createImageData(w, h);
    for (let i = 0, j = 0; i < w * h; i++, j += 4) { im.data[j] = im.data[j + 1] = im.data[j + 2] = g[i]; im.data[j + 3] = 255; }
    tx.putImageData(im, 0, 0); x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high'; x.drawImage(t, 0, 0, c.width, c.height);
    x.fillStyle = '#ff1f1f';
    for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) { const i = yy * w + xx; if (m[i] && (!m[i - 1] || !m[i + 1] || !m[i - w] || !m[i + w] || xx === 0 || yy === 0)) x.fillRect(xx * scale, yy * scale, scale, scale); }
    return { url: c.toDataURL('image/jpeg', 0.92), w: c.width, h: c.height };
  }
  async function makePdf() {
    if (!S.meas || !S.geo.resolved || !S.seg) { toast('Run the segmentation first.'); return; }
    const P = window.BEHaVEPdf, pdf = new P.Pdf(), m = S.meas, p = S.seg.p, g = S.geo.resolved, a = m.abc, W = P.W, M = 40, teal = [11, 79, 108], red = [200, 30, 30], grey = [90, 90, 90];
    const caseId = $('repCase').value.trim(), lab = $('repLab').value.trim(), now = new Date();
    const lg = await logoCanvas(), lgJ = lg.toDataURL('image/jpeg', 0.92), lh = 54, lw = Math.min(90, (lg.width / lg.height) * lh);
    const header = (title) => {
      pdf.image(lgJ, lg.width, lg.height, M, 30, lw, lh); const tx = M + lw + 12;
      pdf.text('CT-BeHaVe', tx, 52, { size: 20, bold: true, color: teal }); pdf.text(title, tx, 68, { size: 11, color: grey }); if (lab) pdf.text(lab, tx, 82, { size: 9, color: grey });
      pdf.line(M, 94, W - M, 94, { width: 1.2, color: teal });
    };
    const footer = (n, N) => { pdf.line(M, 800, W - M, 800, { width: 0.4, color: [180, 180, 180] }); pdf.text('Research prototype - not a medical device - not clinically validated. Check every outline against the CT.', M, 814, { size: 7.5, color: grey }); pdf.text(`CT-BeHaVe v${B.version} - page ${n}/${N}`, W - M, 814, { size: 7.5, color: grey, align: 'right' }); };
    const idx = []; for (let z = 0; z < m.areasPx.length; z++) if (m.areasPx[z] > 0) idx.push(z);
    const cols = 3, rowsPer = 4, perPage = cols * rowsPer, gap = 10, cw = (W - 2 * M - gap * (cols - 1)) / cols, ch = 150, total = 1 + Math.ceil(idx.length / perPage);
    // ---- page 1: summary
    header('Intracerebral haemorrhage volume report');
    const gi = geomInfo();
    let y = 118; pdf.text(`Date: ${now.toLocaleString()}`, M, y, { size: 9.5 }); if (caseId) pdf.text(`Case: ${caseId}`, W - M, y, { size: 9.5, bold: true, align: 'right' });
    y += 14; pdf.text(`Source: ${S.src ? S.src.name || S.src.type : ''} - ${S.frames.length} slices used, haematoma on ${m.nSlices}`, M, y, { size: 9.5, color: grey });
    y += 30; pdf.text('Haematoma volume (planimetric)', M, y, { size: 11, bold: true }); y += 36; pdf.text(`${fmt(m.volMl)} mL`, M, y, { size: 34, bold: true, color: red });
    if (S.sens) pdf.text(`threshold +/-5 HU: ${fmt(S.sens.lo)} - ${fmt(S.sens.hi)} mL`, M + 190, y - 4, { size: 10, color: grey });
    pdf.text(m.volMl >= 30 ? 'At or above the 30 mL ICH-score cut-off' : 'Below the 30 mL ICH-score cut-off', M + 190, y + 12, { size: 10, color: grey });
    y += 28;
    const rows = [
      ['ABC/2 (Kothari) for comparison', a ? `${fmt(a.volMl)} mL  (A ${fmt(a.Amm / 10, 1)} x B ${fmt(a.Bmm / 10, 1)} x C ${fmt(a.Cmm / 10, 1)} cm)` : '-'],
      ['Largest slice', a ? `slice ${a.sliceIndex + 1}, ${fmt(m.areasMm2[a.sliceIndex] / 100, 1)} cm2` : '-'],
      ['Slice thickness', gi.thickness],
      ['Interslice distance', gi.pitch],
      ['Spacing used', gi.used],
      ...(gi.imgs ? [['Images covered', gi.imgs]] : []),
      ['Pixel size', `${p.pxMm.toFixed(3)} mm/px  (${g.src.px})`], ['Pixel size source', String(g.src.px).slice(0, 90)],
      ['Segmentation threshold', `grey ${S.seg.thr.toFixed(0)} (assumed window W80/L40)`],
    ];
    rows.forEach(([k, v], ri) => { pdf.rect(M, y - 11, W - 2 * M, 18, { fill: ri % 2 ? [255, 255, 255] : [244, 248, 250] }); pdf.text(k, M + 6, y + 2, { size: 9.5, bold: true }); pdf.text(v.length > 62 ? v.slice(0, v.indexOf('(') > 0 ? v.indexOf('(') : 62).trim() : v, M + 190, y + 2, { size: 9.5 }); y += 18; });
    y += 10; pdf.text('Findings', M, y, { size: 11, bold: true, color: teal }); y += 14;
    const shT = shiftText(), ivT = ivhText(), ich = ichResult();
    y = pdf.para(`Midline shift: ${shT.main} - ${shT.sub}.`, M, y, W - 2 * M, { size: 9.5, bold: shT.sig }) + 1;
    y = pdf.para(`Intraventricular extension: ${$('ichIvh').checked ? 'PRESENT (marked by the reader)' : 'not marked'}; automatic suggestion: ${ivT.main}${ivT.sub ? ' - ' + ivT.sub : ''}.`, M, y, W - 2 * M, { size: 9.5 }) + 1;
    if (ich) { y = pdf.para(`ICH score ${ich.total}/6 (GCS ${ich.o.gcs} = ${ich.parts.gcs}, age ${ich.o.age} y = ${ich.parts.age}, volume ${fmt(ich.o.volMl)} mL = ${ich.parts.volume}, IVH = ${ich.parts.ivh}, infratentorial = ${ich.parts.infratentorial}). 30-day mortality in published cohorts: ${ich.mortality}.`, M, y, W - 2 * M, { size: 9.5, bold: true }) + 1; y = pdf.para('The ICH score ranks groups of patients; it is not an individual prognosis and should not on its own be used to limit treatment.', M, y, W - 2 * M, { size: 8.5, color: grey }) + 1; }
    { const cs = checksNow(); if (cs.length) { y += 12; pdf.text('Accuracy checks', M, y, { size: 11, bold: true, color: teal }); y += 14;
      pdf.text(`${cs.filter((c) => c.status === 'ok').length} of ${cs.length} passed`, M, y, { size: 9, color: grey }); y += 12;
      for (const c of cs) if (c.status === 'warn' || c.status === 'fail') y = pdf.para((c.status === 'fail' ? '[FAIL] ' : '[CHECK] ') + c.title + ': ' + c.text, M, y, W - 2 * M, { size: 8.5, color: grey }) + 2; } }
    y += 12; pdf.text('Caveats', M, y, { size: 11, bold: true, color: teal }); y += 14;
    for (const w of warningsList()) y = pdf.para('- ' + w.replace(/<[^>]+>/g, ''), M, y, W - 2 * M, { size: 9, color: grey }) + 2;
    y += 8; pdf.text('Method', M, y, { size: 11, bold: true, color: teal }); y += 14;
    y = pdf.para('Skull and intracranial space are found on each slice; voxels above a grey-level threshold set ' + (p.threshMode === 'auto' ? p.dHU + ' HU over the parenchyma peak' : 'manually (' + p.threshMode + ')') + ' are kept as candidate blood; connected regions across slices are selected (largest by default, or as tapped by the operator). Volume = sum of (outlined area x slice spacing). The slice images that follow show the selected haematoma outlined in red.', M, y, W - 2 * M, { size: 9 });
    footer(1, total);
    // ---- slice pages
    for (let k = 0; k < idx.length; k++) {
      if (k % perPage === 0) { pdf.addPage(); header(`Slices with haematoma (outlined in red) - ${k + 1} to ${Math.min(k + perPage, idx.length)} of ${idx.length}`); }
      const z = idx[k], pos = k % perPage, cx = M + (pos % cols) * (cw + gap), cy = 108 + Math.floor(pos / cols) * (ch + 34);
      const j = sliceJpeg(z, 2), sc = Math.min(cw / j.w, ch / j.h), iw = j.w * sc, ih = j.h * sc;
      pdf.rect(cx, cy, cw, ch, { fill: [0, 0, 0] }); pdf.image(j.url, j.w, j.h, cx + (cw - iw) / 2, cy + (ch - ih) / 2, iw, ih);
      pdf.text(`Slice ${z + 1}`, cx, cy + ch + 11, { size: 9, bold: true }); pdf.text(`${fmt(m.areasMm2[z] / 100, 2)} cm2 - ${fmt((m.areasMm2[z] * (m.spans ? m.spans[z] : p.spacingMm)) / 1000, 2)} mL`, cx + cw, cy + ch + 11, { size: 8.5, color: grey, align: 'right' });
      if ((k + 1) % perPage === 0 || k === idx.length - 1) footer(2 + Math.floor(k / perPage), total);
      await new Promise((r) => setTimeout(r, 0)); // keep the page responsive
    }
    const bytes = pdf.build(), name = `CT-BeHaVe-report-${now.toISOString().slice(0, 10)}.pdf`;
    const a2 = document.createElement('a'); a2.href = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' })); a2.download = name; document.body.appendChild(a2); a2.click(); a2.remove(); setTimeout(() => URL.revokeObjectURL(a2.href), 4000);
    toast('PDF report saved');
  }
  function download(name, text, type) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  function csv() {
    const p = S.seg.p, rows = ['slice,frame_time_s,haematoma_area_px,haematoma_area_mm2,slab_volume_mL,span_mm,viewer_image_no'];
    S.meas.areasPx.forEach((a, i) => rows.push([i + 1, S.frames[i].t != null && S.src.type === 'video' ? S.frames[i].t.toFixed(3) : '', a, S.meas.areasMm2[i].toFixed(2), ((S.meas.areasMm2[i] * (S.meas.spans ? S.meas.spans[i] : p.spacingMm)) / 1000).toFixed(4), S.meas.spans ? S.meas.spans[i].toFixed(2) : p.spacingMm.toFixed(2), S.frames[i].imgNo != null ? Math.round(S.frames[i].imgNo) : ''].join(',')));
    rows.push(`total,,,,${S.meas.volMl.toFixed(3)},,`, `# pixel_mm=${p.pxMm.toFixed(4)} spacing_mm=${S.meas.spans ? 'per-frame(see span_mm)' : p.spacingMm.toFixed(3)} thickness_mm=${S.thickness || ''} interslice_mm=${S.pitch || S.thickness || ''} threshold_grey=${S.seg.thr.toFixed(1)}`);
    return rows.join('\n');
  }

  /* ------------------------------------------------------------ default / wire */
  async function runDefault() {
    if (!S.src) return;
    $('btnDefault').disabled = true;
    try {
            if (S.src.type === 'video') { setMode('auto'); $('dupAuto').checked = true; $('dupThr').disabled = true; $('fps').value = 30; $('fpsO').textContent = 30; S.fpsUser = false; S.nativeFps = null; }
      document.querySelector('input[name=gmode][value=extract]').checked = true; applyGeoMode();
      await autoCrop(true); computeWork();
      if (S.src.type === 'live') { if (S.frames.length < 2) { toast('Capture at least 2 slices first.'); $('btnDefault').disabled = false; return; } }
      else await extract();
      if (S.frames.length >= 2) { await segment(); try { S.shapeApplied = false; shapeOptimise(); } catch (e) { console.warn('shape check', e); } $('s5').scrollIntoView({ behavior: 'smooth' }); }
    } finally { $('btnDefault').disabled = false; }
  }

  function wire() {
    $('ver').textContent = B.version;
    { const m = location.hostname.match(/^([^.]+)\.github\.io$/), r = location.pathname.split('/')[1]; if (m && r) $('ghLink').href = `https://github.com/${m[1]}/${r}`; }
    $('inRecord').onchange = (e) => e.target.files[0] && loadVideo(e.target.files[0]);
    $('inVideo').onchange = (e) => e.target.files[0] && loadVideo(e.target.files[0]);
    $('inImages').onchange = (e) => loadImages(e.target.files);
    $('inDicom').onchange = (e) => loadDicom(e.target.files); $('inDicomDir').onchange = (e) => loadDicom(e.target.files);
    $('btnLive').onclick = startLive; $('btnLiveStop').onclick = () => { stopLive(); $('videoWrap').hidden = true; };
    $('btnLiveShot').onclick = captureCurrent;
    ['cropL', 'cropR', 'cropT', 'cropB'].forEach((i) => ($(i).oninput = onCropSlider));
    initCropDrag();
    $('btnLockCrop').onclick = () => { const f = $('cropFrame'); f.classList.toggle('locked'); $('btnLockCrop').textContent = f.classList.contains('locked') ? '🔒 Frame locked (tap to unlock)' : '🔓 Lock frame'; };
    $('btnAutoCrop').onclick = () => autoCrop(false);
    $('btnFullCrop').onclick = () => { S.crop = { x0: 0, y0: 0, x1: 1, y1: 1 }; syncSliders(); drawCrop(); };
    $('btnGrab').onclick = () => { const v = $('video'); if (v.videoWidth) { S.preview = fullCanvas(v, v.videoWidth, v.videoHeight, 960); drawCrop(); autoCrop(true); } };
    document.querySelectorAll('input[name=slmode]').forEach((r) => (r.onchange = () => setMode(r.value)));
    $('gSpacing').addEventListener('input', () => {
      const v = +$('gSpacing').value; if (!(v > 0)) return;
      S.userThick = v; $('inThick').value = v;
      // the entered number is the slice thickness / centre-to-centre distance: it replaces whatever OCR or inference gave, and every report follows it
      S.thickness = v; S.pitch = null; S.pitchSrc = null; S.thickSrc = 'entered by you'; S.useSpans = !!frameNums();
      if (S.geo) S.geo.src.spacing = S.useSpans ? 'per-frame: viewer image numbers × thickness entered by you' : 'entered by you';
      updateGeoInfo(); if (S.seg) update();
    });
    initHead3d();
    $('inThick').addEventListener('input', () => {
      const v = +$('inThick').value;
      if (v > 0) { $('gSpacing').value = v; $('gSpacing').dispatchEvent(new Event('input')); }
      else { S.userThick = null; if (S.thickSrc === 'entered by you') { S.thickness = S.thickSrc = null; S.useSpans = false; updateGeoInfo(); } } // blank = back to auto-detect
    });
    $('gSeries').addEventListener('input', () => { updateGeoInfo(); if (S.seg) update(); });
    $('dupAuto').onchange = () => ($('dupThr').disabled = $('dupAuto').checked); $('dupThr').disabled = true;
    $('fps').oninput = () => { S.fpsUser = true; $('fpsO').textContent = $('fps').value; }; $('dupThr').oninput = () => ($('dupO').textContent = (+$('dupThr').value).toFixed(3));
    $('btnExtract').onclick = extract; $('btnCancel').onclick = () => { S.cancel = true; }; $('btnCapture').onclick = captureCurrent;
    $('btnClearFrames').onclick = () => { S.frames = []; renderStrip(); resetResults(); };
    document.querySelectorAll('input[name=gmode]').forEach((r) => (r.onchange = applyGeoMode));
    ['gSpacing', 'gSeries'].forEach((i) => ($(i).oninput = updateGeoInfo));
    $('btnOcr').onclick = runOcr; $('btnRuler').onclick = startRuler;
    $('btnSegment').onclick = segment; $('manG').oninput = () => { $('manGO').textContent = $('manG').value; document.querySelector('input[name=tmode][value=manual]').checked = true; };
    $('slider').oninput = () => { S.z = +$('slider').value; renderViewer(); };
    $('prev').onclick = () => { S.z = Math.max(0, S.z - 1); $('slider').value = S.z; renderViewer(); };
    $('next').onclick = () => { S.z = Math.min(S.frames.length - 1, S.z + 1); $('slider').value = S.z; renderViewer(); };
    ['tIntra', 'tCand', 'opac'].forEach((i) => ($(i).oninput = renderViewer));
    $('view').addEventListener('click', viewerTap); initEdit();
    window.addEventListener('keydown', (e) => { if (e.target.tagName === 'INPUT' && e.target.type !== 'range') return; if (e.key === 'ArrowLeft') $('prev').click(); if (e.key === 'ArrowRight') $('next').click(); });
    $('btnDefault').onclick = runDefault;
    $('btnCopy').onclick = async () => { try { await navigator.clipboard.writeText(summaryText()); toast('Summary copied'); } catch (e) { download('behave-summary.txt', summaryText(), 'text/plain'); } };
    ['ichAge', 'ichGcs', 'ichInfra'].forEach((id) => { $(id).oninput = $(id).onchange = renderIch; }); $('ichIvh').onchange = () => { S.ivhUser = $('ichIvh').checked; renderIch(); }; $('tMid').onchange = renderViewer;
    $('btnPdf').onclick = () => makePdf().catch((e) => toast('PDF failed: ' + e.message, 6000));
    $('repLogo').onchange = (e) => e.target.files[0] && setLogoFile(e.target.files[0]);
    $('repLogoClear').onclick = () => { try { localStorage.removeItem(LOGO_KEY); } catch (e) { /* none */ } toast('Default mark restored'); };
    $('btnCsv').onclick = () => S.meas && download('behave-slices.csv', csv(), 'text/csv');
    $('btnPng').onclick = () => { const c = document.createElement('canvas'); c.width = S.W * 2; c.height = S.H * 2; const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage($('view'), 0, 0, c.width, c.height); c.toBlob((b) => { const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = `behave-slice-${S.z + 1}.png`; a.click(); }); };
    setMode('auto'); drawCrop();
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  wire();
})();
