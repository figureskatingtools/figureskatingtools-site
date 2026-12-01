/**
 * Downloads shared by the header banner and the sponsor footer: saving a
 * blob under a file name, canvas → PNG/JPEG blob, and a hand-built 24 bpp BMP
 * writer (canvas has no native BMP encoder), plus the file-name slug.
 */

/** Object URLs for downloads are revoked lazily so the browser can start the save */
export const DOWNLOAD_REVOKE_MS = 5000;

/** A file-name slug: lowercase, every run of other characters → `_`, no `_` at the ends */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9äö]+/gi, '_')
    .replace(/^_|_$/g, '');
}

/** Hand a blob to the browser as a download */
export function save(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_REVOKE_MS);
}

export function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Canvas export failed'))),
      type,
      quality
    );
  });
}

/**
 * Hand-built 24 bpp BMP writer. BMP has no transparency: a pixel that is not
 * fully opaque is composited on white (the banner's background is opaque, so
 * this only ever matters for the footer — without it, transparent turns black).
 */
export function canvasToBmp(canvas: HTMLCanvasElement): Blob {
  const w = canvas.width;
  const h = canvas.height;
  const ctx = canvas.getContext('2d')!;
  const data = ctx.getImageData(0, 0, w, h).data;

  const rowSize = w * 3 + ((4 - ((w * 3) % 4)) % 4);
  const size = 54 + rowSize * h;
  const buffer = new ArrayBuffer(size);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  view.setUint8(0, 0x42); // 'B'
  view.setUint8(1, 0x4d); // 'M'
  view.setUint32(2, size, true);
  view.setUint32(10, 54, true);   // pixel data offset
  view.setUint32(14, 40, true);   // DIB header size
  view.setInt32(18, w, true);
  view.setInt32(22, h, true);
  view.setUint16(26, 1, true);    // planes
  view.setUint16(28, 24, true);   // bits per pixel
  view.setUint32(34, rowSize * h, true);

  let p = 54;
  for (let y = h - 1; y >= 0; y--) { // BMP rows are stored bottom-up
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const a = data[i + 3];
      if (a === 255) {
        bytes[p++] = data[i + 2]; // B
        bytes[p++] = data[i + 1]; // G
        bytes[p++] = data[i];     // R
      } else {
        const white = 255 - a;
        bytes[p++] = Math.round((data[i + 2] * a) / 255 + white);
        bytes[p++] = Math.round((data[i + 1] * a) / 255 + white);
        bytes[p++] = Math.round((data[i] * a) / 255 + white);
      }
    }
    p += rowSize - w * 3; // row padding
  }

  return new Blob([buffer], { type: 'image/bmp' });
}
