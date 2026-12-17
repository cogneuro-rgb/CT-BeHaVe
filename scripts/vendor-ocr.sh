#!/usr/bin/env bash
# Copies the offline OCR engine (Tesseract.js + English model) into ./vendor/tesseract so BEHaVE can read
# the slice thickness / location / window text burned into CT-viewer screens with no network at run time.
# Needs Node/npm once, on a machine with internet. Safe to re-run.
set -euo pipefail
cd "$(dirname "$0")/.."
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
( cd "$TMP" && npm init -y >/dev/null && npm install --silent tesseract.js@7 @tesseract.js-data/eng )
D=vendor/tesseract; mkdir -p "$D/lang"
cp "$TMP/node_modules/tesseract.js/dist/tesseract.min.js" "$TMP/node_modules/tesseract.js/dist/worker.min.js" "$D/"
cp "$TMP"/node_modules/tesseract.js-core/tesseract-core-*lstm.wasm.js "$D/"
cp "$TMP/node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz" "$D/lang/"
cp "$TMP/node_modules/tesseract.js/LICENSE.md" "$D/LICENSE-tesseract.js.md" 2>/dev/null || true
echo "Vendored OCR into $D ($(du -sh "$D" | cut -f1))"
