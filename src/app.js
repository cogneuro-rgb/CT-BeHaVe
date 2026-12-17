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
  async function loadVideo(file) {
    stopLive();
    const v = $('video'); if (v.dataset.url) URL.revokeObjectURL(v.dataset.url);
    v.dataset.url = URL.createObjectURL(file); v.srcObject = null; v.src = v.dataset.url; v.muted = true;
    $('videoWrap').hidden = false; $('liveRow').hidden = true;
    try {
      await once(v, 'loadedmetadata', 15000);
      if (!isFinite(v.duration)) { v.currentTime = 1e7; await once(v, 'durationchange', 4000).catch(() => {}); await once(v, 'seeked', 4000).catch(() => {}); v.currentTime = 0; }
      await seek(v, v.duration * 0.5);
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
    if (!keepFrames) { S.frames = []; resetResults(); }
    unlock('s2'); $('btnDefault').disabled = false;
    S.crop = { x0: 0, y0: 0, x1: 1, y1: 1 };
    autoCrop(true);
    $('s2').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  function resetResults() {
    S.stack = S.intra = S.seg = S.masks = S.meas = S.sens = null; S.sel = new Set(); renderStrip(); $('result').innerHTML = '';
    ['s3', 's4', 's5'].forEach((i) => $(i).classList.add('locked'));
  }

  /* --------------------------------------------------------------------- crop */
  function drawCrop() {
    const c = $('cropCanvas'), p = S.preview; if (!p) return;
    c.width = p.width; c.height = p.height;
    const x = c.getContext('2d'); x.drawImage(p, 0, 0);
    const { x0, y0, x1, y1 } = S.crop, W = c.width, H = c.height;
    x.fillStyle = 'rgba(0,0,0,.55)';
    x.fillRect(0, 0, W, y0 * H); x.fillRect(0, y1 * H, W, H - y1 * H); x.fillRect(0, y0 * H, x0 * W, (y1 - y0) * H); x.fillRect(x1 * W, y0 * H, W - x1 * W, (y1 - y0) * H);
    x.strokeStyle = '#6fe3d3'; x.lineWidth = Math.max(2, W / 300); x.strokeRect(x0 * W, y0 * H, (x1 - x0) * W, (y1 - y0) * H);
  }
  function syncSliders() { $('cropL').value = S.crop.x0 * 100; $('cropR').value = S.crop.x1 * 100; $('cropT').value = S.crop.y0 * 100; $('cropB').value = S.crop.y1 * 100; }
  function autoCrop(silent) {
    const p = S.preview; if (!p) return;
    const k = Math.min(1, 320 / p.width), c = document.createElement('canvas'); c.width = Math.round(p.width * k); c.height = Math.round(p.height * k);
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(p, 0, 0, c.width, c.height);
    const g = B.rgbaToGray(x.getImageData(0, 0, c.width, c.height).data, c.width * c.height);
    const box = B.autoCropBox(g, c.width, c.height);
    S.crop = { x0: box.x0, y0: box.y0, x1: box.x1, y1: box.y1 };
    syncSliders(); drawCrop();
    if (!silent) toast(box.found ? 'CT image located — adjust the sliders if needed.' : 'Could not find the skull automatically; using the full frame.');
  }
  function onCropSlider() {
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
  function progress(frac, text) { $('exBar').hidden = frac == null; if (frac != null) $('exBar').value = frac * 100; $('exProg').textContent = text || ''; if (frac != null) $('exProg').scrollIntoView({ block: 'nearest' }); }

  async function extract() {
    if (!S.src) return;
    $('btnExtract').disabled = true; $('btnCancel').hidden = false; computeWork(); S.frames = []; resetResults();
    try {
      if (S.src.type === 'images') await extractImages();
      else if (S.src.type === 'video') {
        if (S.mode === 'auto') await extractAuto(); else if (S.mode === 'default') await extractDefault();
        else { toast('Manual mode: scrub the video and press “Capture current frame as slice”.'); }
      }
    } catch (e) { console.error(e); if (e.message !== 'cancelled') toast('Extraction failed: ' + e.message + '. Try Manual mode, or a shorter / MP4 video.', 7000); }
    progress(null, ''); $('btnExtract').disabled = false; $('btnCancel').hidden = true; afterFrames();
  }
  async function extractImages() {
    const files = S.src.files;
    for (let i = 0; i < files.length; i++) {
      const bm = await createImageBitmap(files[i]); S.frames.push({ t: i, fileIndex: i, gray: grabGray(bm) }); bm.close();
      progress((i + 1) / files.length, `image ${i + 1}/${files.length}`); if (i % 4 === 3) await tick();
    }
  }
  async function extractAuto() {
    const v = $('video'), fps = +$('fps').value, n = Math.min(600, Math.max(2, Math.floor(v.duration * fps))), samples = [];
    const times = Array.from({ length: n }, (_, i) => ((i + 0.5) / n) * v.duration);
    await playSample(v, times, (t) => { const g = grabGray(v), f = B.frameSignature(g, S.W, S.H); samples.push({ t, gray: g, sig: f.sig, sharp: f.sharp }); },
      (fr) => progress(fr, `sampling ${Math.round(fr * 100)} %`));
    if (samples.length < 2) throw new Error('no frames could be read from this video');
    const idx = B.selectDistinct(samples, { thr: $('dupAuto').checked ? 'auto' : +$('dupThr').value, maxFrames: 120 });
    if ($('dupAuto').checked) { $('dupThr').value = Math.min(5, idx.thr).toFixed(1); $('dupO').textContent = idx.thr.toFixed(2); }
    S.frames = idx.map((i) => ({ t: samples[i].t, gray: samples[i].gray }));
    S.autoStats = { sampled: samples.length, kept: idx.length, thr: idx.thr };
    if (idx.length < 4) { S.frames = []; await extractDefault(); S.autoStats = null; toast('Too few distinct slices detected — fell back to evenly spaced frames.'); }
  }
  async function extractDefault() {
    const v = $('video'), n = Math.max(4, Math.min(120, +$('nDefault').value || 24)), ts = B.uniformTimes(v.duration, n);
    await playSample(v, ts, (t) => S.frames.push({ t, gray: grabGray(v) }), (fr) => progress(fr, `slice ${S.frames.length}/${n}`));
  }
  function captureCurrent() {
    const v = $('video'); if (!S.src) return;
    if (!S.W) computeWork();
    S.frames.push({ t: S.src.type === 'live' ? null : v.currentTime, gray: grabGray(v) });
    afterFrames(true);
  }
  function afterFrames(quiet) {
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
    const a = S.autoStats && S.mode === 'auto' && S.src && S.src.type === 'video' ? ` (from ${S.autoStats.sampled} sampled frames)` : '';
    $('stripInfo').textContent = S.frames.length ? `${S.frames.length} slices${a}. Tap × to drop a bad frame (blur, glare, wrong series). Each kept frame is treated as the next slice.` : '';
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
    if (assume) { $('gSpacing').value = 5; $('gW').value = 80; $('gL').value = 40; $('gHead').value = 130; $('gSeries').value = ''; $('gCropW').value = ''; }
    ['gSpacing', 'gW', 'gL', 'gHead', 'gSeries'].forEach((i) => ($(i).disabled = assume));
    $('lblCropW').hidden = m !== 'manual'; $('btnOcr').hidden = m !== 'extract'; $('btnRuler').hidden = assume;
    updateGeoInfo();
  }
  function effSpacing() {
    const base = +$('gSpacing').value || 5, series = +$('gSeries').value;
    return series > 0 && S.frames.length ? base * (series / S.frames.length) : base;
  }
  function updateGeoInfo() {
    const e = effSpacing(); $('geoInfo').textContent = `Effective slice spacing used: ${fmt(e, 2)} mm` + (S.ocrInfo && S.ocrInfo.summary ? ' · ' + S.ocrInfo.summary : '');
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
  async function runOcr() {
    if (!S.frames.length) return toast('Extract slices first.');
    if (S.src.type === 'live') { $('geoInfo').textContent = 'OCR needs a video file or images, not live capture.'; return; }
    $('btnOcr').disabled = true; $('geoInfo').textContent = 'Starting offline OCR…';
    try {
      const w = await getOcr(), n = S.frames.length;
      const picks = [...new Set([0, 1, Math.floor(n / 2), Math.floor(n / 2) + 1, n - 2, n - 1].filter((i) => i >= 0 && i < n))].sort((a, b) => a - b);
      const items = [];
      for (let k = 0; k < picks.length; k++) {
        $('geoInfo').textContent = `Reading overlay text… ${k + 1}/${picks.length}`;
        const c = await frameCanvasForOcr(picks[k]), r = await w.recognize(c);
        items.push({ index: picks[k], text: r.data.text, info: B.parseOverlayText(r.data.text) });
      }
      const comb = B.combineOverlay(items); S.ocrInfo = { items, comb };
      const found = [];
      if (comb.spacingMm) { $('gSpacing').value = +comb.spacingMm.toFixed(2); $('gSeries').value = ''; found.push(`spacing ${fmt(comb.spacingMm, 2)} mm (from slice locations)`); S.geo.src.spacing = 'overlay slice locations'; }
      else if (comb.thicknessMm) { $('gSpacing').value = comb.thicknessMm; found.push(`thickness ${comb.thicknessMm} mm`); S.geo.src.spacing = 'overlay slice thickness (frames assumed contiguous)'; }
      if (comb.win && comb.win.W) { $('gW').value = comb.win.W; $('gL').value = comb.win.L; found.push(`window W${comb.win.W}/L${comb.win.L}`); S.geo.src.win = 'overlay text'; }
      S.ocrInfo.summary = found.length ? 'OCR found: ' + found.join(', ') : 'OCR found no thickness / location / window text — using the values below';
    } catch (e) { console.error(e); S.ocrInfo = { summary: 'OCR unavailable: ' + e.message }; }
    $('btnOcr').disabled = false; updateGeoInfo();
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
    src.spacing = mode === 'assume' ? 'assumed 5 mm' : (S.geo.src.spacing || 'entered');
    src.win = mode === 'assume' ? 'assumed W80/L40' : (S.geo.src.win || 'entered');
    let pxMm = null;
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
      S.seg = B.segment(S.stack, S.intra, g.p); S.sel = B.autoSelect(S.seg); S.sens = null;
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
    const p = S.seg.p; S.masks = B.selectionMasks(S.seg, S.sel); S.meas = B.measure(S.masks, S.stack.w, S.stack.h, p.pxMm, p.spacingMm);
    renderViewer(); renderBars(); renderResult();
    clearTimeout(update.t); update.t = setTimeout(() => { if (!S.seg) return; S.sens = B.sensitivity(S.stack, S.seg, S.sel, 5); renderResult(); }, 450);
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
        if (l) {
          const sel = S.sel.has(l);
          if (sel) { r = r * (1 - a) + 255 * a; gg = gg * (1 - a); b = b * (1 - a); }
          else if (showCand) { r = r * (1 - a * 0.7) + 240 * a * 0.7; gg = gg * (1 - a * 0.7) + 190 * a * 0.7; b = b * (1 - a * 0.7); }
        }
        if (showIntra && intraM && intraM[i] && (!intraM[i - 1] || !intraM[i + 1] || !intraM[i - w] || !intraM[i + w])) { r = 0; gg = 220; b = 220; }
      }
      d[j] = r; d[j + 1] = gg; d[j + 2] = b; d[j + 3] = 255;
    }
    x.putImageData(im, 0, 0);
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
  function viewerTap(ev) {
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
  function warningsList() {
    const w = [], g = S.geo.resolved, m = S.meas, seg = S.seg, n = S.frames.length;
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
  function renderResult() {
    const el = $('result'); if (!S.meas || !S.geo.resolved) return;
    const m = S.meas, p = S.seg.p, g = S.geo.resolved, abc = m.abc;
    if (!m.nSlices) { el.innerHTML = '<div class="big">0 <small>mL</small></div><p>No haemorrhage region selected. Lower the threshold in Settings, or tap a yellow candidate on the slice viewer.</p>'; return; }
    const sens = S.sens ? `${fmt(S.sens.lo)} – ${fmt(S.sens.hi)} mL` : 'computing…';
    const cm = (v) => fmt(v / 10, 1);
    const warns = warningsList();
    el.innerHTML = `
      <div class="big">${fmt(m.volMl)} <small>mL</small></div>
      <div class="hint">Planimetric volume: Σ(area × ${fmt(p.spacingMm, 2)} mm) over ${m.nSlices} slice(s)</div>
      <div class="cards">
        <div class="card"><b>ABC/2 (Kothari) for comparison</b><span>${abc ? fmt(abc.volMl) : '–'} mL</span><br><small>${abc ? `${cm(abc.Amm)} × ${cm(abc.Bmm)} × ${cm(abc.Cmm)} cm` : ''}</small></div>
        <div class="card"><b>Threshold sensitivity (±5 HU)</b><span>${sens}</span></div>
        <div class="card"><b>Largest slice</b><span>${abc ? 'slice ' + (abc.sliceIndex + 1) : '–'}</span><br><small>${abc ? fmt(m.areasMm2[abc.sliceIndex] / 100, 1) + ' cm²' : ''}</small></div>
        <div class="card"><b>Pixel size</b><span>${p.pxMm.toFixed(3)} mm/px</span><br><small>${g.src.px}</small></div>
        <div class="card"><b>Slice spacing</b><span>${fmt(p.spacingMm, 2)} mm</span><br><small>${g.src.spacing}</small></div>
        <div class="card"><b>≥ 30 mL?</b><span>${m.volMl >= 30 ? 'yes' : 'no'}</span><br><small>ICH-score volume cut-off</small></div>
      </div>
      <ul>${warns.map((x) => `<li class="warn">${x}</li>`).join('')}</ul>
      <div class="disc">Research prototype, not a medical device and not clinically validated. Intended to support — never replace — review of the CT by a clinician. Estimates come from displayed grey levels in a recorded image.</div>`;
  }
  function summaryText() {
    const m = S.meas, p = S.seg.p, g = S.geo.resolved, a = m.abc;
    return [`BEHaVE v${B.version} — intracerebral haemorrhage volume estimate (research prototype, not a medical device)`,
      `Volume (planimetric): ${fmt(m.volMl)} mL${S.sens ? ` (threshold ±5 HU: ${fmt(S.sens.lo)}–${fmt(S.sens.hi)} mL)` : ''}`,
      a ? `ABC/2: ${fmt(a.volMl)} mL  (A ${fmt(a.Amm / 10)} × B ${fmt(a.Bmm / 10)} × C ${fmt(a.Cmm / 10)} cm)` : '',
      `Slices: ${S.frames.length} used, haematoma on ${m.nSlices}; spacing ${fmt(p.spacingMm, 2)} mm (${g.src.spacing}); pixel ${p.pxMm.toFixed(3)} mm (${g.src.px}); threshold grey ${S.seg.thr.toFixed(0)}`,
      'Caveats: ' + warningsList().join(' | ')].filter(Boolean).join('\n');
  }
  function download(name, text, type) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  function csv() {
    const p = S.seg.p, rows = ['slice,frame_time_s,haematoma_area_px,haematoma_area_mm2,slab_volume_mL'];
    S.meas.areasPx.forEach((a, i) => rows.push([i + 1, S.frames[i].t != null && S.src.type === 'video' ? S.frames[i].t.toFixed(3) : '', a, S.meas.areasMm2[i].toFixed(2), ((S.meas.areasMm2[i] * p.spacingMm) / 1000).toFixed(4)].join(',')));
    rows.push(`total,,,,${S.meas.volMl.toFixed(3)}`, `# pixel_mm=${p.pxMm.toFixed(4)} spacing_mm=${p.spacingMm.toFixed(3)} threshold_grey=${S.seg.thr.toFixed(1)}`);
    return rows.join('\n');
  }

  /* ------------------------------------------------------------ default / wire */
  async function runDefault() {
    if (!S.src) return;
    $('btnDefault').disabled = true;
    try {
            if (S.src.type === 'video') { setMode('auto'); $('dupAuto').checked = true; $('dupThr').disabled = true; $('fps').value = 6; }
      document.querySelector('input[name=gmode][value=assume]').checked = true; applyGeoMode();
      autoCrop(true); computeWork();
      if (S.src.type === 'live') { if (S.frames.length < 2) { toast('Capture at least 2 slices first.'); $('btnDefault').disabled = false; return; } }
      else await extract();
      if (S.frames.length >= 2) { await segment(); $('s5').scrollIntoView({ behavior: 'smooth' }); }
    } finally { $('btnDefault').disabled = false; }
  }

  function wire() {
    $('ver').textContent = B.version;
    { const m = location.hostname.match(/^([^.]+)\.github\.io$/), r = location.pathname.split('/')[1]; if (m && r) $('ghLink').href = `https://github.com/${m[1]}/${r}`; }
    $('inRecord').onchange = (e) => e.target.files[0] && loadVideo(e.target.files[0]);
    $('inVideo').onchange = (e) => e.target.files[0] && loadVideo(e.target.files[0]);
    $('inImages').onchange = (e) => loadImages(e.target.files);
    $('btnLive').onclick = startLive; $('btnLiveStop').onclick = () => { stopLive(); $('videoWrap').hidden = true; };
    $('btnLiveShot').onclick = captureCurrent;
    ['cropL', 'cropR', 'cropT', 'cropB'].forEach((i) => ($(i).oninput = onCropSlider));
    $('btnAutoCrop').onclick = () => autoCrop(false);
    $('btnFullCrop').onclick = () => { S.crop = { x0: 0, y0: 0, x1: 1, y1: 1 }; syncSliders(); drawCrop(); };
    $('btnGrab').onclick = () => { const v = $('video'); if (v.videoWidth) { S.preview = fullCanvas(v, v.videoWidth, v.videoHeight, 960); drawCrop(); autoCrop(true); } };
    document.querySelectorAll('input[name=slmode]').forEach((r) => (r.onchange = () => setMode(r.value)));
    $('dupAuto').onchange = () => ($('dupThr').disabled = $('dupAuto').checked); $('dupThr').disabled = true;
    $('fps').oninput = () => ($('fpsO').textContent = $('fps').value); $('dupThr').oninput = () => ($('dupO').textContent = (+$('dupThr').value).toFixed(1));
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
    $('view').addEventListener('click', viewerTap);
    window.addEventListener('keydown', (e) => { if (e.target.tagName === 'INPUT' && e.target.type !== 'range') return; if (e.key === 'ArrowLeft') $('prev').click(); if (e.key === 'ArrowRight') $('next').click(); });
    $('btnDefault').onclick = runDefault;
    $('btnCopy').onclick = async () => { try { await navigator.clipboard.writeText(summaryText()); toast('Summary copied'); } catch (e) { download('behave-summary.txt', summaryText(), 'text/plain'); } };
    $('btnCsv').onclick = () => S.meas && download('behave-slices.csv', csv(), 'text/csv');
    $('btnPng').onclick = () => { const c = document.createElement('canvas'); c.width = S.W * 2; c.height = S.H * 2; const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage($('view'), 0, 0, c.width, c.height); c.toBlob((b) => { const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = `behave-slice-${S.z + 1}.png`; a.click(); }); };
    setMode('auto'); drawCrop();
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  wire();
})();
