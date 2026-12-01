/**
 * One dropped sponsor logo → one stored logo, entirely in the browser (the
 * original file never leaves the device): decode, trim transparent and
 * near-white margins, reduce into the stored box, check how it shows on
 * white, and encode as a small PNG (or JPEG) data URI.
 *
 * The page's CSP allows no `fetch()` of `blob:`/`data:` URLs: images are
 * loaded through `Image` elements with object URLs and data URIs only.
 */

import {
  FOOTER_DATA_URI_RE,
  FOOTER_LOGO_MAX_CHARS,
  FOOTER_LOGO_MAX_H,
  FOOTER_LOGO_MAX_W,
} from './footer-settings.js';
import {
  LIGHT_CUT_MIN,
  fitLogoSize,
  lightCutShare,
  logoContrast,
  nextDownscale,
  scaleBox,
  svgIntrinsicSize,
  trimBounds,
  type LogoContrast,
  type TrimBox,
} from './logo-image.js';

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_PIXELS = 40_000_000;
const LOAD_TIMEOUT_MS = 15_000;
/** An SVG is rendered at this size on its long side */
const SVG_RENDER_PX = 2048;
/** Trim bounds are found on a copy at most this large */
const ANALYSIS_MAX_PX = 1024;
const JPEG_QUALITIES = [0.9, 0.8, 0.7];
/** Shrink-and-retry rounds after the full-size encodes */
const MAX_SHRINK_ROUNDS = 5;
const IMAGE_EXT_RE = /\.(png|jpe?g|svg|webp|gif|avif|bmp)$/i;

export type LogoPrepErrorKind = 'type' | 'size' | 'unreadable' | 'blank' | 'svg-size' | 'budget';

export class LogoPrepError extends Error {
  readonly kind: LogoPrepErrorKind;

  constructor(kind: LogoPrepErrorKind) {
    super(`Logo could not be prepared: ${kind}`);
    this.name = 'LogoPrepError';
    this.kind = kind;
  }
}

export interface PreparedLogo {
  dataUri: string;
  /** The stored bitmap's size */
  w: number;
  h: number;
  contrast: LogoContrast;
  /** The stored data URI, decoded — what the preview and downloads draw */
  image: HTMLImageElement;
}

/* ── canvas helpers ── */

function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  return canvas;
}

function release(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

function context2d(canvas: HTMLCanvasElement, readBack = false): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d', readBack ? { willReadFrequently: true } : undefined);
  if (!ctx) throw new LogoPrepError('unreadable');
  return ctx;
}

/** RGBA pixels of a canvas; a tainted canvas (cross-origin SVG content) is unreadable */
function pixelsOf(ctx: CanvasRenderingContext2D, w: number, h: number): Uint8ClampedArray {
  try {
    return ctx.getImageData(0, 0, w, h).data;
  } catch (_e) {
    throw new LogoPrepError('unreadable');
  }
}

/**
 * Draw `source`'s region into `ctx` at the destination box, halving through
 * intermediate canvases while the region is at least twice the target — one
 * big downscale step would skip pixels and look coarse.
 */
export function drawScaled(
  ctx: CanvasRenderingContext2D,
  source: CanvasImageSource,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
): void {
  if (!(dw > 0 && dh > 0 && sw > 0 && sh > 0)) return;
  let src: CanvasImageSource = source;
  let x = sx;
  let y = sy;
  let w = sw;
  let h = sh;
  const steps: HTMLCanvasElement[] = [];
  while (w >= dw * 2 && h >= dh * 2) {
    const nw = Math.max(1, Math.round(w / 2));
    const nh = Math.max(1, Math.round(h / 2));
    const step = makeCanvas(nw, nh);
    const sctx = step.getContext('2d');
    if (!sctx) break;
    sctx.imageSmoothingEnabled = true;
    sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(src, x, y, w, h, 0, 0, nw, nh);
    steps.push(step);
    src = step;
    x = 0;
    y = 0;
    w = nw;
    h = nh;
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, x, y, w, h, dx, dy, dw, dh);
  for (const step of steps) release(step);
}

/* ── decoding ── */

/** Load an image and wait for `onload`, so its natural size is known */
function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timer = window.setTimeout(() => {
      img.onload = null;
      img.onerror = null;
      reject(new LogoPrepError('unreadable'));
    }, LOAD_TIMEOUT_MS);
    img.onload = () => {
      window.clearTimeout(timer);
      resolve(img);
    };
    img.onerror = () => {
      window.clearTimeout(timer);
      reject(new LogoPrepError('unreadable'));
    };
    img.src = src;
  });
}

/**
 * A saved logo (PNG/JPEG data URI) as an image. Whatever this tool stores
 * fits the logo box, so a larger one was not made here — and a small file can
 * claim dimensions whose canvas would take gigabytes. It is refused before
 * anything draws it (the caller shows it as a logo that cannot be displayed).
 */
export async function decodeLogo(dataUri: string): Promise<HTMLImageElement> {
  const img = await loadImage(dataUri);
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  if (!w || !h || w > FOOTER_LOGO_MAX_W || h > FOOTER_LOGO_MAX_H) throw new LogoPrepError('unreadable');
  return img;
}

/** How a decoded logo shows on white — for logos loaded from saved settings */
export function measureContrast(img: HTMLImageElement): LogoContrast {
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  if (!w || !h) return 'ok';
  const canvas = makeCanvas(w, h);
  try {
    const ctx = context2d(canvas, true);
    ctx.drawImage(img, 0, 0);
    return logoContrast(pixelsOf(ctx, w, h), w, h);
  } catch (_e) {
    return 'ok';
  } finally {
    release(canvas);
  }
}

function isSvg(file: File): boolean {
  return file.type === 'image/svg+xml' || /\.svg$/i.test(file.name);
}

/**
 * An SVG file as a Blob URL whose root is sized 2048 px on its long side:
 * Firefox gives an SVG without intrinsic size a natural size of 0, Chrome
 * 300 × 150 — so the size is worked out here (`svgIntrinsicSize`: the file's
 * own width and height, else its viewBox) and only scaled, never reshaped.
 */
async function svgObjectUrl(file: File): Promise<{ url: string; sized: boolean }> {
  let text: string;
  try {
    text = await file.text();
  } catch (_e) {
    throw new LogoPrepError('unreadable');
  }
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const root = doc.documentElement;
  if (!root || root.localName !== 'svg' || doc.getElementsByTagName('parsererror').length > 0) {
    throw new LogoPrepError('unreadable');
  }

  const size = svgIntrinsicSize(
    root.getAttribute('width'),
    root.getAttribute('height'),
    root.getAttribute('viewBox'),
  );
  if (size) {
    // Without a viewBox a resized root would crop the drawing, not scale it
    if (!size.viewBox) root.setAttribute('viewBox', `0 0 ${size.w} ${size.h}`);
    const s = SVG_RENDER_PX / Math.max(size.w, size.h);
    root.setAttribute('width', String(Math.max(1, Math.round(size.w * s))));
    root.setAttribute('height', String(Math.max(1, Math.round(size.h * s))));
  }
  const svg = new XMLSerializer().serializeToString(doc);
  return { url: URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' })), sized: size !== null };
}

/** Accept anything that says it is an image, or is named like one */
function looksLikeImage(file: File): boolean {
  return file.type.startsWith('image/') || IMAGE_EXT_RE.test(file.name);
}

/* ── encoding ── */

function validUri(uri: string): boolean {
  return uri.length <= FOOTER_LOGO_MAX_CHARS && FOOTER_DATA_URI_RE.test(uri);
}

/** A copy of the canvas on white (JPEG has no transparency) */
function flattened(canvas: HTMLCanvasElement): HTMLCanvasElement {
  const flat = makeCanvas(canvas.width, canvas.height);
  const ctx = context2d(flat);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, flat.width, flat.height);
  ctx.drawImage(canvas, 0, 0);
  return flat;
}

/** One dropped file → a stored logo, or a `LogoPrepError` saying why not */
export async function prepareLogo(file: File): Promise<PreparedLogo> {
  // 1. Gate
  if (!looksLikeImage(file)) throw new LogoPrepError('type');
  if (file.size > MAX_FILE_BYTES) throw new LogoPrepError('size');

  // 2. Decode
  const svg = isSvg(file);
  let url: string;
  let sized = true;
  if (svg) {
    const result = await svgObjectUrl(file);
    url = result.url;
    sized = result.sized;
  } else {
    url = URL.createObjectURL(file);
  }

  try {
    const img = await loadImage(url).catch((e: unknown) => {
      throw svg && !sized ? new LogoPrepError('svg-size') : e;
    });
    const sw = img.naturalWidth;
    const sh = img.naturalHeight;
    if (!sw || !sh) throw new LogoPrepError(svg ? 'svg-size' : 'unreadable');
    if (sw * sh > MAX_PIXELS) throw new LogoPrepError('size');

    // 3. Analyse on a reduced copy
    const a = Math.min(1, ANALYSIS_MAX_PX / Math.max(sw, sh));
    const aw = Math.max(1, Math.round(sw * a));
    const ah = Math.max(1, Math.round(sh * a));
    const analysis = makeCanvas(aw, ah);
    let box: TrimBox | null;
    /** The share of the logo's visible pixels the trim cuts away (light artwork) */
    let cutShare = 0;
    try {
      const actx = context2d(analysis, true);
      actx.imageSmoothingEnabled = true;
      actx.imageSmoothingQuality = 'high';
      actx.drawImage(img, 0, 0, aw, ah);
      const pixels = pixelsOf(actx, aw, ah);
      box = trimBounds(pixels, aw, ah);
      if (box) cutShare = lightCutShare(pixels, aw, ah, box);
    } finally {
      release(analysis);
    }
    if (!box) throw new LogoPrepError('blank');

    // 4. Crop from the source, at the stored size (never upscaled)
    const crop = scaleBox(box, sw / aw, sh / ah, sw, sh);
    const target = fitLogoSize(crop.w, crop.h);

    // 5.–7. Downscale, check contrast, encode within the budget
    let scale = 1;
    let contrast: LogoContrast | null = null;
    let dataUri: string | null = null;
    let lastChars = 0;
    for (let round = 0; round <= MAX_SHRINK_ROUNDS && !dataUri; round++) {
      const w = Math.max(1, Math.round(target.w * scale));
      const h = Math.max(1, Math.round(target.h * scale));
      const canvas = makeCanvas(w, h);
      try {
        const ctx = context2d(canvas, round === 0);
        drawScaled(ctx, img, crop.x, crop.y, crop.w, crop.h, 0, 0, w, h);
        if (contrast === null) contrast = logoContrast(pixelsOf(ctx, w, h), w, h);
        if (round === 0) {
          const png = canvas.toDataURL('image/png');
          lastChars = png.length;
          if (validUri(png)) {
            dataUri = png;
            break;
          }
        }
        const flat = flattened(canvas);
        try {
          for (const quality of JPEG_QUALITIES) {
            const jpeg = flat.toDataURL('image/jpeg', quality);
            if (FOOTER_DATA_URI_RE.test(jpeg)) lastChars = jpeg.length;
            if (validUri(jpeg)) {
              dataUri = jpeg;
              break;
            }
          }
        } finally {
          release(flat);
        }
      } finally {
        release(canvas);
      }
      scale *= nextDownscale(lastChars || FOOTER_LOGO_MAX_CHARS * 2, FOOTER_LOGO_MAX_CHARS);
    }
    if (!dataUri) throw new LogoPrepError('budget');

    // 8. Adopt exactly what is stored
    const image = await decodeLogo(dataUri);
    // What is left may look fine while a light part of the logo was cut away
    // with the margins: that is said too (now — the stored copy cannot tell)
    const shown = contrast ?? 'ok';
    return {
      dataUri,
      w: image.naturalWidth,
      h: image.naturalHeight,
      contrast: shown === 'ok' && cutShare >= LIGHT_CUT_MIN ? 'partly-light' : shown,
      image,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}
