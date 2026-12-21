# CT-BeHaVe — Brain Easy Haemorrhage Volume Estimator

### ▶ **[Launch the app → cogneuro-rgb.github.io/CT-BeHaVe](https://cogneuro-rgb.github.io/CT-BeHaVe/)**
Runs in any modern phone or desktop browser. Try it with the demo clips: [screen recording](https://cogneuro-rgb.github.io/CT-BeHaVe/examples/synthetic_phantom_screen_recording.mp4) · [phone-style footage](https://cogneuro-rgb.github.io/CT-BeHaVe/examples/synthetic_phantom_camera_style.mp4) (download, then *Choose video* → *Run default*; true volume ≈ 15.9 mL).

**Offline phone + web app that estimates intracerebral haemorrhage (ICH) volume from a video or images of axial CT slices.**
Film the radiology monitor while scrolling through the brain-window slices (or load a screen recording / image files) → CT-BeHaVe
picks the slices, finds the skull, outlines the haematoma automatically, and reports a volume. Everything runs in the browser on
your own device — no server, no upload, works offline once loaded (installable as a PWA).

> ### ⚠️ Research prototype — not a medical device
> Not clinically validated. Volumes from video come from *displayed grey levels*, not Hounsfield units; a DICOM series gives true units, pixel size and slice positions, but the segmentation is still a classical threshold method.
> Always inspect the outline on every slice. Never use the number alone for treatment decisions.
> See [Limitations](#limitations-read-before-trusting-a-number).

## Using it

1. **Input** – 🧠 *DICOM series* / 📁 *DICOM folder* (best: exact pixel size, slice positions and Hounsfield units), 📹 *Record video* (phone camera), *Choose video* (screen recording), *Choose images*, or *Live camera*. Optionally type the **slice thickness** if you know it; blank = detect it.
2. **⚡ Run default (auto-detect & go)** – finds the CT image, extracts the distinct slices, reads the on-screen text offline (series name/thickness, image numbers, window), checks the slice spacing against the skull shape, segments the haematoma and shows the result.
3. **Segment & review** – scroll the slices; tap a red region to exclude it, a yellow candidate to include it; brush/eraser/grow tools; threshold options.
4. **Result** – volume (Σ area × spacing), ABC/2 for comparison, ±5 HU sensitivity, midline shift (tap), IVH suggestion, ICH score (age + GCS), a **3D head shape** panel, **Accuracy checks**, PDF report (red outlines, lab logo), CSV, PNG.

Steps for slice extraction and for spacing / pixel size are collapsed under the buttons; open them only to override something.
Tips: steady scroll, **one image per step** (arrow keys or a slow wheel) so no image is skipped, brain window, no glare, whole skull in view.

## How it works

- **DICOM** – `src/dicom.js` reads uncompressed (explicit/implicit little endian) and RLE-lossless files offline; JPEG, JPEG-LS and JPEG 2000 are recognised and reported (export the series uncompressed). The head series is chosen among the selected files (scouts, bone kernels and short series are ignored), sorted along the slice normal, and rendered from Hounsfield units to the W80/L40 brain window. Pixel size, thickness and slice positions come from the header, so there is no OCR, no assumed head width and no frame dropping. Patient name, ID and birth date are never read; the age fills the ICH-score field.

- **Slices** – the camera frame rate is measured; frames are grouped by an exposure-normalised signature; the sharpest of each group is kept; blurred transition frames and "Loading image…" frames are dropped.
- **Where the CT is** – the crop box is found from 12 frames across the video (several bone thresholds, UI bars and text ignored, broken skull rings joined) and padded; drag it to adjust.
- **Skull and cavity** – adaptive bone threshold → intracranial mask. Pixel size is assumed from a 130 mm intracranial width unless you use the ruler or crop width.
- **Segmentation** – parenchyma histogram peak + dHU (default +10 HU) inside the cavity → 3-D connected components; manual editing on top.
- **Spacing** – OCR reads the series name ("BRAIN AXIAL 2MM"), the viewer image number on every frame (misreads removed, gaps interpolated, repeats merged, constants such as "81 of 81 images" rejected) and slice locations if printed. Each frame covers half the image gap to each neighbour, so scroll jumps are handled.
- **Series-length anchor** – with no per-frame image numbers but a header such as "(81 of 81 images)", spacing = images × thickness ÷ kept frames (thickness typed, printed, or the standard value nearest the skull-model estimate). It is used only if the skull model agrees within 25 %.
- **Skull-model check** – a 3-D ellipsoidal skull model is fitted to the slice outlines (width and length measured, height from head proportions; fit on the area-versus-height profile, so a truncated series or bad frames still work). It implies the spacing: it **confirms** a printed or typed thickness, **warns** if they disagree, and **sets** the spacing when none is known (about ±20 %). The 3D panel shows the head against the model and a profile plot; a preview slider shows how it distorts at other thicknesses.
- **Measurement** – planimetric volume; ABC/2 (Kothari); midline from the falx ridge stack; ±5 HU sensitivity.
- **Accuracy checks** – cranial capacity of the fitted skull against published adult CT values (1,150–1,750 mL accepted), camera roll and keystone measured from the screen edges (reported, not corrected), a scroll-speed warning when image numbers are missing, numbering read and monotonic, no image counted twice, haematoma not truncated, no empty frame inside it, volume stable when using only half or thirds of the frames, per-frame vs average spacing, ABC/2 agreement, thickness plausibility, skull shape vs thickness, assumed pixel scale.

## Verification so far

`tests/` holds a brain-window phantom with an ellipsoidal clot of known volume (15.9 mL), a video generator, 36 unit tests and a headless-Chrome end-to-end test that drives the real app. The phantom is recovered within a few percent from a clean screen recording, an image stack and phone-style footage. A real CT scrolled on a viewer (≈2 mm, 75 images) gives about 55–58 mL against an expected ≈60 mL.
**These are not clinical accuracy figures.** Real validation needs real CT with expert segmentations (e.g. PhysioNet CT-ICH) played back the way you will use the app.

```
npm test                                  # unit tests (Node, no dependencies)
python3 tests/make_video.py /tmp/e2e      # synthetic video
python3 tests/e2e.py /tmp/e2e             # browser test: pip install playwright pillow numpy opencv-python-headless; ffmpeg
```

## Limitations (read before trusting a number)

- **No Hounsfield units.** A screen shows a window of the data; non-standard brightness shifts the threshold. Use the manual grey threshold and check every outline.
- **Scale is assumed** unless you use the ruler or crop width: volume scales with its square (≈ ±10–16 %). Spacing is linear.
- **Skipped images** cannot be recovered; the viewer often jumps several images per scroll step. The app uses the real gaps, and the 3D panel reports how many images the video contains.
- **Uneven scrolling** cannot be corrected without image numbers: on a recording with known numbers, equal spacing per kept frame was 25 % low; a change-between-slices proxy was not reliable enough to apply, so it is only reported as a warning.
- **Phone tilt** is measured, not corrected: the test phone video had 3.9° roll and 1.7 % keystone (below 3 % area error). A steep angle will bias areas.
- **Repeatability** of the phone video over 9 runs: 54–67 mL (mean about 61, SD about 5), because which frames are kept varies between runs.
- **Skull-model estimate** is ±20 % (head proportions vary), needs most of the head in the series, and is never allowed to overwrite a printed or typed thickness.
- **Not handled:** intraventricular blood (included unless you tap it out), extra-axial blood near the skull (cut by the margin), calcified or venous structures touching the clot.
- Classical image processing, not a trained model.

## Deploy on GitHub Pages (free, HTTPS – needed for camera and install)

Push to `main`; under **Settings → Pages** set *Source: GitHub Actions*. The workflow runs the tests and publishes `https://<you>.github.io/CT-BeHaVe/`. Open it on your phone → browser menu → **Add to Home Screen**; after the first load it works offline.
Local: `npm run serve` → <http://localhost:8080>. Offline OCR files are in `vendor/tesseract` (Tesseract.js, Apache-2.0); `npm run vendor-ocr` recreates them.

## Layout

```
index.html  sw.js  manifest.webmanifest  icons/   PWA shell
src/core.js   algorithms (browser + Node)         src/app.js  UI, video/camera/OCR glue
src/pdf.js    dependency-free PDF writer          src/dicom.js  offline DICOM reader   src/style.css
vendor/tesseract/   offline OCR     tests/   phantom, unit + browser tests     examples/   two synthetic clips (no patient data)
scripts/  .github/workflows/
```

## Privacy

Frames never leave the device: no network calls except fetching the app's own files. Do not film identifiable patient data unless your institution allows it; the app does not store videos, but your phone's camera app does.
