/**
 * What a photo says about itself: its EXIF data (camera, time taken, GPS, every other tag that can be read), kept
 * with the photo from the moment it is taken until it is uploaded, then sent to Rumfa next to it. Photos resized on
 * the phone lose their EXIF, so it is read from the original first.
 */
export interface PhotoMeta {
  source: 'camera' | 'gallery' | 'live-camera';
  takenAt?: string;                 // ISO time: EXIF DateTimeOriginal, else when the app took it
  lat?: number; lng?: number;       // EXIF GPS (the phone's own location is added when sending, if the photo has none)
  locationSource?: 'exif' | 'phone';
  make?: string; model?: string;
  width?: number; height?: number;
  exif: Record<string, unknown>;
}

/** Photos taken in this session and their metadata (the same Blob object goes into the outbox) */
const registry = new WeakMap<Blob, PhotoMeta>();
export function notePhoto(blob: Blob, meta: PhotoMeta) { registry.set(blob, meta); }
export function photoMeta(blob: Blob | null | undefined): PhotoMeta | null { return blob ? registry.get(blob) ?? null : null; }

const TAGS: Record<number, string> = {
  0x010f: 'Make', 0x0110: 'Model', 0x0112: 'Orientation', 0x011a: 'XResolution', 0x011b: 'YResolution', 0x0131: 'Software',
  0x0132: 'DateTime', 0x013b: 'Artist', 0x8298: 'Copyright', 0x829a: 'ExposureTime', 0x829d: 'FNumber', 0x8822: 'ExposureProgram',
  0x8827: 'ISO', 0x9000: 'ExifVersion', 0x9003: 'DateTimeOriginal', 0x9004: 'DateTimeDigitized', 0x9010: 'OffsetTime',
  0x9011: 'OffsetTimeOriginal', 0x9201: 'ShutterSpeedValue', 0x9202: 'ApertureValue', 0x9204: 'ExposureBiasValue', 0x9207: 'MeteringMode',
  0x9209: 'Flash', 0x920a: 'FocalLength', 0x9290: 'SubSecTime', 0x9291: 'SubSecTimeOriginal', 0xa002: 'PixelXDimension',
  0xa003: 'PixelYDimension', 0xa402: 'ExposureMode', 0xa403: 'WhiteBalance', 0xa405: 'FocalLengthIn35mmFilm', 0xa406: 'SceneCaptureType',
  0xa420: 'ImageUniqueID', 0xa433: 'LensMake', 0xa434: 'LensModel',
};
const GPS_TAGS: Record<number, string> = {
  0x0000: 'GPSVersionID', 0x0001: 'GPSLatitudeRef', 0x0002: 'GPSLatitude', 0x0003: 'GPSLongitudeRef', 0x0004: 'GPSLongitude',
  0x0005: 'GPSAltitudeRef', 0x0006: 'GPSAltitude', 0x0007: 'GPSTimeStamp', 0x000b: 'GPSDOP', 0x0010: 'GPSImgDirectionRef',
  0x0011: 'GPSImgDirection', 0x0012: 'GPSMapDatum', 0x001b: 'GPSProcessingMethod', 0x001d: 'GPSDateStamp', 0x001f: 'GPSHPositioningError',
};
const SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8, 11: 4, 12: 8 };

/** Reads the EXIF block of a JPEG (IFD0, the Exif IFD and the GPS IFD). Empty when there is none. */
export async function readExif(blob: Blob): Promise<Record<string, unknown>> {
  try {
    const buf = new DataView(await blob.slice(0, 256 * 1024).arrayBuffer());
    if (buf.getUint16(0) !== 0xffd8) return {};
    let off = 2;
    while (off + 4 < buf.byteLength) {
      const marker = buf.getUint16(off), len = buf.getUint16(off + 2);
      if (marker === 0xffe1 && buf.getUint32(off + 4) === 0x45786966) return readTiff(buf, off + 10);   // "Exif"
      if ((marker & 0xff00) !== 0xff00 || marker === 0xffda) break;   // start of image data: no EXIF
      off += 2 + len;
    }
  } catch { /* not a JPEG, or cut short */ }
  return {};
}

function readTiff(v: DataView, start: number): Record<string, unknown> {
  const le = v.getUint16(start) === 0x4949;
  const u16 = (o: number) => v.getUint16(start + o, le), u32 = (o: number) => v.getUint32(start + o, le), s32 = (o: number) => v.getInt32(start + o, le);
  const out: Record<string, unknown> = {};
  const value = (type: number, count: number, at: number): unknown => {
    const size = (SIZE[type] ?? 1) * count;
    const p = size > 4 ? u32(at) : at;   // offset to the data, or the data itself
    if (start + p + size > v.byteLength) return undefined;
    const one = (i: number): unknown => {
      const q = p + i * (SIZE[type] ?? 1);
      switch (type) {
        case 1: case 7: return v.getUint8(start + q);
        case 3: return u16(q);
        case 4: return u32(q);
        case 9: return s32(q);
        case 5: { const d = u32(q + 4); return d ? u32(q) / d : 0; }
        case 10: { const d = s32(q + 4); return d ? s32(q) / d : 0; }
        default: return undefined;
      }
    };
    if (type === 2) { let s = ''; for (let i = 0; i < count; i++) { const c = v.getUint8(start + p + i); if (!c) break; s += String.fromCharCode(c); } return s.trim(); }
    if (type === 7 && count > 16) return `(${count} bytes)`;
    if (count === 1) return one(0);
    return Array.from({ length: Math.min(count, 16) }, (_, i) => one(i));
  };
  const ifd = (o: number, names: Record<number, string>, prefix = '') => {
    if (!o || start + o + 2 > v.byteLength) return;
    const n = u16(o);
    for (let i = 0; i < n && i < 200; i++) {
      const e = o + 2 + i * 12;
      if (start + e + 12 > v.byteLength) break;
      const tag = u16(e), type = u16(e + 2), count = u32(e + 4);
      if (tag === 0x8769) { ifd(u32(e + 8), TAGS); continue; }          // Exif IFD
      if (tag === 0x8825) { ifd(u32(e + 8), GPS_TAGS); continue; }      // GPS IFD
      if (tag === 0x927c || tag === 0x9286) continue;                   // maker note, user comment: large and private
      const name = names[tag] ?? `${prefix}0x${tag.toString(16).padStart(4, '0')}`;
      const val = value(type, count, e + 8);
      if (val !== undefined && val !== '') out[name] = val;
    }
  };
  ifd(u32(4), TAGS);
  return out;
}

/** EXIF "2026:11:14 10:42:07" (+ offset when known) → ISO */
function exifTime(s: unknown, offset?: unknown): string | undefined {
  const m = typeof s === 'string' && /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(s);
  if (!m) return undefined;
  const tz = typeof offset === 'string' && /^[+-]\d{2}:\d{2}$/.test(offset) ? offset : '+01:00';   // Nigeria, when the phone doesn't say
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${tz}`);
  return isNaN(d.getTime()) ? undefined : d.toISOString();
}
function dms(v: unknown, ref: unknown): number | undefined {
  if (!Array.isArray(v) || v.length < 3) return undefined;
  const d = Number(v[0]) + Number(v[1]) / 60 + Number(v[2]) / 3600;
  return isFinite(d) ? (ref === 'S' || ref === 'W' ? -d : d) : undefined;
}

/**
 * Metadata for a photo: the EXIF read from the file (and the camera plugin's own EXIF, when it gives one), with the
 * time taken, camera and GPS pulled out for searching.
 */
export async function metaFor(blob: Blob, source: PhotoMeta['source'], nativeExif?: Record<string, unknown> | null): Promise<PhotoMeta> {
  const exif: Record<string, unknown> = { ...(nativeExif ?? {}), ...(await readExif(blob)) };
  for (const [k, v] of Object.entries(exif)) if (typeof v === 'string' && v.length > 300) exif[k] = v.slice(0, 300);
  const lat = dms(exif['GPSLatitude'], exif['GPSLatitudeRef']), lng = dms(exif['GPSLongitude'], exif['GPSLongitudeRef']);
  const num = (x: unknown) => (typeof x === 'number' && x > 0 ? x : typeof x === 'string' && Number(x) > 0 ? Number(x) : undefined);
  return {
    source,
    takenAt: exifTime(exif['DateTimeOriginal'] ?? exif['DateTime'], exif['OffsetTimeOriginal'] ?? exif['OffsetTime']) ?? new Date().toISOString(),
    ...(lat != null && lng != null && (lat || lng) ? { lat, lng, locationSource: 'exif' as const } : {}),
    make: typeof exif['Make'] === 'string' ? (exif['Make'] as string) : undefined,
    model: typeof exif['Model'] === 'string' ? (exif['Model'] as string) : undefined,
    width: num(exif['PixelXDimension'] ?? exif['ImageWidth']), height: num(exif['PixelYDimension'] ?? exif['ImageLength']),
    exif,
  };
}
