# Example clips (synthetic — no patient data)

Both clips show the same computer-generated brain-window phantom (30 axial slices, 5 mm, intracranial width 130 mm)
containing one ellipsoidal haemorrhage of known size. Overlay text mimics a CT viewer (`Thickness`, `Loc`, `W:80 L:40`).

| file | what it simulates | true volume of the 30 sampled slices |
|---|---|---|
| `synthetic_phantom_screen_recording.mp4` | clean screen recording | **15.9 mL** (analytic ellipsoid 15.8 mL) |
| `synthetic_phantom_camera_style.mp4` | phone filming a monitor: keystone, blur, noise, dim whites, lifted blacks | same |

Load one with **Choose video** and press **Run default**. Regenerate with `python3 tests/make_video.py OUTDIR [--camera]`.
