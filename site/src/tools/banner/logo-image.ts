/**
 * The maths of preparing a dropped sponsor logo, over raw RGBA pixel arrays
 * (the `ImageData.data` layout): which margins to trim, how far to scale it,
 * and whether it will be hard to see on the footer's white background.
 *
 * Everything is judged as the logo prints — composited on white — so a
 * transparent margin and a white one are the same thing.
 */

import { FOOTER_LOGO_MAX_H, FOOTER_LOGO_MAX_W } from './footer-settings.js';

/** Four bytes per pixel: R, G, B, A */
export type Pixels = ArrayLike<number>;

/** Alpha at or below this is "transparent" */
export const TRIM_ALPHA_MIN = 16;
/** Every channel at or above this (composited on white) is "white" */
export const TRIM_WHITE_MIN = 240;

export interface TrimBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type LogoContrast = 'ok' | 'partly-light' | 'light';

/** Luminance at or above this (composited on white) is "light" */
const LIGHT_LUMINANCE = 225;
/** An image with fewer visible pixels than this share has transparency */
const OPAQUE_SHARE = 0.98;
/** Light share of the visible pixels of a transparent logo */
const LIGHT_SHARE = 0.9;
const PARTLY_LIGHT_SHARE = 0.5;
/** An opaque logo with less dark than this share is all background */
const OPAQUE_DARK_SHARE = 0.005;

/** One channel composited on white */
function onWhite(c: number, a: number): number {
  return (c * a) / 255 + 255 * (1 - a / 255);
}

/** The bounding box `[x0, y0, x1, y1]` (inclusive) grown by 1 px and clamped */
function padded(x0: number, y0: number, x1: number, y1: number, width: number, height: number): TrimBox {
  const left = Math.max(0, x0 - 1);
  const top = Math.max(0, y0 - 1);
  const right = Math.min(width, x1 + 2);
  const bottom = Math.min(height, y1 + 2);
  return { x: left, y: top, w: right - left, h: bottom - top };
}

/**
 * The part of the image worth keeping: the bounding box of its "ink" (a
 * visible pixel that is not near-white on white), padded by 1 px. Only
 * transparent and near-white margins go — a coloured plate is ink and stays.
 * A logo with no ink but transparency (white on transparent) keeps the box of
 * its visible pixels; a blank or all-white image gives null.
 */
export function trimBounds(data: Pixels, width: number, height: number): TrimBox | null {
  let ink: [number, number, number, number] | null = null;
  let visible: [number, number, number, number] | null = null;
  let transparent = false;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const a = data[i + 3];
      if (a <= TRIM_ALPHA_MIN) {
        transparent = true;
        continue;
      }
      visible = visible
        ? [Math.min(visible[0], x), Math.min(visible[1], y), Math.max(visible[2], x), Math.max(visible[3], y)]
        : [x, y, x, y];
      if (
        onWhite(data[i], a) < TRIM_WHITE_MIN ||
        onWhite(data[i + 1], a) < TRIM_WHITE_MIN ||
        onWhite(data[i + 2], a) < TRIM_WHITE_MIN
      ) {
        ink = ink
          ? [Math.min(ink[0], x), Math.min(ink[1], y), Math.max(ink[2], x), Math.max(ink[3], y)]
          : [x, y, x, y];
      }
    }
  }
  if (ink) return padded(ink[0], ink[1], ink[2], ink[3], width, height);
  if (visible && transparent) return padded(visible[0], visible[1], visible[2], visible[3], width, height);
  return null;
}

/**
 * A box found on a reduced analysis canvas, mapped back to source pixels:
 * rounded outwards, clamped to the source, at least 1 × 1. Each axis has its
 * own scale: the analysis canvas's sides are rounded separately, so on a very
 * long image the two differ enough to move the box off the logo.
 */
export function scaleBox(box: TrimBox, scaleX: number, scaleY: number, maxW: number, maxH: number): TrimBox {
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  const x0 = clamp(Math.floor(box.x * scaleX), 0, Math.max(0, maxW - 1));
  const y0 = clamp(Math.floor(box.y * scaleY), 0, Math.max(0, maxH - 1));
  const x1 = clamp(Math.ceil((box.x + box.w) * scaleX), 0, maxW);
  const y1 = clamp(Math.ceil((box.y + box.h) * scaleY), 0, maxH);
  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

/** The stored bitmap size of a logo: fitted into the box, never upscaled */
export function fitLogoSize(
  w: number,
  h: number,
  maxW: number = FOOTER_LOGO_MAX_W,
  maxH: number = FOOTER_LOGO_MAX_H,
): { w: number; h: number } {
  if (!(w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h))) return { w: 1, h: 1 };
  const s = Math.min(1, maxW / w, maxH / h);
  return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) };
}

/** The factor to shrink by when an encoded logo is `chars` long and must fit `budget` */
export function nextDownscale(chars: number, budget: number): number {
  const f = Math.sqrt(budget / chars) * 0.95;
  if (Number.isNaN(f)) return 0.5;
  return Math.min(0.9, Math.max(0.5, f));
}

/**
 * How well the logo shows on white: a transparent logo that is mostly light
 * (white text for dark backgrounds) is `light`, half of it `partly-light`; an
 * opaque one is `light` only when it is practically all background.
 */
export function logoContrast(data: Pixels, width: number, height: number): LogoContrast {
  const total = width * height;
  let visible = 0;
  let light = 0;
  for (let p = 0; p < total; p++) {
    const i = p * 4;
    const a = data[i + 3];
    if (a <= TRIM_ALPHA_MIN) continue;
    visible++;
    const lum =
      0.2126 * onWhite(data[i], a) + 0.7152 * onWhite(data[i + 1], a) + 0.0722 * onWhite(data[i + 2], a);
    if (lum >= LIGHT_LUMINANCE) light++;
  }
  if (visible === 0) return 'light';
  if (visible < total * OPAQUE_SHARE) {
    const share = light / visible;
    if (share >= LIGHT_SHARE) return 'light';
    if (share >= PARTLY_LIGHT_SHARE) return 'partly-light';
    return 'ok';
  }
  return (visible - light) / total < OPAQUE_DARK_SHARE ? 'light' : 'ok';
}
