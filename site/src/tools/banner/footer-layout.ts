/**
 * Where the sponsor footer's logos go: a 1200 × 120 px strip for FS Manager
 * printouts, one row or two.
 *
 * "Equal visual weight": every logo gets the same area (a main sponsor a
 * larger one), and all of them grow together until the first touches the
 * row height or the row is full. A logo that cannot reach that size on its
 * own — very wide, very tall — is fitted alone and never shrinks the rest.
 */

export const FOOTER_WIDTH = 1200;
export const FOOTER_HEIGHT = 120;
/** Top and bottom padding */
export const FOOTER_PAD_Y = 10;
/** Between two rows */
export const FOOTER_ROW_GAP = 10;
/** Smallest gap between logos; half of the gap at each edge */
export const FOOTER_MIN_GAP = 24;
export const FOOTER_MAX_LOGO_WIDTH = 320;
/** A main sponsor's area: about a third larger per side */
export const FOOTER_MAIN_AREA_FACTOR = 1.75;
/** Two rows must draw over 15 % more logo area */
export const FOOTER_ONE_ROW_BIAS = 1.15;
/** Never two rows below this many sponsors */
export const FOOTER_TWO_ROW_MIN = 4;
/** Accent line thickness, and how far the logos move down */
export const FOOTER_ACCENT_HEIGHT = 4;
/** The header banner's gradient (generator.ts buildSvg) — keep in sync */
export const FOOTER_ACCENT_STOPS: ReadonlyArray<readonly [number, string]> = [
  [0, '#5561b3'],
  [0.45, '#24338a'],
  [1, '#231b52'],
];

export interface FooterLogoSize {
  w: number;
  h: number;
  main?: boolean;
}

export interface FooterBox {
  x: number;
  y: number;
  w: number;
  h: number;
  row: 0 | 1;
}

/** `boxes[i]` belongs to `logos[i]` */
export interface FooterLayout {
  rows: 1 | 2;
  boxes: FooterBox[];
}

const BISECT_STEPS = 50;

/** A logo's shape as the layout sees it */
interface Shape {
  /** Aspect ratio w/h (1 for anything unusable) */
  r: number;
  /** Area factor (main sponsors larger) */
  m: number;
}

interface Candidate {
  rows: 1 | 2;
  area: number;
  boxes: FooterBox[];
}

function shapeOf(logo: FooterLogoSize): Shape {
  const r = logo.w / logo.h;
  return {
    r: Number.isFinite(r) && r > 0 ? r : 1,
    m: logo.main ? FOOTER_MAIN_AREA_FACTOR : 1,
  };
}

/** A logo's drawn size at the shared size `b`, fitted on its own into the row */
function fitted(shape: Shape, b: number, rowH: number): { w: number; h: number } {
  const w = b * Math.sqrt(shape.m * shape.r);
  const h = b * Math.sqrt(shape.m / shape.r);
  const s = Math.min(1, rowH / h, FOOTER_MAX_LOGO_WIDTH / w);
  // Defensive: whatever goes wrong, never hand NaN to the canvas
  return Number.isFinite(s) && Number.isFinite(w) && Number.isFinite(h) ? { w: w * s, h: h * s } : { w: 0, h: 0 };
}

function rowsFit(rows: Shape[][], b: number, rowH: number): boolean {
  return rows.every((row) => {
    let total = row.length * FOOTER_MIN_GAP;
    for (const shape of row) total += fitted(shape, b, rowH).w;
    return total <= FOOTER_WIDTH;
  });
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function candidate(shapes: Shape[], rows: 1 | 2, top: number, inner: number): Candidate {
  const rowH = (inner - (rows - 1) * FOOTER_ROW_GAP) / rows;
  const split = rows === 2 ? Math.ceil(shapes.length / 2) : shapes.length;
  const rowShapes = rows === 2 ? [shapes.slice(0, split), shapes.slice(split)] : [shapes];

  // The shared size at which the first logo touches the row height; a logo
  // taller than square counts as square here, so it cannot shrink everyone
  let bH = Infinity;
  for (const s of shapes) bH = Math.min(bH, rowH / Math.sqrt(s.m / Math.max(s.r, 1)));

  // The largest shared size at which every row still fits its width
  let b = bH;
  if (!rowsFit(rowShapes, b, rowH)) {
    let lo = 0;
    let hi = bH;
    for (let i = 0; i < BISECT_STEPS; i++) {
      const mid = (lo + hi) / 2;
      if (rowsFit(rowShapes, mid, rowH)) lo = mid;
      else hi = mid;
    }
    b = lo;
  }

  const boxes: FooterBox[] = [];
  let area = 0;
  rowShapes.forEach((row, rowIndex) => {
    const sizes = row.map((shape) => fitted(shape, b, rowH));
    const used = sizes.reduce((sum, s) => sum + s.w, 0);
    const gap = (FOOTER_WIDTH - used) / row.length;
    const rowTop = top + rowIndex * (rowH + FOOTER_ROW_GAP);
    let x = gap / 2;
    for (const size of sizes) {
      boxes.push({
        x: round2(x),
        y: round2(rowTop + (rowH - size.h) / 2),
        w: round2(size.w),
        h: round2(size.h),
        row: rowIndex === 0 ? 0 : 1,
      });
      area += size.w * size.h;
      x += size.w + gap;
    }
  });
  return { rows, area, boxes };
}

/**
 * Lay out `logos` in the footer, in order. Two rows (the first ceil(n/2) on
 * top) only from `FOOTER_TWO_ROW_MIN` logos on, and only when they draw
 * clearly more logo area than one row.
 */
export function layoutFooter(
  logos: readonly FooterLogoSize[],
  options: { accent?: boolean } = {},
): FooterLayout {
  if (logos.length === 0) return { rows: 1, boxes: [] };
  const top = FOOTER_PAD_Y + (options.accent ? FOOTER_ACCENT_HEIGHT : 0);
  const inner = FOOTER_HEIGHT - FOOTER_PAD_Y - top;
  const shapes = logos.map(shapeOf);

  const one = candidate(shapes, 1, top, inner);
  if (shapes.length >= FOOTER_TWO_ROW_MIN) {
    const two = candidate(shapes, 2, top, inner);
    if (two.area > one.area * FOOTER_ONE_ROW_BIAS) return { rows: 2, boxes: two.boxes };
  }
  return { rows: 1, boxes: one.boxes };
}
