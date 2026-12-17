"""Render a synthetic CT-viewer screen recording from the JS phantom (for the end-to-end test).
usage: python3 tests/make_video.py OUTDIR  -> OUTDIR/scroll.webm, OUTDIR/scroll.mp4, OUTDIR/truth.json, OUTDIR/slice_XX.png
"""
import json, os, subprocess, sys, numpy as np
from PIL import Image, ImageDraw, ImageFont
out = sys.argv[1]; os.makedirs(out, exist_ok=True)
CAMERA = '--camera' in sys.argv   # simulate a phone filming the monitor: perspective, blur, noise, dim whites, lifted blacks
here = os.path.dirname(os.path.abspath(__file__))
pgm = os.path.join(out, 'pgm')
truth = json.loads(subprocess.check_output(['node', os.path.join(here, 'phantom.js'), pgm]).decode().strip().splitlines()[-1])
json.dump(truth, open(os.path.join(out, 'truth.json'), 'w'))
try: font = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf', 20)
except Exception: font = ImageFont.load_default()
n = truth['n']; spacing = 5.0; z0 = -(n - 1) * spacing / 2
frames_dir = os.path.join(out, 'frames'); os.makedirs(frames_dir, exist_ok=True)
fi = 0
def screen(i, slc):
    img = Image.new('RGB', (1280, 720), (0, 0, 0)); ct = Image.open(slc).convert('RGB').resize((600, 600), Image.BILINEAR)
    img.paste(ct, (340, 60)); d = ImageDraw.Draw(img)
    z = z0 + i * spacing; loc = ('I %.1f' % abs(z)) if z < 0 else ('S %.1f' % z)
    d.text((20, 20), 'Series 3  Brain 5.0 H30', fill=(255, 255, 255), font=font)
    d.text((20, 50), 'Im: %d/%d' % (i + 1, n), fill=(255, 255, 255), font=font)
    d.text((20, 80), 'Thickness: 5.0mm', fill=(255, 255, 255), font=font)
    d.text((960, 20), 'Loc: %s' % loc, fill=(255, 255, 255), font=font)
    d.text((960, 50), 'FOV 180', fill=(255, 255, 255), font=font)
    d.text((20, 660), 'W:80 L:40', fill=(255, 255, 255), font=font)
    return img
for i in range(n):
    p = os.path.join(pgm, 's%03d.pgm' % i); Image.open(p).save(os.path.join(out, 'slice_%02d.png' % i))
    im = screen(i, os.path.join(out, 'slice_%02d.png' % i))
    reps = 5 if i % 3 == 0 else 3          # some slices held longer (a pause)
    for _ in range(reps):
        im.save(os.path.join(frames_dir, 'f%05d.png' % fi)); fi += 1
if CAMERA:
    import cv2
    rng = np.random.default_rng(3)
    src = np.float32([[0, 0], [1280, 0], [1280, 720], [0, 720]]); dst = np.float32([[40, 25], [1235, 5], [1260, 700], [20, 690]])  # keystone + slight rotation
    M = cv2.getPerspectiveTransform(src, dst)
    for fn in sorted(os.listdir(frames_dir)):
        im = cv2.imread(os.path.join(frames_dir, fn)).astype(np.float32)
        im = cv2.warpPerspective(im, M, (1280, 720), borderValue=(8, 8, 8))
        im = cv2.GaussianBlur(im, (0, 0), 1.1)
        im = 18 + im * (0.90 - 0.0) * 1.0                      # lifted blacks, whites at ~247
        im = 255 * (im / 255) ** 1.08                          # mild gamma
        im += rng.normal(0, 4.0, im.shape)                     # sensor noise
        im += (np.sin(np.arange(1280) / 3.0)[None, :, None] * 1.5)  # faint moire-like banding
        cv2.imwrite(os.path.join(frames_dir, fn), np.clip(im, 0, 255).astype(np.uint8))
fr = '10'
subprocess.check_call(['ffmpeg', '-y', '-loglevel', 'error', '-framerate', fr, '-i', os.path.join(frames_dir, 'f%05d.png'), '-c:v', 'libvpx-vp9', '-b:v', '2M', '-pix_fmt', 'yuv420p', os.path.join(out, 'scroll.webm')])
subprocess.check_call(['ffmpeg', '-y', '-loglevel', 'error', '-framerate', fr, '-i', os.path.join(frames_dir, 'f%05d.png'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', os.path.join(out, 'scroll.mp4')])
print('frames', fi, 'duration', fi / float(fr), 's', truth)
