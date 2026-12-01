/**
 * Unit tests for the sponsor footer's remembered settings
 * (`site/src/tools/banner/footer-settings.ts`): what survives being read back
 * from the platform, that a full footer fits the 1 MiB settings cap, and the
 * editing helpers (file names, ids, reordering, copying from another
 * competition).
 */

import { describe, expect, it } from 'vitest';

import {
  FOOTER_DATA_URI_RE,
  FOOTER_LOGO_MAX_CHARS,
  FOOTER_MAX_SPONSORS,
  FOOTER_NAME_MAX,
  emptyFooterSettings,
  mergeSponsors,
  moveItem,
  newSponsorId,
  sponsorNameFromFile,
  toFooterSettings,
  type FooterSponsor,
} from '../../../src/tools/banner/footer-settings.js';

/** A valid stored sponsor; `n` varies the id and the image */
function raw(n: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `sponsor${String(n).padStart(3, '0')}`,
    name: `Sponsor ${n}`,
    dataUri: `data:image/png;base64,AAAA${String(n).padStart(4, '0')}`,
    w: 200,
    h: 100,
    ...extra,
  };
}

function sponsor(n: number, extra: Partial<FooterSponsor> = {}): FooterSponsor {
  return raw(n, extra as Record<string, unknown>) as unknown as FooterSponsor;
}

describe('toFooterSettings', () => {
  it('needs an object with v: 1', () => {
    expect(toFooterSettings(null)).toBeNull();
    expect(toFooterSettings({ v: 2, sponsors: [] })).toBeNull();
    expect(toFooterSettings({ v: '1' })).toBeNull();
  });

  it('reads a bare v: 1 as an empty footer', () => {
    expect(toFooterSettings({ v: 1 })).toEqual(emptyFooterSettings());
    expect(emptyFooterSettings()).toEqual({ v: 1, accent: false, sponsors: [] });
    expect(toFooterSettings({ v: 1, sponsors: 'x' })?.sponsors).toEqual([]);
  });

  it('takes accent only when it is true', () => {
    expect(toFooterSettings({ v: 1, accent: true })?.accent).toBe(true);
    expect(toFooterSettings({ v: 1, accent: 'true' })?.accent).toBe(false);
    expect(toFooterSettings({ v: 1, accent: 1 })?.accent).toBe(false);
  });

  it('keeps a valid sponsor with only the known keys', () => {
    const out = toFooterSettings({ v: 1, extra: 1, sponsors: [raw(1, { foo: 'bar', main: true })] });
    expect(out).toEqual({
      v: 1,
      accent: false,
      sponsors: [{ id: 'sponsor001', name: 'Sponsor 1', dataUri: raw(1).dataUri, w: 200, h: 100, main: true }],
    });
    expect(Object.keys(out!)).toEqual(['v', 'accent', 'sponsors']);
  });

  it('rejects anything but a base64 PNG or JPEG data URI', () => {
    const bad = [
      'data:image/svg+xml;base64,PHN2Zz4=',
      'data:image/gif;base64,R0lGODlh',
      'data:image/png;base64,AAAA"onload="x',
      'data:image/png;base64,AAAA<script>',
      'data:image/png,AAAA',
      'https://example.com/logo.png',
      `data:image/png;base64,${'A'.repeat(FOOTER_LOGO_MAX_CHARS)}`,
      42,
    ];
    for (const dataUri of bad) {
      expect(toFooterSettings({ v: 1, sponsors: [raw(1, { dataUri })] })?.sponsors).toEqual([]);
    }
    const jpeg = 'data:image/jpeg;base64,/9j/4AAQ==';
    expect(toFooterSettings({ v: 1, sponsors: [raw(1, { dataUri: jpeg })] })?.sponsors).toHaveLength(1);
    // Exactly at the cap is still fine
    const atCap = `data:image/png;base64,${'A'.repeat(FOOTER_LOGO_MAX_CHARS - 'data:image/png;base64,'.length)}`;
    expect(atCap).toHaveLength(FOOTER_LOGO_MAX_CHARS);
    expect(toFooterSettings({ v: 1, sponsors: [raw(1, { dataUri: atCap })] })?.sponsors).toHaveLength(1);
  });

  it('drops a bad sponsor and keeps the rest', () => {
    const sponsors = [raw(1), null, 'x', [], raw(2, { id: 'UPPER123' }), raw(3, { id: 'short' }), raw(4)];
    expect(toFooterSettings({ v: 1, sponsors })?.sponsors.map((s) => s.id)).toEqual(['sponsor001', 'sponsor004']);
  });

  it('drops a sponsor with a bad size', () => {
    for (const bad of [0, -1, 1.5, 4097, NaN, Infinity, '100', null, undefined]) {
      expect(toFooterSettings({ v: 1, sponsors: [raw(1, { w: bad })] })?.sponsors).toEqual([]);
      expect(toFooterSettings({ v: 1, sponsors: [raw(1, { h: bad })] })?.sponsors).toEqual([]);
    }
    expect(toFooterSettings({ v: 1, sponsors: [raw(1, { w: 1, h: 4096 })] })?.sponsors).toHaveLength(1);
  });

  it('drops a later duplicate id', () => {
    const sponsors = [raw(1), raw(2, { id: 'sponsor001' }), raw(3)];
    const out = toFooterSettings({ v: 1, sponsors })!.sponsors;
    expect(out.map((s) => s.name)).toEqual(['Sponsor 1', 'Sponsor 3']);
  });

  it('keeps at most 12 sponsors', () => {
    const sponsors = Array.from({ length: 13 }, (_, i) => raw(i));
    const out = toFooterSettings({ v: 1, sponsors })!.sponsors;
    expect(out).toHaveLength(FOOTER_MAX_SPONSORS);
    expect(out[11].id).toBe('sponsor011');
  });

  it('cleans the name and falls back to Sponsor', () => {
    const name = (value: unknown) => toFooterSettings({ v: 1, sponsors: [raw(1, { name: value })] })!.sponsors[0].name;
    expect(name('  Acme\u0000\u0007 \t\n Oy\u007f  ')).toBe('Acme Oy');
    expect(name('x'.repeat(200))).toBe('x'.repeat(FOOTER_NAME_MAX));
    expect(name('')).toBe('Sponsor');
    expect(name(' \n\t ')).toBe('Sponsor');
    expect(name(42)).toBe('Sponsor');
    expect(name(undefined)).toBe('Sponsor');
    // A cut never leaves half of a surrogate pair
    const cut = name(`${'x'.repeat(FOOTER_NAME_MAX - 1)}😀`);
    expect(cut).toBe('x'.repeat(FOOTER_NAME_MAX - 1));
  });

  it('carries main only when it is true', () => {
    for (const main of [false, 'true', 1, null, undefined]) {
      const out = toFooterSettings({ v: 1, sponsors: [raw(1, { main })] })!.sponsors[0];
      expect('main' in out).toBe(false);
    }
    expect(toFooterSettings({ v: 1, sponsors: [raw(1, { main: true })] })!.sponsors[0].main).toBe(true);
  });

  it('fits a full footer of the largest logos into the 1 MiB settings cap', () => {
    const prefix = 'data:image/jpeg;base64,';
    const dataUri = prefix + 'A'.repeat(FOOTER_LOGO_MAX_CHARS - prefix.length);
    expect(FOOTER_DATA_URI_RE.test(dataUri)).toBe(true);
    const name = '漢'.repeat(FOOTER_NAME_MAX);
    const sponsors = Array.from({ length: FOOTER_MAX_SPONSORS }, (_, i) =>
      raw(i, { dataUri, name, w: 4096, h: 4096, main: true }),
    );
    const settings = toFooterSettings({ v: 1, accent: true, sponsors })!;
    expect(settings.sponsors).toHaveLength(FOOTER_MAX_SPONSORS);
    expect(settings.sponsors[0].name).toBe(name);
    const bytes = new TextEncoder().encode(JSON.stringify({ settings })).length;
    expect(bytes).toBeLessThan(1_048_576);
  });
});

describe('sponsorNameFromFile', () => {
  it('takes the last path segment without its last extension', () => {
    expect(sponsorNameFromFile('C:\\logos\\Acme Oy.final.PNG')).toBe('Acme Oy.final');
    expect(sponsorNameFromFile('/home/x/Big  Bank.jpg')).toBe('Big Bank');
    expect(sponsorNameFromFile('logo')).toBe('logo');
    expect(sponsorNameFromFile('.png')).toBe('.png');
  });

  it('falls back to Sponsor', () => {
    expect(sponsorNameFromFile('')).toBe('Sponsor');
    expect(sponsorNameFromFile('dir/')).toBe('Sponsor');
    expect(sponsorNameFromFile(' .png')).toBe('Sponsor');
  });
});

describe('newSponsorId', () => {
  it('makes a fresh valid id every time', () => {
    const a = newSponsorId();
    const b = newSponsorId();
    expect(a).toMatch(/^[a-z0-9]{12}$/);
    expect(b).toMatch(/^[a-z0-9]{12}$/);
    expect(a).not.toBe(b);
    // It passes the validator
    expect(toFooterSettings({ v: 1, sponsors: [raw(1, { id: a })] })!.sponsors[0].id).toBe(a);
  });
});

describe('moveItem', () => {
  it('moves one item and returns a new array', () => {
    const list = ['a', 'b', 'c', 'd'];
    expect(moveItem(list, 0, 2)).toEqual(['b', 'c', 'a', 'd']);
    expect(moveItem(list, 3, 0)).toEqual(['d', 'a', 'b', 'c']);
    expect(moveItem(list, 1, 3)).toEqual(['a', 'c', 'd', 'b']);
    expect(list).toEqual(['a', 'b', 'c', 'd']);
  });

  it('returns an unchanged copy for equal or out-of-range indexes', () => {
    const list = ['a', 'b', 'c'];
    for (const [from, to] of [[1, 1], [-1, 0], [0, 3], [3, 0], [0.5, 1]]) {
      const out = moveItem(list, from, to);
      expect(out).toEqual(list);
      expect(out).not.toBe(list);
    }
  });
});

describe('mergeSponsors', () => {
  /** Ids from a fixed list, as a deterministic newId */
  function ids(...values: string[]): () => string {
    let i = 0;
    return () => values[i++] ?? `fresh${String(i).padStart(4, '0')}`;
  }

  it('appends the new ones with fresh ids and counts duplicates', () => {
    const current = [sponsor(1), sponsor(2)];
    const incoming = [sponsor(2, { id: 'other0002' }), sponsor(3), sponsor(4), sponsor(3, { id: 'again0003' })];
    const snapshot = JSON.parse(JSON.stringify({ current, incoming }));
    const out = mergeSponsors(current, incoming, ids('newid0001', 'newid0002'));
    expect(out.sponsors.map((s) => s.id)).toEqual(['sponsor001', 'sponsor002', 'newid0001', 'newid0002']);
    expect(out.sponsors.map((s) => s.dataUri)).toEqual([1, 2, 3, 4].map((n) => raw(n).dataUri));
    expect([out.added, out.duplicates, out.leftOut]).toEqual([2, 2, 0]);
    // Inputs untouched
    expect({ current, incoming }).toEqual(snapshot);
    expect(out.sponsors[0]).not.toBe(current[0]);
  });

  it('draws another id while newId returns one already in use', () => {
    const current = [sponsor(1)];
    const out = mergeSponsors(current, [sponsor(2), sponsor(3)], ids('sponsor001', 'newid0001', 'newid0001', 'newid0002'));
    expect(out.sponsors.map((s) => s.id)).toEqual(['sponsor001', 'newid0001', 'newid0002']);
  });

  it('stops at 12 and counts what was left out', () => {
    const current = Array.from({ length: 10 }, (_, i) => sponsor(i));
    const incoming = [sponsor(0), sponsor(20), sponsor(21), sponsor(22), sponsor(23)];
    const out = mergeSponsors(current, incoming, newSponsorId);
    expect(out.sponsors).toHaveLength(FOOTER_MAX_SPONSORS);
    expect([out.added, out.duplicates, out.leftOut]).toEqual([2, 1, 2]);
    expect(out.sponsors.slice(10).map((s) => s.name)).toEqual(['Sponsor 20', 'Sponsor 21']);
    expect(new Set(out.sponsors.map((s) => s.id)).size).toBe(FOOTER_MAX_SPONSORS);
  });

  it('keeps main flags only into an empty footer', () => {
    const incoming = [sponsor(1, { main: true }), sponsor(2)];
    const intoEmpty = mergeSponsors([], incoming, newSponsorId);
    expect(intoEmpty.sponsors[0].main).toBe(true);
    expect('main' in intoEmpty.sponsors[1]).toBe(false);
    const intoFull = mergeSponsors([sponsor(9)], incoming, newSponsorId);
    expect(intoFull.sponsors.some((s) => 'main' in s)).toBe(false);
  });

  it('copies only the known keys', () => {
    const odd = { ...sponsor(1), extra: 'x' } as FooterSponsor;
    const out = mergeSponsors([], [odd], ids('newid0001'));
    expect(out.sponsors[0]).toEqual({ id: 'newid0001', name: 'Sponsor 1', dataUri: raw(1).dataUri, w: 200, h: 100 });
  });

  it('is a no-op for nothing incoming', () => {
    expect(mergeSponsors([sponsor(1)], [], newSponsorId)).toEqual({
      sponsors: [sponsor(1)],
      added: 0,
      duplicates: 0,
      leftOut: 0,
    });
  });
});
