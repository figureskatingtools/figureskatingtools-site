/**
 * What the banner generator's sponsor footer remembers per competition: up to
 * 12 sponsor logos, each stored as a small PNG/JPEG data URI, in the order
 * they are drawn.
 *
 * The settings travel through the platform (`/api/competitions/{id}/settings/
 * bannerfooter`), which stores them opaquely, so everything read back is
 * validated here: a bad sponsor is dropped, never breaks the page.
 */

/** Most sponsors one footer holds */
export const FOOTER_MAX_SPONSORS = 12;
/** Stored bitmap box: twice the largest size a logo is ever drawn */
export const FOOTER_LOGO_MAX_W = 640;
export const FOOTER_LOGO_MAX_H = 220;
/** Encoder budget and validator cap: 12 of them fit the platform's 1 MiB settings cap */
export const FOOTER_LOGO_MAX_CHARS = 78_000;
/** Longest sponsor name — the input's maxlength too */
export const FOOTER_NAME_MAX = 80;
/** Only raster images: no SVG (scripts), no GIF, nothing that could break out of an attribute */
export const FOOTER_DATA_URI_RE = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;

export interface FooterSponsor {
  id: string;
  name: string;
  dataUri: string;
  /** Stored bitmap size in pixels */
  w: number;
  h: number;
  /** A main sponsor is drawn larger */
  main?: true;
}

export interface FooterSettings {
  v: 1;
  /** The header banner's gradient as a thin line along the top */
  accent: boolean;
  sponsors: FooterSponsor[];
}

const FALLBACK_NAME = 'Sponsor';
const ID_RE = /^[a-z0-9]{8,32}$/;
const ID_LENGTH = 12;
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const MAX_PIXELS_PER_SIDE = 4096;

/** A footer with nothing in it yet */
export function emptyFooterSettings(): FooterSettings {
  return { v: 1, accent: false, sponsors: [] };
}

/* ── validation ── */

/** Control characters out, whitespace runs collapsed, trimmed, cut to length */
function cleanName(value: unknown): string {
  if (typeof value !== 'string') return FALLBACK_NAME;
  let name = value
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, FOOTER_NAME_MAX);
  // Never leave half of a surrogate pair at the cut
  if (/[\ud800-\udbff]$/.test(name)) name = name.slice(0, -1);
  name = name.trimEnd();
  return name || FALLBACK_NAME;
}

function pixels(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_PIXELS_PER_SIDE
    ? value
    : null;
}

function sponsor(value: unknown): FooterSponsor | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  if (typeof r.id !== 'string' || !ID_RE.test(r.id)) return null;
  if (
    typeof r.dataUri !== 'string' ||
    r.dataUri.length > FOOTER_LOGO_MAX_CHARS ||
    !FOOTER_DATA_URI_RE.test(r.dataUri)
  ) {
    return null;
  }
  const w = pixels(r.w);
  const h = pixels(r.h);
  if (w === null || h === null) return null;
  const out: FooterSponsor = { id: r.id, name: cleanName(r.name), dataUri: r.dataUri, w, h };
  if (r.main === true) out.main = true;
  return out;
}

/** Saved footer settings as read back from the platform, or null when unusable */
export function toFooterSettings(raw: Record<string, unknown> | null): FooterSettings | null {
  if (!raw || typeof raw !== 'object' || raw.v !== 1) return null;
  const sponsors: FooterSponsor[] = [];
  const ids = new Set<string>();
  if (Array.isArray(raw.sponsors)) {
    for (const item of raw.sponsors) {
      const s = sponsor(item);
      if (!s || ids.has(s.id)) continue;
      ids.add(s.id);
      sponsors.push(s);
    }
  }
  return { v: 1, accent: raw.accent === true, sponsors: sponsors.slice(0, FOOTER_MAX_SPONSORS) };
}

/* ── editing ── */

/** A sponsor's name from a dropped file: `C:\logos\Acme Oy.png` → `Acme Oy` */
export function sponsorNameFromFile(fileName: string): string {
  const parts = String(fileName).split(/[/\\]/);
  const base = parts[parts.length - 1];
  const dot = base.lastIndexOf('.');
  return cleanName(dot > 0 ? base.slice(0, dot) : base);
}

/** A fresh sponsor id: 12 characters of [a-z0-9] */
export function newSponsorId(): string {
  let id = '';
  const bytes = new Uint8Array(32);
  while (id.length < ID_LENGTH) {
    globalThis.crypto.getRandomValues(bytes);
    for (const b of bytes) {
      // 252 = 7 × 36: drop the top bytes so every character is equally likely
      if (b < 252 && id.length < ID_LENGTH) id += ID_ALPHABET[b % ID_ALPHABET.length];
    }
  }
  return id;
}

/** A copy of `list` with the item at `from` moved to index `to` */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const copy = list.slice();
  const inRange = (i: number) => Number.isInteger(i) && i >= 0 && i < copy.length;
  if (!inRange(from) || !inRange(to) || from === to) return copy;
  const [item] = copy.splice(from, 1);
  copy.splice(to, 0, item);
  return copy;
}

/**
 * Sponsors copied from another competition, appended to the current ones:
 * a logo already present (same data URI) is skipped, every added one gets a
 * fresh id, and the list stops at 12. `main` flags come along only into an
 * empty footer, where they cannot clash with choices already made.
 */
export function mergeSponsors(
  current: readonly FooterSponsor[],
  incoming: readonly FooterSponsor[],
  newId: () => string,
): { sponsors: FooterSponsor[]; added: number; duplicates: number; leftOut: number } {
  const sponsors = current.map((s) => ({ ...s }));
  const ids = new Set(current.map((s) => s.id));
  const seen = new Set(current.map((s) => s.dataUri));
  const keepMain = current.length === 0;
  let added = 0;
  let duplicates = 0;
  let leftOut = 0;
  for (const s of incoming) {
    if (seen.has(s.dataUri)) {
      duplicates++;
      continue;
    }
    seen.add(s.dataUri);
    if (sponsors.length >= FOOTER_MAX_SPONSORS) {
      leftOut++;
      continue;
    }
    let id = newId();
    for (let tries = 1; ids.has(id); tries++) {
      if (tries >= 1000) throw new Error('newId keeps returning ids already in use');
      id = newId();
    }
    ids.add(id);
    const copy: FooterSponsor = { id, name: s.name, dataUri: s.dataUri, w: s.w, h: s.h };
    if (keepMain && s.main === true) copy.main = true;
    sponsors.push(copy);
    added++;
  }
  return { sponsors, added, duplicates, leftOut };
}
