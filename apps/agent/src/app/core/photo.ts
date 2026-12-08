import { Camera, CameraResultType, CameraSource } from '@capacitor/camera';
import { metaFor, notePhoto } from './photo-meta';

/** Takes a photo, resized on the phone so it uploads on weak networks (~200 KB). */
export async function takePhoto(from: 'camera' | 'gallery' = 'camera'): Promise<{ blob: Blob; url: string } | null> {
  try {
    const p = await Camera.getPhoto({ quality: 60, width: 1280, resultType: CameraResultType.Uri,
      source: from === 'gallery' ? CameraSource.Photos : CameraSource.Camera, correctOrientation: true });
    if (!p.webPath) return null;
    const blob = await (await fetch(p.webPath)).blob();
    // EXIF (camera, time, GPS): the plugin's copy of the original's, and whatever the resized file still has
    notePhoto(blob, await metaFor(blob, from === 'gallery' ? 'gallery' : 'camera', (p as { exif?: Record<string, unknown> }).exif));
    return { blob, url: p.webPath };
  } catch {
    return null;   // cancelled
  }
}

/**
 * The copy of a result sheet that is sent: big and sharp enough for the AI that reads the handwritten figures
 * (small digits stay many pixels high, pen strokes aren't blurred by compression), about 400–700 KB. Still one photo
 * per unit, so it costs the agent little data. Other photos (chat, reports) stay light.
 */
export const SHEET_MAX_PX = 2000;
export const SHEET_QUALITY = 0.8;

/**
 * A result sheet photo: the full-resolution original (kept on the phone in case the room needs it) and a good copy
 * (SHEET_MAX_PX, SHEET_QUALITY) that is sent straight away.
 */
export async function takeSheetPhoto(): Promise<{ original: Blob; small: Blob; url: string } | null> {
  try {
    const p = await Camera.getPhoto({ quality: 92, resultType: CameraResultType.Uri, source: CameraSource.Camera, correctOrientation: true });
    if (!p.webPath) return null;
    const original = await (await fetch(p.webPath)).blob();
    const small = await shrink(original, SHEET_MAX_PX, SHEET_QUALITY);
    // The sent copy loses the EXIF when resized: read it from the original, for both
    const meta = await metaFor(original, 'camera', (p as { exif?: Record<string, unknown> }).exif);
    notePhoto(original, meta); notePhoto(small, meta);
    return { original, small, url: p.webPath };
  } catch {
    return null;   // cancelled
  }
}

export async function shrink(blob: Blob, max: number, quality: number): Promise<Blob> {
  try {
    const img = await createImageBitmap(blob);
    const k = Math.min(1, max / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
    return await new Promise<Blob>((res) => c.toBlob((b) => res(b ?? blob), 'image/jpeg', quality));
  } catch {
    return blob;   // can't decode here: send it as it is
  }
}
