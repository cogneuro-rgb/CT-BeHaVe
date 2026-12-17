#!/usr/bin/env bash
# Assembles the deployable static site into ./_site (what GitHub Pages publishes). No bundler needed.
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf _site && mkdir -p _site
cp -r index.html sw.js manifest.webmanifest icons src examples assets _site/
[ -d vendor ] && cp -r vendor _site/ || echo "note: vendor/ missing — OCR will be disabled (run scripts/vendor-ocr.sh)"
touch _site/.nojekyll
echo "Built _site ($(du -sh _site | cut -f1))"
