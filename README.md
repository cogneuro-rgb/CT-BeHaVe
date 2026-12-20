# CT-BeHaVe — Brain Easy Haemorrhage Volume Estimator

### ▶ **[Launch the app → cogneuro-rgb.github.io/CT-BeHaVe](https://cogneuro-rgb.github.io/CT-BeHaVe/)**
Runs in any modern phone or desktop browser. Try it with the demo clips: [screen recording](https://cogneuro-rgb.github.io/CT-BeHaVe/examples/synthetic_phantom_screen_recording.mp4) · [phone-style footage](https://cogneuro-rgb.github.io/CT-BeHaVe/examples/synthetic_phantom_camera_style.mp4) (download, then *Choose video* → *Run default*; true volume ≈ 15.9 mL).

**Offline phone + web app that estimates intracerebral haemorrhage (ICH) volume from a video or images of axial CT slices.**
Film the radiology monitor while scrolling through the brain-window slices (or load a screen recording / image files) → CT-BeHaVe
picks the slices, finds the skull, outlines the haematoma automatically, and reports a volume. Everything runs in the browser on
your own device — no server, no upload, works offline once loaded (installable as a PWA).

> ### ⚠️ Research prototype — not a medical device
> Not clinically validated. Volumes come from *displayed grey levels* of a video, not from DICOM Hounsfield units.
> Always inspect the outline on every slice. Never use the number alone for treatment decisions.
> See [Limitations](#limitations-read-before-trusting-a-number).

## Using it

| Step | What you do | Options |
|---|---|---|
| **1 Input** | 📹 *Record video* (phone camera), *Choose video*, *Choose images*, or *Live camera* | One-tap **⚡ Run default** = extract slices, read the overlay (OCR) for thickness / image numbers / window, fall back to assumptions only for what is missing |
| **2 Slices** | CT image is auto-located (adjust crop sliders if needed) | **Auto** — detect distinct slices, de-duplicating pauses (sensitivity picked automatically, or manual) · **Manual** — scrub / live camera and tap *Capture* on each slice · **Default** — N evenly spaced frames |
| **3 Geometry** | Slice spacing, window, pixel size | **Extract** — offline OCR reads `Thickness`, `Loc`, `W/L` burned into the viewer; pixel size from skull width · **Manual** — type numbers or use the *ruler* (tap two points, enter mm) · **Assume** — 5 mm, W80/L40, intracranial width 130 mm |
| **4 Segment & review** | Auto segmentation; scroll slices; **tap a red region to exclude it, a yellow candidate to include it** | Threshold: relative to brain (+15 HU) / absolute (50 HU) / manual grey; skull margin; largest component or all ≥ 0.5 mL |
| **5 Result** | Planimetric volume (Σ area × spacing), ABC/2 for comparison, ±5 HU threshold sensitivity, per-slice CSV, warnings | Copy summary · CSV · PNG of the current slice |

Tips: steady scroll, one slice per ~0.3 s or slower, brain window (W80/L40-ish), avoid glare, keep the whole skull in view.

## How it works

1. **Slice extraction** (`src/app.js`): frames are sampled from the video; a 48×48 signature separates *pauses* (differences ≈ codec noise)
   from *new slices*; the sharpest frame of each group is kept and short blurry transition groups are dropped. A 2-means split on the
   observed differences chooses the sensitivity when the video has pauses; otherwise a clean-screen default (0.4) is used.
2. **Skull & intracranial space** (`B.intracranialMask`): near-saturated bone → largest component(s) → closing + hole fill (convex-hull fallback)
   → intracranial region minus skull, eroded by a margin to avoid inner-table partial-volume artefacts.
3. **Scale**: with no DICOM header, pixel size = *assumed intracranial width* (default 130 mm) ÷ measured width of the intracranial region
   (smallest caliper width; 90th percentile over slices). A manual ruler or crop width overrides it.
4. **Segmentation**: Gaussian denoise → threshold inside the intracranial mask (default: parenchyma histogram peak + 15 HU on the assumed window,
   ≈ 45–55 HU) → morphological opening (removes falx, vessels, thin lines) → small-blob removal → **3-D connected components** across slices.
   Largest component is selected by default; tap to edit.
5. **Measurement**: volume = Σ(area × slice spacing); ABC/2 uses the longest Feret diameter, its perpendicular extent and Kothari's
   75 %/25 % slice rule. The threshold is also moved ±5 HU to give a sensitivity range.
6. **OCR** (optional): bundled Tesseract.js reads overlay text; spacing is a robust slope of slice location vs frame index
   (tolerates a misread digit and a few dropped frames).

## Verification so far — synthetic data only

`tests/` contains a brain-window **phantom** (skull, scalp, grey/white matter, ventricles, falx, a calcification, noise, oedema halo,
and an ellipsoidal clot of known size) and an end-to-end browser test that renders it as a CT-viewer screen recording and drives the real app in headless Chrome.

| Scenario (phantom, true volume 15.9 mL for the 30 sampled slices) | Result |
|---|---|
| Core on slices, known geometry | 15.8 mL |
| **Run default** on a screen recording (everything assumed; 30 slices auto-detected) | 15.7 mL |
| Auto slices + **OCR-extracted** spacing/window | 15.7 mL |
| Image stack, assumed geometry | 15.6 mL |
| Evenly spaced 24 of 30 frames + series length (coarse mode, varies ±20 % with which clot slices are hit — prefer Auto) | 14.6–18.9 mL |
| Phone-style footage (keystone, blur, noise, dim whites, lifted blacks) | 16.4 mL (+3 %) |
| Small noisy clot (2.4 mL, noise σ = 14) | 2.44 mL |

These show the pipeline works as designed. **They are not clinical accuracy figures.** Real validation needs real CT with expert
segmentations (e.g. a public ICH segmentation dataset such as PhysioNet's CT-ICH) played back the way you will actually use the app.

```
npm test                      # 22 unit tests (Node, no dependencies)
python3 tests/make_video.py /tmp/e2e [--camera]
CHROME_PATH=/usr/bin/google-chrome python3 tests/e2e.py /tmp/e2e   # needs: pip install playwright pillow numpy opencv-python-headless, ffmpeg
```

## Limitations (read before trusting a number)

- **No Hounsfield units.** A screen shows a window of the data; if the window/brightness is non-standard the threshold is off. Use the *manual grey* threshold and check the outline.
- **Scale is assumed** unless you use the ruler or know the crop width. Adult intracranial width varies by roughly ±5–8 %, and volume scales with its square → ≈ ±10–16 %. Spacing is linear.
- **Skipped / merged slices** change spacing. Check the slice count against the study (Auto may merge near-identical adjacent slices; use *slices in the original series* to correct, or Manual).
- **Not handled:** intraventricular blood (connected → included unless you tap it out), skull-adjacent extra-axial blood (cut by the margin), calcified/venous dense structures touching the clot, perspective distortion of a tilted phone (keep the camera square to the screen), non-axial planes, contrast studies, haematoma beyond the captured slices.
- The segmentation is classical image processing, not a trained model. A learned model (e.g. ONNX in the browser) is the obvious upgrade once validation data exists.

## Deploy on GitHub (free, HTTPS — required for camera + install-to-home-screen)

```bash
cd behave
git init -b main && git add . && git commit -m "CT-BeHaVe v0.1.0"
gh repo create behave --public --source=. --push      # or create the repo on github.com and `git remote add` + `git push`
```
Then **Settings → Pages → Source: GitHub Actions**. The `Deploy to GitHub Pages` workflow runs the tests and publishes
`https://<you>.github.io/CT-BeHaVe/`. Open it on your phone → browser menu → **Add to Home Screen / Install**. After the first load it works offline.
(`CI` runs the unit and browser tests on every push.) Edit the copyright line in `LICENSE` before publishing.

Local: `npm run serve` → <http://localhost:8080> (camera needs HTTPS or localhost).
Offline OCR files are in `vendor/tesseract` (≈15 MB; Apache-2.0 Tesseract.js + English model). Re-create them with `npm run vendor-ocr`; without them the app works, minus *Read overlay text*.

## Layout

```
index.html  sw.js  manifest.webmanifest  icons/        PWA shell
src/core.js        algorithms (browser + Node, no dependencies)
src/app.js         UI, video/camera/image handling, OCR glue
src/style.css
vendor/tesseract/  offline OCR engine + model
tests/             phantom, unit tests, video generator, browser end-to-end test
examples/          two synthetic demo clips (no patient data)
scripts/           build-site.sh (→ _site), vendor-ocr.sh
.github/workflows/ ci.yml, pages.yml
```

## Privacy

Frames never leave the device: no network calls except fetching the app's own files. Do not film identifiable patient data
unless your institution's policy allows it; the app does not store videos, but your phone's camera app does.

## v0.3.0 notes

- **Robust skull/cavity detection for phone-filmed screens**: adaptive bone threshold (uneven lighting), a big bright clot inside the skull is no longer mistaken for bone, open arcs (skull base) are rejected instead of guessed, crop frames close the ring.
- **Manual marking** (step 4): *Add (brush)*, *Remove (eraser)*, *Grow from tap*, *Tap region* (whole 3-D region), *Undo*, *Clear hand edits*. Hand edits change the volume immediately; the ±5 HU range is then not shown.
- Default threshold is now parenchyma **+10 HU**; video sampling default is 15 frames/s.
- A warning appears when slices × thickness is taller than a head: enter the real slice thickness and the number of images in the full series (step 3).

## v0.4.0 notes

- **Logo**: the COPHE lab drawing (`assets/cophe-logo.jpg`) is in the header and is the default logo of the PDF report (replaceable in the report options).
- **Midline shift**: dashed green line = skull midline per slice. Tap **📏 Midline shift**, then the septum pellucidum / third ventricle → distance in mm, side, and whether it is away from the haematoma; ≥ 5 mm is flagged. An automatic estimate (septum from the lateral ventricles) is shown only when several slices agree; otherwise the app asks for the manual tap.
- **Intraventricular extension**: bright candidate regions near the ventricles are suggested (magenta). It is a suggestion; tick the box yourself.
- **ICH score** (Hemphill, Stroke 2001): enter age and GCS; volume comes from the app; IVH and infratentorial origin are ticked by you.

### v0.4.1 – duplicate slices from the camera
A phone films the monitor at ~30 frames/s, so each CT slice appears in several frames (and in-between "blend" frames while scrolling). Frames are now grouped on an exposure-normalised 48×48 signature, compared with the **running mean of the current group** (camera noise averages out, slow drift doesn't split a pause). The sharpest frame of each group is kept, short blurred groups are dropped when they are much less sharp than their neighbours. The threshold is chosen automatically from the video's own difference histogram. Default sample rate is now 30/s. On a hand-held 7.6 s clip of an 81-image series it finds 83 distinct slices (15/s found only ~51). If you enter the number of images in the series, the app tells you when the number found is far off.

### v0.4.2
The camera frame rate is measured automatically from the video's frame timestamps (short muted playback) and used as the sample rate, capped so a long clip stays under 900 samples. Moving the sample-rate slider switches back to manual.

### v0.4.3
- **Slice spacing from the viewer's image numbers**: OCR reads the "Im:NN" label and the series name ("BRAIN AXIAL 2MM"); effective spacing = thickness × images advanced per kept frame, so a fast scroll that skips images no longer under-counts the volume.
- "Loading image…" placeholder frames are dropped (they split the haematoma in 3-D).
- Midline: the interhemispheric line (falx/fissure) is now found directly as the strongest thin ridge; the skull-centre line is only a fallback.

### v0.4.4
Midline: one line for the whole stack. The interhemispheric line is found where it is clear (vault levels), the consensus position and tilt of the confident slices is taken (a CT stack is a rigid head), and each slice is only searched near it; skull-base slices with no visible falx now use the consensus line instead of a wrong ridge.

### v0.5.0 – accuracy checks
- OCR now reads the viewer image number on every kept frame (not just a few); misreads are removed (longest monotonic run), gaps interpolated, repeated images merged. Volume = sum(area × per-frame span), where a frame stands for half the image-number distance to each neighbour × slice thickness.
- New **Accuracy checks** panel (also in the PDF): numbering read and monotonic, no image counted twice, share of images skipped over the haematoma, volume from even / odd / thirds of the frames (must agree), per-frame vs average spacing, haematoma not cut off at either end, no empty frame inside it, agreement with ABC/2, assumed pixel scale.

### v0.5.1 – auto-detect by default
- Default pipeline: extract slices → OCR the overlay automatically → segment. Thickness (series name or text), viewer image numbers on every frame, window, and (if printed) slice locations are used; only what is missing falls back to assumptions.
- Interslice (centre-to-centre) distance = slice-location difference ÷ image-number difference when locations are printed; volume uses it, and a thickness-vs-spacing mismatch (gaps/overlap) is flagged.
- If no thickness is printed but image numbers are read, thickness is **estimated** from anatomy (≈135 mm skull base to vertex ÷ images covered, snapped to a standard value) and clearly flagged as an estimate.

### v0.5.7 – slice thickness checked and optimised from the skull shape
- After segmentation the default pipeline rebuilds the head and compares its height with the height expected from its own width and length (whole adult cavity, about 14 x 17 x 12-13 cm). Printed or typed thickness is never overridden: it is confirmed or flagged in the Accuracy checks (also in the PDF).
- When no thickness is printed (or it was only guessed), or no image numbers can be read, the thickness / per-frame spacing is set from the skull shape (about ±20 %), which also absorbs frames the viewer skipped. Only done when both end slices taper (whole cavity in the series); otherwise it says it cannot judge.

### v0.5.6 – 3D view: true slice positions, skipped images shown
- The 3D head now places every captured slice at image number x spacing (before, it used cumulative spans, which shifted slices where the viewer had skipped images), and fills images the video never showed with faint interpolated outlines (display only; volume still uses per-frame spans). The panel reports how many of the series' images the video actually contains.

### v0.5.5 – 3D head shape check for slice thickness
- Step 5 has a "3D head shape" panel: the skull outlines of the kept slices are stacked at the spacing in use (haematoma in red) and drawn with a grey 14 × 17 × 13 cm reference outline. Drag to rotate; Side/Front/Top presets; a preview-thickness slider shows how the head squashes or stretches, with one button to adopt a value. It is a sanity check, not a measurement.

### v0.5.4 – thickness asked up front, crop works for landscape phone videos
- Step 1 now has a "Slice thickness" box. A typed value overrides OCR/estimates for every recording until cleared; blank = auto-detect.
- The green box finder was rebuilt: it tries several bone thresholds, ignores UI bars/text/glare, joins broken skull rings, searches 12 frames from a private copy of the video, and pads every side, so a small or landscape head is no longer clipped.

### v0.5.3 – entered thickness honoured, steadier crop on vertical videos
- A slice thickness you type now replaces the detected/estimated value everywhere (screen, PDF, CSV, summary) and keeps per-frame spacing from the viewer image numbers.
- The green crop box is found from 10 frames spread through the video (not one), so portrait phone recordings no longer cut off the skull.

### v0.5.2 – tidier interface, detected geometry in every report
- Front page: a short **How to use** card; steps 2 (extract) and 3 (spacing and pixel size) are collapsed with a one-line summary; **Auto-detect & go**, **Segment & review** and the **Result** stay visible; ICH score box collapsed.
- The detected thickness, interslice distance, per-frame spacing range, image-number range and their sources now appear on screen, in the PDF (page 1 table, per-slice mL), in the CSV (span_mm, viewer_image_no, thickness_mm) and in the copied summary. If OCR finishes after segmentation the result refreshes.
