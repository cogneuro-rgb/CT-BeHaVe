"""Write a synthetic head-CT DICOM series (ellipsoid skull, brain, one ellipsoid haematoma of known volume) for the DICOM reader tests.
usage: python3 tests/make_dicom.py OUTDIR [explicit|implicit|rle|j2k|mixed]   -> OUTDIR/*.dcm and OUTDIR/truth.json (needs pydicom, numpy)
"""
import json, os, sys, numpy as np, pydicom
from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
from pydicom.uid import generate_uid, ExplicitVRLittleEndian, ImplicitVRLittleEndian, RLELossless, JPEG2000Lossless, CTImageStorage
from pydicom.encaps import encapsulate
out = sys.argv[1]; kind = sys.argv[2] if len(sys.argv) > 2 else 'explicit'
os.makedirs(out, exist_ok=True)
R = 512; PX = 0.45; PITCH = 2.5; N = 58; rng = np.random.default_rng(7)
yy, xx = np.mgrid[0:R, 0:R]; X = (xx - R / 2 + 0.5) * PX; Y = (yy - R / 2 + 0.5) * PX
CLOT = dict(c=(18.0, -10.0, 8.0), ax=(16.0, 22.0, 14.0), hu=68.0)           # x, y, z centre; semi-axes (mm)
truth = dict(clot_ml=4 / 3 * np.pi * 16 * 22 * 14 / 1000, px=PX, pitch=PITCH, n=N)
json.dump(truth, open(os.path.join(out, 'truth.json'), 'w'))
suid = generate_uid(); study = generate_uid(); frame = generate_uid()
def slice_hu(z):
    hu = np.full((R, R), -1000.0)
    outer = (X / 78) ** 2 + (Y / 98) ** 2 + (z / 84) ** 2; inner = (X / 70) ** 2 + (Y / 90) ** 2 + (z / 76) ** 2
    hu[outer <= 1] = 40.0                                   # scalp / soft tissue
    hu[(outer <= 1) & (inner > 1)] = 900.0                  # skull
    hu[(inner <= 1)] = 34.0 + rng.normal(0, 3.5, (inner <= 1).sum())
    cx, cy, cz = CLOT['c']; a, b, c = CLOT['ax']; cl = ((X - cx) / a) ** 2 + ((Y - cy) / b) ** 2 + ((z - cz) / c) ** 2 <= 1
    hu[cl & (inner <= 1)] = CLOT['hu'] + rng.normal(0, 3.5, (cl & (inner <= 1)).sum())
    hu[(np.abs(X) < 60) & (Y > 100) & (Y < 106)] = 120.0   # table
    return hu
def write(i, z, fn, uid, desc, hu, rev=False, nslice=None):
    fm = FileMetaDataset(); fm.MediaStorageSOPClassUID = CTImageStorage; fm.MediaStorageSOPInstanceUID = generate_uid()
    fm.TransferSyntaxUID = {'explicit': ExplicitVRLittleEndian, 'mixed': ExplicitVRLittleEndian, 'implicit': ImplicitVRLittleEndian, 'rle': RLELossless, 'j2k': JPEG2000Lossless}[kind]
    ds = FileDataset(fn, {}, file_meta=fm, preamble=b'\0' * 128)
    ds.SOPClassUID = CTImageStorage; ds.SOPInstanceUID = fm.MediaStorageSOPInstanceUID; ds.Modality = 'CT'
    ds.PatientName = 'TEST^SYNTHETIC'; ds.PatientID = 'X0'; ds.PatientAge = '067Y'
    ds.StudyInstanceUID = study; ds.SeriesInstanceUID = uid; ds.FrameOfReferenceUID = frame; ds.SeriesDescription = desc
    ds.ImageType = ['ORIGINAL', 'PRIMARY', 'AXIAL']; ds.InstanceNumber = (nslice - i) if rev else (i + 1)
    ds.ImagePositionPatient = [-R / 2 * PX, -R / 2 * PX, float(z)]; ds.ImageOrientationPatient = [1, 0, 0, 0, 1, 0]
    ds.SliceLocation = float(z); ds.SliceThickness = PITCH; ds.PixelSpacing = [PX, PX]
    ds.Rows = R; ds.Columns = R; ds.SamplesPerPixel = 1; ds.PhotometricInterpretation = 'MONOCHROME2'
    ds.BitsAllocated = 16; ds.BitsStored = 12; ds.HighBit = 11; ds.PixelRepresentation = 0
    ds.RescaleIntercept = -1024; ds.RescaleSlope = 1; ds.WindowCenter = 40; ds.WindowWidth = 80
    item = Dataset(); item.ReferencedSOPClassUID = CTImageStorage; item.ReferencedSOPInstanceUID = generate_uid()   # sequences with undefined lengths must be skipped
    inner = Dataset(); inner.CodeValue = '113704'; inner.CodingSchemeDesignator = 'DCM'; item.PurposeOfReferenceCodeSequence = [inner]
    ds.ReferencedImageSequence = [item]; ds['ReferencedImageSequence'].is_undefined_length = True; item.is_undefined_length_sequence_item = True
    stored = np.clip(hu + 1024, 0, 4095).astype('<u2')
    if kind == 'rle':
        ds.PixelData = encapsulate([rle_encode(stored)]); ds['PixelData'].is_undefined_length = True; ds['PixelData'].VR = 'OB'
    elif kind == 'j2k':
        ds.PixelData = encapsulate([b'\xff\x4f\xff\x51not-really-j2k']); ds['PixelData'].is_undefined_length = True; ds['PixelData'].VR = 'OB'
    else:
        ds.PixelData = stored.tobytes()
    ds.save_as(fn, enforce_file_format=True) if hasattr(ds, 'save_as') else None
def rle_encode(arr):                                         # PackBits per byte plane, MSB plane first
    h, w = arr.shape; raw = arr.astype('<u2').view(np.uint8).reshape(-1, 2); segs = []
    for plane in (1, 0):
        b = raw[:, plane].tobytes(); o = bytearray(); i = 0
        while i < len(b):
            j = i
            while j + 1 < len(b) and b[j + 1] == b[i] and j - i < 127: j += 1
            if j > i: o += bytes([257 - (j - i + 1)]) + bytes([b[i]]); i = j + 1
            else:
                k = i
                while k + 1 < len(b) and (k + 2 >= len(b) or b[k + 1] != b[k + 2]) and k - i < 127: k += 1
                o += bytes([k - i]) + b[i:k + 1]; i = k + 1
        if len(o) % 2: o += b'\0'
        segs.append(bytes(o))
    hdr = np.zeros(16, '<u4'); hdr[0] = 2; hdr[1] = 64; hdr[2] = 64 + len(segs[0])
    return bytes(hdr.tobytes()) + segs[0] + segs[1]
zs = (np.arange(N) - (N - 1) / 2) * PITCH
order = np.arange(N); rev = kind == 'mixed'
for k, i in enumerate(order):
    write(i, zs[i], os.path.join(out, ('IM%04d' % (rng.integers(1, 9999)) if kind == 'mixed' else 'IM%03d.dcm' % i)) + ('' if kind != 'mixed' else '.dcm'), suid, 'Brain 2.5 H30', slice_hu(zs[i]), rev=rev, nslice=N)
if kind == 'mixed':                                          # plus a scout series and a bone-kernel short series that must be ignored
    s2 = generate_uid()
    for i in range(3): write(i, 0.0, os.path.join(out, 'scout%d.dcm' % i), s2, 'Scout', np.full((R, R), -500.0))
print(json.dumps(truth))
