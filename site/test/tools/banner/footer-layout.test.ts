/**
 * Unit tests for the sponsor footer's layout
 * (`site/src/tools/banner/footer-layout.ts`): exact boxes for the common
 * cases, when two rows win over one, and invariants over seeded random sets
 * of logos.
 */

import { describe, expect, it } from 'vitest';

import {
  FOOTER_ACCENT_HEIGHT,
  FOOTER_HEIGHT,
  FOOTER_MAX_LOGO_WIDTH,
  FOOTER_MIN_GAP,
  FOOTER_PAD_Y,
  FOOTER_WIDTH,
  layoutFooter,
  type FooterBox,
  type FooterLogoSize,
} from '../../../src/tools/banner/footer-layout.js';

function many(n: number, w: number, h: number): FooterLogoSize[] {
  return Array.from({ length: n }, () => ({ w, h }));
}

/** The boxes' sizes only */
function sizes(boxes: FooterBox[]): [number, number][] {
  return boxes.map((b) => [b.w, b.h]);
}

/** Gaps between the boxes of one row, edges included as doubled halves */
function gaps(boxes: FooterBox[]): number[] {
  const out = [boxes[0].x * 2];
  for (let i = 1; i < boxes.length; i++) out.push(boxes[i].x - (boxes[i - 1].x + boxes[i - 1].w));
  const last = boxes[boxes.length - 1];
  out.push((FOOTER_WIDTH - (last.x + last.w)) * 2);
  return out;
}

describe('layoutFooter: exact boxes', () => {
  it('lays out nothing', () => {
    expect(layoutFooter([])).toEqual({ rows: 1, boxes: [] });
  });

  it('centres one square at the full row height', () => {
    expect(layoutFooter([{ w: 200, h: 200 }])).toEqual({ rows: 1, boxes: [{ x: 550, y: 10, w: 100, h: 100, row: 0 }] });
  });

  it('clamps one wide logo to the maximum width', () => {
    expect(layoutFooter([{ w: 400, h: 100 }]).boxes).toEqual([{ x: 440, y: 20, w: 320, h: 80, row: 0 }]);
  });

  it('spreads three squares with equal gaps', () => {
    const { rows, boxes } = layoutFooter(many(3, 50, 50));
    expect(rows).toBe(1);
    expect(boxes.map((b) => b.x)).toEqual([150, 550, 950]);
    expect(sizes(boxes)).toEqual([[100, 100], [100, 100], [100, 100]]);
  });

  it('gives different shapes the same area', () => {
    const { rows, boxes } = layoutFooter([{ w: 10, h: 10 }, { w: 400, h: 100 }, { w: 200, h: 100 }]);
    expect(rows).toBe(1);
    expect(sizes(boxes)).toEqual([[100, 100], [200, 50], [141.42, 70.71]]);
    for (const b of boxes) expect(b.w * b.h).toBeCloseTo(10_000, -1);
  });

  it('draws a main sponsor larger', () => {
    const { boxes } = layoutFooter([{ w: 1, h: 1, main: true }, { w: 1, h: 1 }, { w: 1, h: 1 }]);
    expect(boxes[0]).toMatchObject({ y: 10, w: 100, h: 100 });
    for (const b of boxes.slice(1)) expect(b).toMatchObject({ y: 22.2, w: 75.59, h: 75.59 });
    const g = gaps(boxes);
    for (const v of g) expect(v).toBeCloseTo(g[1], 1);
  });

  it('treats all-main like none-main', () => {
    const plain = [{ w: 1, h: 1 }, { w: 3, h: 1 }, { w: 1, h: 2 }];
    expect(layoutFooter(plain.map((l) => ({ ...l, main: true })))).toEqual(layoutFooter(plain));
  });

  it('keeps six 4:1 logos in one row', () => {
    const { rows, boxes } = layoutFooter(many(6, 400, 100));
    expect(rows).toBe(1);
    expect(sizes(boxes)).toEqual(many(6, 176, 44).map((s) => [s.w, s.h]));
  });

  it('puts eight 4:1 logos on two rows', () => {
    const { rows, boxes } = layoutFooter(many(8, 400, 100));
    expect(rows).toBe(2);
    expect(boxes.map((b) => b.row)).toEqual([0, 0, 0, 0, 1, 1, 1, 1]);
    expect(sizes(boxes)).toEqual(many(8, 180, 45).map((s) => [s.w, s.h]));
    expect(boxes.map((b) => b.y)).toEqual([10, 10, 10, 10, 65, 65, 65, 65]);
  });

  it('keeps twelve squares in one row', () => {
    const { rows, boxes } = layoutFooter(many(12, 10, 10));
    expect(rows).toBe(1);
    expect(sizes(boxes)).toEqual(many(12, 76, 76).map((s) => [s.w, s.h]));
    expect(boxes[0].x).toBe(12);
  });

  it('puts twelve 2:1 logos on two rows of six', () => {
    const { rows, boxes } = layoutFooter(many(12, 200, 100));
    expect(rows).toBe(2);
    expect(boxes.filter((b) => b.row === 0)).toHaveLength(6);
    expect(sizes(boxes)).toEqual(many(12, 90, 45).map((s) => [s.w, s.h]));
  });

  it('splits five 8:1 logos 3 + 2', () => {
    const { rows, boxes } = layoutFooter(many(5, 800, 100));
    expect(rows).toBe(2);
    expect(boxes.map((b) => b.row)).toEqual([0, 0, 0, 1, 1]);
    expect(sizes(boxes)).toEqual(many(5, 320, 40).map((s) => [s.w, s.h]));
  });

  it('never uses two rows for three logos', () => {
    const { rows, boxes } = layoutFooter(many(3, 800, 100));
    expect(rows).toBe(1);
    expect(sizes(boxes)).toEqual(many(3, 320, 40).map((s) => [s.w, s.h]));
  });

  it('moves the logos below the accent line', () => {
    expect(layoutFooter([{ w: 5, h: 5 }], { accent: true }).boxes).toEqual([{ x: 552, y: 14, w: 96, h: 96, row: 0 }]);
    const { rows, boxes } = layoutFooter(many(8, 400, 100), { accent: true });
    expect(rows).toBe(2);
    expect(sizes(boxes)).toEqual(many(8, 172, 43).map((s) => [s.w, s.h]));
    expect([...new Set(boxes.map((b) => b.y))]).toEqual([14, 67]);
  });

  it('does not let a tall logo shrink the others', () => {
    const { boxes } = layoutFooter([{ w: 100, h: 300 }, { w: 1, h: 1 }, { w: 1, h: 1 }]);
    expect(boxes[0].h).toBe(100);
    expect(boxes[0].w).toBeCloseTo(33.33, 2);
    expect(sizes(boxes.slice(1))).toEqual([[100, 100], [100, 100]]);
  });

  it('clamps a very wide logo to the maximum width', () => {
    const { boxes } = layoutFooter([{ w: 1200, h: 100 }]);
    expect(boxes[0]).toMatchObject({ w: 320, h: 26.67 });
  });

  it('survives degenerate sizes', () => {
    const logos: FooterLogoSize[] = [
      { w: 0, h: 0 },
      { w: NaN, h: 10 },
      { w: -5, h: 10 },
      { w: 10, h: -5 },
      { w: Infinity, h: 10 },
      { w: 5000, h: 100 },
    ];
    const { boxes } = layoutFooter(logos);
    expect(boxes).toHaveLength(logos.length);
    for (const b of boxes) for (const v of [b.x, b.y, b.w, b.h]) expect(Number.isFinite(v)).toBe(true);
    // Unusable sizes are laid out as squares
    for (const b of boxes.slice(0, 5)) expect(b.w).toBe(b.h);
    expect(boxes[5].w).toBeLessThanOrEqual(FOOTER_MAX_LOGO_WIDTH);
  });

  it('lays out more than twelve when asked', () => {
    const { boxes } = layoutFooter(many(20, 10, 10));
    expect(boxes).toHaveLength(20);
  });
});

/** mulberry32: a tiny seeded PRNG, so the random sets are the same every run */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('layoutFooter: invariants', () => {
  it('holds for seeded random sets of 1..12 logos', () => {
    const random = prng(20261201);
    const EPS = 0.011; // two-decimal rounding of x, y, w and h
    for (let round = 0; round < 40; round++) {
      for (let n = 1; n <= 12; n++) {
        const accent = random() < 0.5;
        const logos: FooterLogoSize[] = Array.from({ length: n }, () => {
          const ratio = 0.3 * Math.pow(10 / 0.3, random());
          const h = 20 + Math.floor(random() * 400);
          return { w: Math.max(1, Math.round(h * ratio)), h, main: random() < 0.25 };
        });
        const { rows, boxes } = layoutFooter(logos, { accent });
        const top = FOOTER_PAD_Y + (accent ? FOOTER_ACCENT_HEIGHT : 0);
        const bottom = FOOTER_HEIGHT - FOOTER_PAD_Y;
        const label = `round ${round}, n ${n}, accent ${accent}`;

        expect(boxes, label).toHaveLength(n);
        if (n < 4) expect(rows, label).toBe(1);
        boxes.forEach((b, i) => {
          expect(b.x, label).toBeGreaterThanOrEqual(0);
          expect(b.x + b.w, label).toBeLessThanOrEqual(FOOTER_WIDTH + EPS);
          expect(b.y, label).toBeGreaterThanOrEqual(top - EPS);
          expect(b.y + b.h, label).toBeLessThanOrEqual(bottom + EPS);
          expect(b.w, label).toBeLessThanOrEqual(FOOTER_MAX_LOGO_WIDTH);
          expect(b.w, label).toBeGreaterThan(0);
          const want = logos[i].w / logos[i].h;
          expect(Math.abs(b.w / b.h / want - 1), label).toBeLessThan(0.01);
        });

        const firstRow = rows === 2 ? Math.ceil(n / 2) : n;
        expect(boxes.map((b) => b.row), label).toEqual(boxes.map((_, i) => (i < firstRow ? 0 : 1)));
        for (const row of [boxes.slice(0, firstRow), boxes.slice(firstRow)]) {
          if (row.length === 0) continue;
          for (let i = 1; i < row.length; i++) expect(row[i].x, label).toBeGreaterThan(row[i - 1].x);
          const g = gaps(row);
          for (const v of g) {
            expect(v, label).toBeGreaterThanOrEqual(FOOTER_MIN_GAP - 2 * EPS);
            expect(Math.abs(v - g[1 % g.length]), label).toBeLessThan(4 * EPS);
          }
        }
      }
    }
  });
});
