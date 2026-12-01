/**
 * Unit tests for the sponsor logo maths (`site/src/tools/banner/logo-image.ts`)
 * over small synthetic RGBA images: which margins are trimmed, how boxes and
 * sizes scale, and which logos are too light for the white footer.
 */

import { describe, expect, it } from 'vitest';

import {
  fitLogoSize,
  logoContrast,
  nextDownscale,
  scaleBox,
  trimBounds,
} from '../../../src/tools/banner/logo-image.js';

type Rgba = [number, number, number, number];

const CLEAR: Rgba = [0, 0, 0, 0];
const WHITE: Rgba = [255, 255, 255, 255];
const BLACK: Rgba = [0, 0, 0, 255];
const BLUE: Rgba = [20, 40, 160, 255];

/** A `width` × `height` image filled with `fill` */
function image(width: number, height: number, fill: Rgba) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let p = 0; p < width * height; p++) data.set(fill, p * 4);
  /** Paint a rectangle */
  function rect(x: number, y: number, w: number, h: number, color: Rgba) {
    for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) data.set(color, (yy * width + xx) * 4);
    return api;
  }
  const api = { data, width, height, rect };
  return api;
}

describe('trimBounds', () => {
  it('trims transparent margins, padded by one pixel', () => {
    const img = image(20, 10, CLEAR).rect(5, 3, 8, 4, BLACK);
    expect(trimBounds(img.data, img.width, img.height)).toEqual({ x: 4, y: 2, w: 10, h: 6 });
  });

  it('trims opaque white margins', () => {
    const img = image(20, 10, WHITE).rect(5, 3, 8, 4, BLUE);
    expect(trimBounds(img.data, img.width, img.height)).toEqual({ x: 4, y: 2, w: 10, h: 6 });
  });

  it('trims near-white JPEG noise', () => {
    const img = image(20, 10, WHITE).rect(0, 0, 3, 3, [245, 250, 247, 255]).rect(18, 8, 2, 2, [241, 241, 241, 255]);
    img.rect(5, 3, 8, 4, BLACK);
    expect(trimBounds(img.data, img.width, img.height)).toEqual({ x: 4, y: 2, w: 10, h: 6 });
  });

  it('keeps a coloured plate whole', () => {
    const img = image(20, 10, CLEAR).rect(2, 1, 16, 8, BLUE).rect(6, 3, 4, 4, WHITE);
    expect(trimBounds(img.data, img.width, img.height)).toEqual({ x: 1, y: 0, w: 18, h: 10 });
  });

  it('ignores faint alpha', () => {
    const img = image(20, 10, CLEAR).rect(0, 0, 20, 2, [0, 0, 0, 16]).rect(5, 5, 2, 2, BLACK);
    expect(trimBounds(img.data, img.width, img.height)).toEqual({ x: 4, y: 4, w: 4, h: 4 });
  });

  it('keeps the shape of a white logo on transparency', () => {
    const img = image(20, 10, CLEAR).rect(3, 2, 10, 5, WHITE);
    expect(trimBounds(img.data, img.width, img.height)).toEqual({ x: 2, y: 1, w: 12, h: 7 });
  });

  it('gives null for a blank or all-white image', () => {
    const blank = image(8, 8, CLEAR);
    expect(trimBounds(blank.data, 8, 8)).toBeNull();
    const white = image(8, 8, WHITE);
    expect(trimBounds(white.data, 8, 8)).toBeNull();
    const nearWhite = image(8, 8, [250, 250, 250, 255]);
    expect(trimBounds(nearWhite.data, 8, 8)).toBeNull();
  });

  it('clamps the padding at the edges', () => {
    const corner = image(10, 6, CLEAR).rect(0, 0, 3, 2, BLACK);
    expect(trimBounds(corner.data, 10, 6)).toEqual({ x: 0, y: 0, w: 4, h: 3 });
    const far = image(10, 6, WHITE).rect(8, 5, 2, 1, BLACK);
    expect(trimBounds(far.data, 10, 6)).toEqual({ x: 7, y: 4, w: 3, h: 2 });
    const full = image(10, 6, BLACK);
    expect(trimBounds(full.data, 10, 6)).toEqual({ x: 0, y: 0, w: 10, h: 6 });
  });
});

describe('scaleBox', () => {
  it('rounds outwards', () => {
    expect(scaleBox({ x: 3, y: 2, w: 5, h: 4 }, 2.5, 2.5, 1000, 1000)).toEqual({ x: 7, y: 5, w: 13, h: 10 });
    expect(scaleBox({ x: 1, y: 1, w: 2, h: 2 }, 1, 1, 10, 10)).toEqual({ x: 1, y: 1, w: 2, h: 2 });
  });

  it('clamps to the source and keeps at least one pixel', () => {
    expect(scaleBox({ x: 5, y: 5, w: 10, h: 10 }, 3, 3, 40, 30)).toEqual({ x: 15, y: 15, w: 25, h: 15 });
    expect(scaleBox({ x: 0, y: 0, w: 0, h: 0 }, 4, 4, 40, 30)).toEqual({ x: 0, y: 0, w: 1, h: 1 });
    expect(scaleBox({ x: 50, y: 50, w: 5, h: 5 }, 1, 1, 40, 30)).toEqual({ x: 39, y: 29, w: 1, h: 1 });
  });

  it('scales each axis on its own', () => {
    // A 100 × 8000 source analysed at 13 × 1024: the two scales differ (7.69 and
    // 7.81), and with the horizontal one the bottom rows would map 120 px too high
    const box = { x: 0, y: 1011, w: 13, h: 13 };
    expect(scaleBox(box, 100 / 13, 8000 / 1024, 100, 8000)).toEqual({ x: 0, y: 7898, w: 100, h: 102 });
    expect(scaleBox({ x: 2, y: 3, w: 4, h: 5 }, 2, 10, 100, 100)).toEqual({ x: 4, y: 30, w: 8, h: 50 });
  });
});

describe('fitLogoSize', () => {
  it('fits into 640 × 220 without upscaling', () => {
    expect(fitLogoSize(4000, 1000)).toEqual({ w: 640, h: 160 });
    expect(fitLogoSize(100, 900)).toEqual({ w: 24, h: 220 });
    expect(fitLogoSize(300, 100)).toEqual({ w: 300, h: 100 });
  });

  it('keeps each side at least one pixel', () => {
    expect(fitLogoSize(10000, 1)).toEqual({ w: 640, h: 1 });
    expect(fitLogoSize(200, 50, 100, 100)).toEqual({ w: 100, h: 25 });
  });
});

describe('nextDownscale', () => {
  it('shrinks by the square root of the overshoot, with a margin', () => {
    expect(nextDownscale(100_000, 78_000)).toBeCloseTo(Math.sqrt(0.78) * 0.95, 6);
  });

  it('stays between 0.5 and 0.9', () => {
    expect(nextDownscale(1_000_000, 78_000)).toBe(0.5);
    expect(nextDownscale(80_000, 78_000)).toBe(0.9);
    expect(nextDownscale(0, 78_000)).toBe(0.9);
    expect(nextDownscale(NaN, 78_000)).toBe(0.5);
  });
});

describe('logoContrast', () => {
  it('finds a white logo on transparency light', () => {
    const img = image(20, 10, CLEAR).rect(3, 2, 10, 5, WHITE);
    expect(logoContrast(img.data, img.width, img.height)).toBe('light');
  });

  it('finds yellow on transparency light', () => {
    const img = image(20, 10, CLEAR).rect(3, 2, 10, 5, [255, 255, 0, 255]);
    expect(logoContrast(img.data, img.width, img.height)).toBe('light');
  });

  it('finds black on transparency fine', () => {
    const img = image(20, 10, CLEAR).rect(3, 2, 10, 5, BLACK);
    expect(logoContrast(img.data, img.width, img.height)).toBe('ok');
  });

  it('finds half white, half black on transparency partly light', () => {
    const img = image(20, 10, CLEAR).rect(2, 2, 8, 6, WHITE).rect(10, 2, 8, 6, BLACK);
    expect(logoContrast(img.data, img.width, img.height)).toBe('partly-light');
  });

  it('finds a thin dark wordmark on opaque white fine', () => {
    const img = image(100, 20, WHITE).rect(20, 9, 60, 2, BLACK);
    expect(logoContrast(img.data, img.width, img.height)).toBe('ok');
  });

  it('finds an opaque all-but-white image light', () => {
    const img = image(100, 20, WHITE).rect(0, 0, 3, 3, BLACK);
    expect(logoContrast(img.data, img.width, img.height)).toBe('light');
  });

  it('finds an invisible image light', () => {
    const img = image(10, 10, CLEAR);
    expect(logoContrast(img.data, img.width, img.height)).toBe('light');
  });
});
