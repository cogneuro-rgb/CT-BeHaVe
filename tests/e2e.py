"""End-to-end test in real headless Chrome: loads the app, feeds it a synthetic CT screen recording, checks results.
usage: python3 tests/e2e.py VIDEO_DIR [--shots OUTDIR]   (CHROME_PATH=/usr/bin/google-chrome to use a system Chrome)"""
import json, sys, time, threading, http.server, socketserver, functools, os
from playwright.sync_api import sync_playwright
vd = sys.argv[1]; shots = sys.argv[sys.argv.index('--shots') + 1] if '--shots' in sys.argv else None
root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
truth = json.load(open(os.path.join(vd, 'truth.json')))
class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a, **k): pass
H = functools.partial(Quiet, directory=root)
socketserver.TCPServer.allow_reuse_address = True
srv = socketserver.ThreadingTCPServer(('127.0.0.1', 8765), H); threading.Thread(target=srv.serve_forever, daemon=True).start()
fails = []
def check(name, ok, info=''):
    print(('  ok  ' if ok else 'FAIL  ') + name + (('  — ' + str(info)) if info != '' else '')); 
    if not ok: fails.append(name)
def vol(page): return float(page.inner_text('#result .big').split()[0])
with sync_playwright() as p:
    b = p.chromium.launch(executable_path=os.environ.get('CHROME_PATH') or None, headless=True, args=['--no-sandbox', '--autoplay-policy=no-user-gesture-required'])
    ctx = b.new_context(viewport={'width': 412, 'height': 915}, device_scale_factor=2)   # phone-sized
    page = ctx.new_page(); errs = []
    page.on('pageerror', lambda e: errs.append(str(e))); page.on('console', lambda m: m.type == 'error' and 'Estimating resolution' not in m.text and errs.append(m.text))
    page.goto('http://127.0.0.1:8765/index.html'); page.wait_for_load_state('networkidle')
    page.evaluate("document.querySelectorAll('details.fold').forEach(d=>d.open=true)")
    check('page loads, BEHaVE core present', page.evaluate('typeof window.BEHaVE.segment') == 'function')

    # ---- Scenario A: one tap "Run default" on an MP4 (H.264) or WebM, everything assumed
    vid = os.path.join(vd, 'scroll.webm')
    page.set_input_files('#inVideo', vid)
    page.wait_for_function("!document.getElementById('btnDefault').disabled", timeout=20000)
    check('video accepted', 'scroll.webm' in page.inner_text('#srcInfo'), page.inner_text('#srcInfo'))
    try: page.wait_for_function("(()=>{const c=window.__BEHAVE__.crop;return c.x0>0.01||c.y1<0.99})()", timeout=15000)
    except Exception: pass
    crop = page.evaluate('window.__BEHAVE__.crop')
    page.wait_for_function('!window.__BEHAVE__.cropBusy', timeout=30000)
    page.fill('#inThick', '2'); check('step-1 thickness feeds the spacing field', page.input_value('#gSpacing') == '2', page.input_value('#gSpacing'))
    page.fill('#inThick', ''); check('clearing it returns to auto', page.evaluate("document.getElementById('sum3').textContent.indexOf('entered') < 0"), page.inner_text('#sum3'))
    check('auto-crop found the CT image', 0.15 < crop['x0'] < 0.4 and 0.6 < crop['x1'] < 0.85 and crop['y1'] - crop['y0'] <= 1.0, crop)
    t0 = time.time(); page.click('#btnDefault'); page.wait_for_selector('#result .big', timeout=120000)
    vA = vol(page); nA = page.evaluate('window.__BEHAVE__.frames.length')
    print(f'      default run: {vA:.2f} mL from {nA} frames in {time.time()-t0:.1f}s (truth {truth["truthSliceMl"]:.2f} mL, 30 slices in video)')
    check('default run finds the 30 slices', nA == 30, nA)
    # manual marking tools (brush / eraser / grow / undo / clear) on the default-run result
    page.evaluate("() => { const s = window.__BEHAVE__, a = s.meas.areasPx; s.z = a.indexOf(Math.max(...a)); const sl = document.getElementById('slider'); sl.value = s.z; sl.dispatchEvent(new Event('input')); document.getElementById('view').scrollIntoView({block:'center'}); }")
    page.wait_for_timeout(1200); vb = page.locator('#view').bounding_box(); v0 = vol(page)
    def at(fx, fy):
        page.evaluate("() => document.getElementById('view').scrollIntoView({block:'center'})"); page.wait_for_timeout(900); b2 = page.locator('#view').bounding_box()
        return b2['x'] + b2['width'] * fx, b2['y'] + b2['height'] * fy
    page.click('#editTools button[data-t=brush]'); page.fill('#brushSize', '30'); page.evaluate("document.getElementById('brushSize').dispatchEvent(new Event('input'))")
    x, y = at(0.25, 0.30); page.mouse.move(x, y); page.mouse.down(); page.mouse.move(x + 25, y + 6, steps=6); page.mouse.up(); page.wait_for_timeout(300)
    v1 = vol(page); check('brush adds area → volume rises', v1 > v0 + 0.05, (v0, v1))
    page.click('#btnUndoEdit'); page.wait_for_timeout(300); check('undo restores the volume', abs(vol(page) - v0) < 0.01, vol(page))
    cl = page.evaluate("() => { const s = window.__BEHAVE__, w = s.stack.w, m = s.masks[s.z]; let sx = 0, sy = 0, n = 0; for (let i = 0; i < m.length; i++) if (m[i]) { sx += i % w; sy += (i / w) | 0; n++; } return [sx / n / w, sy / n / s.stack.h]; }")
    page.click('#editTools button[data-t=erase]'); page.fill('#brushSize', '60'); page.evaluate("document.getElementById('brushSize').dispatchEvent(new Event('input'))")
    x, y = at(*cl); page.mouse.move(x - 20, y); page.mouse.down(); page.mouse.move(x + 20, y, steps=6); page.mouse.move(x, y + 20, steps=4); page.mouse.up(); page.wait_for_timeout(300)
    v2 = vol(page); check('eraser removes area → volume falls', v2 < v0 - 0.05, (v0, v2))
    page.wait_for_timeout(900)
    check('hand edit flagged: +/-5 HU range replaced', 'hand' in page.inner_text('#result .cards .card:nth-child(2) span'), page.inner_text('#result .cards .card:nth-child(2) span'))
    page.click('#editTools button[data-t=grow]'); x, y = at(*cl); page.mouse.click(x, y); page.wait_for_timeout(400)
    v3 = vol(page); check('grow from tap re-adds the clot slice', v3 > v2 + 0.05, (v2, v3))
    page.click('#btnClearEdits'); page.wait_for_timeout(500); check('clear hand edits → original volume', abs(vol(page) - v0) < 0.01, vol(page))
    page.click('#editTools button[data-t=region]')
    # findings: midline shift (manual tap), IVH card, ICH score
    page.evaluate("document.getElementById('head3d').open=true"); page.wait_for_timeout(600)
    check('3D head view renders with dimensions', 'Intracranial cavity' in page.inner_text('#h3dInfo') and page.evaluate("(()=>{const c=document.getElementById('h3dCanvas').getContext('2d').getImageData(0,0,640,460).data;let n=0;for(let i=0;i<c.length;i+=4)if(c[i+3]&&c[i+2]>120)n++;return n>300})()"), page.inner_text('#h3dInfo')[:80])
    check('accuracy checks include the skull-shape check', 'Skull shape' in page.evaluate("document.querySelector('details.checks').textContent"), '')
    check('result lists midline-shift and IVH cards', 'Midline shift' in page.inner_text('#result') and 'Intraventricular' in page.inner_text('#result'))
    check('header logo loaded', page.evaluate("() => { const i = document.querySelector('.hlogo'); return i && i.naturalWidth > 100; }"))
    page.click('#editTools button[data-t=shift]'); page.evaluate("() => document.getElementById('view').scrollIntoView({block:'center'})"); page.wait_for_timeout(1200)
    vb = page.locator('#view').bounding_box(); ml = page.evaluate("() => { const s = window.__BEHAVE__, z = s.z, m = window.BEHaVE.midline(s.seg.intra[z].mask, s.seg.w, s.seg.h); return m ? [m.a + m.b * s.seg.h / 2, s.seg.w, s.seg.h] : null; }")
    check('skull midline computed for the slice', ml is not None and 0.38 * ml[1] < ml[0] < 0.62 * ml[1], ml)
    px_mm = page.evaluate('window.__BEHAVE__.seg.p.pxMm')
    page.mouse.click(vb['x'] + vb['width'] * (ml[0] + 10) / ml[1], vb['y'] + vb['height'] * 0.5); page.wait_for_timeout(400)
    sh = page.inner_text('#result .card.find:nth-of-type(1) span') if False else page.inner_text('#result')
    import re as _re
    _m = _re.search(r'([\d.]+) mm to the image right', sh.replace('about ', ''))
    check('manual midline shift ~10 px to the right is reported in mm', bool(_m) and abs(float(_m.group(1)) - 10 * px_mm) < 0.8, sh[sh.find('Midline'):sh.find('Midline') + 120])
    page.evaluate("document.getElementById('ichBox').open=true"); page.uncheck('#ichIvh'); page.fill('#ichAge', '62'); page.fill('#ichGcs', '9'); page.wait_for_timeout(300); ichs = page.inner_text('#ichOut')
    check('ICH score 1 for GCS 9, 62 y, ~17 mL, no IVH (7-13 %)', '1 / 6' in ichs and '7-13 %' in ichs, ichs[:120])
    page.check('#ichIvh'); page.fill('#ichAge', '82'); page.wait_for_timeout(300); ichs = page.inner_text('#ichOut')
    check('ICH score 3 with IVH + age 82 + GCS 9 (56-78 %)', '3 / 6' in ichs and '56-78 %' in ichs, ichs[:120])
    page.click('#editTools button[data-t=region]')
    # PDF report
    with page.expect_download(timeout=60000) as dl: page.click('#btnPdf')
    pdfp = '/tmp/behave_report.pdf'; dl.value.save_as(pdfp)
    try:
        import pypdf
        rd = pypdf.PdfReader(pdfp); txt = ' '.join(pg.extract_text() for pg in rd.pages); nimg = sum(len(pg.images) for pg in rd.pages)
        check('PDF report: ICH score + midline shift in report', 'ICH score 3/6' in txt and 'Midline shift' in txt, txt[txt.find('Findings'):txt.find('Findings')+200])
        check('PDF report: >=2 pages, title, volume, disclaimer', len(rd.pages) >= 2 and 'CT-BeHaVe' in txt and f'{vA:.1f}' in txt.replace(',', '') and 'not a medical device' in txt, (len(rd.pages), txt[:80]))
        check('PDF report: logo + slice images embedded', nimg >= 4, nimg)
    except ImportError:
        check('PDF report downloaded', os.path.getsize(pdfp) > 5000)
    check('default run (all assumed) within 12 % of truth', abs(vA - truth['truthSliceMl']) / truth['truthSliceMl'] < 0.12, f'{vA:.2f}')
    # evenly-spaced mode needs the series length to correct spacing
    page.click('input[name=slmode][value=default]'); page.click('#btnExtract'); page.wait_for_function("document.querySelectorAll('#strip .th').length==24 && !document.getElementById('btnExtract').disabled", timeout=60000)
    page.click('input[name=gmode][value=manual]'); page.fill('#gSeries', '30'); page.fill('#gHead', '130'); page.click('#btnSegment'); page.wait_for_timeout(300)
    page.wait_for_function("document.getElementById('segInfo').textContent.startsWith('Skull found')", timeout=60000)
    vA2 = vol(page); print(f'      evenly spaced 24 frames + series length 30 → {vA2:.2f} mL')
    check('evenly spaced + series length: within 30 % (coarse mode: depends on which clot slices are sampled)', abs(vA2 - truth['truthSliceMl']) / truth['truthSliceMl'] < 0.30, f'{vA2:.2f}')
    page.click('input[name=slmode][value=auto]')
    if shots: os.makedirs(shots, exist_ok=True); page.screenshot(path=os.path.join(shots, 'A_result_phone.png'), full_page=True)

    # ---- Scenario B: auto slice detection + OCR extraction of slice data
    page.click('input[name=slmode][value=auto]'); page.click('input[name=gmode][value=extract]')
    page.click('#btnExtract'); page.wait_for_function("document.querySelectorAll('#strip .th').length>0 && !document.getElementById('btnExtract').disabled", timeout=120000)
    nB = page.evaluate('window.__BEHAVE__.frames.length'); st = page.evaluate('window.__BEHAVE__.autoStats')
    check('auto mode finds the 30 distinct slices', 29 <= nB <= 31, f'{nB} kept of {st["sampled"]} sampled')
    page.click('#btnOcr'); page.wait_for_function("!document.getElementById('btnOcr').disabled && /OCR/.test(document.getElementById('geoInfo').textContent)", timeout=120000)
    info = page.inner_text('#geoInfo'); print('      ' + info)
    check('OCR read slice spacing 5 mm from Loc text', 4.7 < float(page.input_value('#gSpacing')) < 5.4, info)
    check('OCR read window W80/L40', page.input_value('#gW') == '80' and page.input_value('#gL') == '40')
    page.click('#btnSegment'); page.wait_for_function("document.getElementById('segInfo').textContent.startsWith('Skull found')", timeout=60000); page.wait_for_timeout(1500)
    vB = vol(page); abc = page.inner_text('#result .cards .card:nth-child(1) span')
    print(f'      auto+OCR: {vB:.2f} mL, ABC/2 {abc}, sensitivity: ' + page.inner_text('#result .cards .card:nth-child(2) span'))
    check('auto + OCR volume within 12 % of truth', abs(vB - truth['truthSliceMl']) / truth['truthSliceMl'] < 0.12, f'{vB:.2f} vs {truth["truthSliceMl"]:.2f}')
    # tap-to-exclude: click the red region on the current slice → volume must drop to 0
    page.locator('#view').scroll_into_view_if_needed(); box = page.locator('#view').bounding_box(); z = page.evaluate('window.__BEHAVE__.z'); seg = page.evaluate('(()=>{const S=window.__BEHAVE__;const w=S.seg.w,h=S.seg.h,wh=w*h;for(let i=0;i<wh;i++){if(S.sel.has(S.seg.labels[S.z*wh+i]))return [i%w,(i/w)|0,w,h];}})()')
    if shots: page.screenshot(path=os.path.join(shots, 'B_viewer_phone.png'), full_page=True)
    pos = {'x': (seg[0] + .5) / seg[2] * box['width'], 'y': (seg[1] + .5) / seg[3] * box['height']}
    page.locator('#view').click(position=pos); page.wait_for_timeout(300)
    check('tap on red region excludes it (0 mL)', page.inner_text('#result .big').startswith('0'))
    page.locator('#view').click(position=pos); page.wait_for_timeout(300)
    check('tap again restores it', abs(vol(page) - vB) < 0.01)
    check('CSV export has one row per slice', page.evaluate('(()=>{const S=window.__BEHAVE__;return S.meas.areasPx.length===S.frames.length})()'))

    # ---- Scenario C: manual mode on the MP4 (also tests H.264 support) + images input
    page.set_input_files('#inVideo', os.path.join(vd, 'scroll.mp4')); page.wait_for_timeout(1500)
    ok_mp4 = 'scroll.mp4' in page.inner_text('#srcInfo')
    print('      mp4/H.264 decodes in this Chrome: ' + str(ok_mp4))
    imgs = [os.path.join(vd, f) for f in sorted(os.listdir(vd)) if f.startswith('slice_') and f.endswith('.png')]
    page.set_input_files('#inImages', imgs); page.wait_for_function("document.getElementById('srcInfo').textContent.includes('30 image')", timeout=20000)
    page.click('#btnExtract'); page.wait_for_function("document.querySelectorAll('#strip .th').length==30", timeout=60000); page.click('input[name=gmode][value=assume]')
    page.click('#btnSegment'); page.wait_for_function("document.getElementById('segInfo').textContent.startsWith('Skull found')", timeout=60000)
    vC = vol(page); print(f'      30 images, assumed geometry: {vC:.2f} mL')
    check('image-stack input within 20 % of truth (assumed pixel size)', abs(vC - truth['truthSliceMl']) / truth['truthSliceMl'] < 0.20, f'{vC:.2f}')
    # manual capture
    page.set_input_files('#inVideo', vid); page.wait_for_function("document.getElementById('srcInfo').textContent.includes('scroll.webm')", timeout=30000); page.wait_for_timeout(500); page.wait_for_function('!window.__BEHAVE__.cropBusy', timeout=30000)
    page.click('input[name=slmode][value=manual]'); page.click('#btnClearFrames')
    for t in [2.0, 3.0, 4.0]:
        page.evaluate(f"(async()=>{{const v=document.getElementById('video');v.currentTime={t};await new Promise(r=>v.addEventListener('seeked',r,{{once:true}}));}})()")
        page.click('#btnCapture')
    nf = page.evaluate('window.__BEHAVE__.frames.length'); check('manual capture adds frames', nf == 3, nf)
    # ---- Scenario D: draggable crop frame, scroll-friendly canvas, and the playback→seek fallback
    page.set_input_files('#inVideo', vid); page.wait_for_function("document.getElementById('srcInfo').textContent.includes('scroll.webm')", timeout=20000); page.wait_for_timeout(800); page.wait_for_function('!window.__BEHAVE__.cropBusy', timeout=30000)
    check('crop canvas does not block page scrolling (touch-action)', page.evaluate("getComputedStyle(document.getElementById('cropCanvas')).touchAction") != 'none')
    page.click('#btnFullCrop'); page.evaluate("document.getElementById('cropWrap').scrollIntoView({block:'center'})"); page.wait_for_timeout(200); wb = page.locator('#cropWrap').bounding_box(); before = page.evaluate('window.__BEHAVE__.crop')
    # drag bottom-right corner up-left, then drag the frame body
    cx, cy = wb['x'] + wb['width'] - 3, wb['y'] + wb['height'] - 3
    page.mouse.move(cx, cy); page.mouse.down(); page.mouse.move(cx - wb['width'] * 0.3, cy - wb['height'] * 0.3, steps=5); page.mouse.up()
    mid = page.evaluate('window.__BEHAVE__.crop')
    check('dragging a corner resizes the frame', mid['x1'] < before['x1'] - 0.2 and mid['y1'] < before['y1'] - 0.2, mid)
    page.mouse.move(wb['x'] + wb['width'] * 0.3, wb['y'] + wb['height'] * 0.3); page.mouse.down(); page.mouse.move(wb['x'] + wb['width'] * 0.4, wb['y'] + wb['height'] * 0.35, steps=5); page.mouse.up()
    after = page.evaluate('window.__BEHAVE__.crop')
    check('dragging the frame moves it (size unchanged)', after['x0'] > mid['x0'] + 0.05 and abs((after['x1'] - after['x0']) - (mid['x1'] - mid['x0'])) < 1e-6, after)
    page.click('#btnLockCrop'); check('lock freezes the frame', page.evaluate("getComputedStyle(document.getElementById('cropFrame')).pointerEvents") == 'none'); page.click('#btnLockCrop')
    page.click('#btnAutoCrop')
    # fallback: make video.play() always fail → app must fall back to frame stepping and still extract
    page.evaluate("() => { HTMLMediaElement.prototype.play = function(){ return Promise.reject(new Error('play blocked (test)')); }; }")
    page.click('input[name=slmode][value=default]'); page.fill('#nDefault', '12'); page.click('#btnExtract')
    page.wait_for_function("document.querySelectorAll('#strip .th').length>0 && !document.getElementById('btnExtract').disabled", timeout=120000)
    check('playback blocked → frame-stepping fallback still extracts slices', page.evaluate('window.__BEHAVE__.frames.length') == 12, page.evaluate('window.__BEHAVE__.frames.length'))
    check('page can scroll (no scroll-lock after extraction)', page.evaluate("document.documentElement.scrollHeight > innerHeight"))

    # ---- Scenario D: DICOM series (needs pydicom to write the test files; CI runs the Node reader tests regardless)
    try:
        import pydicom, subprocess; have_dcm = True
    except Exception: have_dcm = False
    if have_dcm:
        dd = os.path.join(vd, 'dcm'); subprocess.check_call([sys.executable, os.path.join(root, 'tests', 'make_dicom.py'), dd, 'mixed'], stdout=subprocess.DEVNULL)
        dt = json.load(open(os.path.join(dd, 'truth.json'))); dfiles = [os.path.join(dd, f) for f in os.listdir(dd) if f != 'truth.json']
        page.fill('#ichAge', ''); page.set_input_files('#inDicom', dfiles); page.wait_for_function("document.getElementById('srcInfo').textContent.startsWith('DICOM')", timeout=60000)
        info = page.inner_text('#srcInfo'); check('DICOM: right series chosen, scout ignored', '58 slices' in info and 'ignored' in info, info[:140])
        page.click('#btnDefault'); page.wait_for_function("document.querySelector('#result .big')", timeout=240000); page.wait_for_timeout(1500)
        vDcm = vol(page); print(f'      DICOM series: {vDcm:.2f} mL (truth {dt["clot_ml"]:.2f})')
        check('DICOM volume within 15 % of truth', abs(vDcm - dt['clot_ml']) / dt['clot_ml'] < 0.15, f'{vDcm:.2f}')
        g = page.evaluate("(()=>{const S=window.__BEHAVE__;return {px:S.seg.p.pxMm,exp:0.45*(S.crop.x1-S.crop.x0)*S.full.w/S.W,src:S.geo.resolved.src.px,spans:!!S.meas.spans,age:document.getElementById('ichAge').value}})()")
        check('DICOM pixel size is exact (header spacing x crop / working width)', 'DICOM PixelSpacing' in g['src'] and abs(g['px'] - g['exp']) < 1e-6, g)
        check('DICOM per-slice spans used and age prefilled', g['spans'] and g['age'] == '67', g)
    check('no JavaScript errors', not errs, errs[:3])
    # service worker registered & offline reload
    page.wait_for_timeout(1000); sw = page.evaluate("navigator.serviceWorker.getRegistration().then(r=>!!r)")
    check('service worker registered', sw)
    b.close()
srv.shutdown()
print('\nE2E', 'FAILED: ' + ', '.join(fails) if fails else 'all passed'); sys.exit(1 if fails else 0)
