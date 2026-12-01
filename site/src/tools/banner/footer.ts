/**
 * Competition Banner Generator, "Sponsor footer" tab: up to 12 sponsor logos
 * on a 1200 × 120 white strip that FS Manager prints under every page.
 *
 * Logos are prepared in the browser (`logo-prep.ts`), laid out by
 * `footer-layout.ts` and drawn straight onto a canvas (no text, always
 * opaque). With a competition selected the footer is saved to it under the
 * settings tool `bannerfooter` (`memory.ts`) — loaded the first time the tab
 * is shown, then following every competition change.
 */

import {
  competitionLabel,
  getActiveCompetition,
  subscribeActiveCompetition,
  type PlatformCompetition,
} from '@figureskatingtools/shared-ui';
import { canvasToBlob, canvasToBmp, save, slugify } from './export.js';
import { openCopySponsorsDialog, type CopySponsorsDialog } from './footer-copy.js';
import {
  FOOTER_ACCENT_HEIGHT,
  FOOTER_ACCENT_STOPS,
  FOOTER_HEIGHT,
  FOOTER_WIDTH,
  layoutFooter,
  type FooterLayout,
} from './footer-layout.js';
import {
  FOOTER_MAX_SPONSORS,
  emptyFooterSettings,
  mergeSponsors,
  moveItem,
  newSponsorId,
  sponsorNameFromFile,
  toFooterSettings,
  type FooterSettings,
  type FooterSponsor,
} from './footer-settings.js';
import type { LogoContrast } from './logo-image.js';
import {
  LogoPrepError,
  decodeLogo,
  drawScaled,
  measureContrast,
  prepareLogo,
  type LogoPrepErrorKind,
  type PreparedLogo,
} from './logo-prep.js';
import { createCompetitionMemory, type CompetitionMemory, type MemoryTexts } from './memory.js';

/* ── Texts ── */

const MEMORY_TEXTS: MemoryTexts = {
  noCompetition: 'Select a competition in the top bar and the sponsors are remembered for it.',
  loading: (name) => `Loading the sponsors saved for ${name}…`,
  showing: (name) => `Showing the sponsors saved for ${name}.`,
  nothingSaved: (name) => `No sponsors are saved for ${name} yet.`,
  autoSaved: ' Changes are saved automatically.',
  autoSavedFirst: ' Changes are saved to it automatically.',
  viewOnly: " You have view-only access, so your changes aren't saved.",
  loadFailed: (name) =>
    `The sponsors saved for ${name} couldn't be loaded, so changes aren't saved. Reload the page to try again.`,
  saving: 'Saving…',
  saved: (name) => `Saved to ${name}.`,
  gone: (name) => `${name} no longer exists or isn't shared with you, so changes aren't saved.`,
  tooLarge: 'The sponsor logos are too large to save — remove one and try again.',
  saveFailed: "Your changes couldn't be saved.",
};

const PREP_MESSAGES: Record<LogoPrepErrorKind, (name: string) => string> = {
  type: (n) => `“${n}” isn't an image the browser can read — export the logo as PNG, JPG or SVG.`,
  size: (n) => `“${n}” is too large — use a file under 20 MB.`,
  unreadable: (n) => `“${n}” could not be read — try a PNG, JPG or SVG.`,
  blank: (n) => `“${n}” looks empty — nothing but background was found.`,
  'svg-size': (n) => `“${n}” has no size information — export it as PNG.`,
  budget: (n) => `“${n}” is too detailed to store — try a simpler file.`,
};

const duplicateMessage = (n: string) => `“${n}” is already in the footer.`;
const limitMessage = (count: number) =>
  `The footer holds ${FOOTER_MAX_SPONSORS} sponsors — ${count} ${count === 1 ? 'file was' : 'files were'} left out.`;
const LIGHT_MESSAGES: Record<Exclude<LogoContrast, 'ok'>, (name: string) => string> = {
  light: (n) =>
    `“${n}” is white or very light, so it will hardly show on the white footer. Use a dark or coloured version.`,
  'partly-light': (n) =>
    `Parts of “${n}” are white or very light and won't show on the white footer — check the preview.`,
};
/** The same warnings on the tile, where the name is right above */
const TILE_WARNINGS: Record<Exclude<LogoContrast, 'ok'>, string> = {
  light: 'White or very light — it will hardly show on the white footer. Use a dark or coloured version.',
  'partly-light': "Parts are very light and won't show on the white footer — check the preview.",
};
const EMPTY_HINT = 'Add sponsor logos below — they appear here, evenly spaced.';
const BROKEN_LOGO = 'This logo could not be displayed.';

/** Drag type of a tile being reordered — never confused with a file drop */
const SPONSOR_DRAG_TYPE = 'application/x-fst-sponsor';
const PREVIEW_SCALE = 2;
const ACCEPT = 'image/png,image/jpeg,image/svg+xml,image/webp,image/gif';

/* ── State ── */

/** A sponsor's decoded logo (null while broken) and how it shows on white */
interface LogoView {
  image: HTMLImageElement | null;
  contrast: LogoContrast;
  broken: boolean;
}

let state: FooterSettings = emptyFooterSettings();
const views = new Map<string, LogoView>();
const tiles = new Map<string, HTMLLIElement>();
let memory: CompetitionMemory;
let uiEnabled = false;
let activated = false;
let shownId: string | null = null;
/** Batches queued or running (dropped files are prepared one batch after another) */
let pendingBatches = 0;
let batchChain: Promise<void> = Promise.resolve();
/** Logos a running batch added that no save has been asked for yet */
let batchUnsaved = false;
/** The "copy from another competition" dialog while it is open */
let copyDialog: CopySponsorsDialog | null = null;
let dragId: string | null = null;
let unloadGuarded = false;

/* ── Small DOM helpers ── */

function el<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function nextFrame(): Promise<void> {
  // A hidden tab runs no animation frames: the timeout keeps the batch going
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
    setTimeout(resolve, 50);
  });
}

/* ════════════════════════════════════════════════════════════════
   Markup
   ════════════════════════════════════════════════════════════════ */

const ICON_LEFT = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"><path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_RIGHT = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"><path d="m6 3 5 5-5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_REMOVE = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"><path d="m4 4 8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';

/** The "Sponsor footer" tab panel's content */
export function renderFooterPanel(): string {
  return `
      <div class="banner-memory reveal reveal-2">
        <p class="banner-memory-status" id="footerMemoryStatus" aria-live="polite"></p>
        <button type="button" class="btn btn-secondary btn-sm hidden" id="btnFooterRetry">Try again</button>
      </div>

      <div class="banner-sticky reveal reveal-2">
        <section class="card banner-preview-card">
          <span class="micro-label">Preview</span>
          <div class="banner-previews">
            <figure class="banner-preview banner-preview--wide">
              <div class="footer-preview-frame">
                <canvas id="footerPreview" width="${FOOTER_WIDTH * PREVIEW_SCALE}" height="${FOOTER_HEIGHT * PREVIEW_SCALE}" role="img" aria-label="Sponsor footer preview — no logos yet" aria-describedby="footerPreviewDesc"></canvas>
                <p class="banner-sr-only" id="footerPreviewDesc"></p>
                <p class="footer-preview-hint" id="footerPreviewHint">${EMPTY_HINT}</p>
              </div>
              <figcaption id="footerCaption">Footer · 1200 × 120 · 1 row</figcaption>
            </figure>
          </div>
        </section>
      </div>

      <div class="banner-forms">
        <section class="card banner-card banner-card--wide reveal reveal-3" id="sponsorCard">
          <div class="sponsor-head">
            <div>
              <span class="micro-label">Sponsors</span>
              <h2>Sponsor logos</h2>
            </div>
            <span class="sponsor-count" id="sponsorCount" aria-label="0 of ${FOOTER_MAX_SPONSORS} sponsors">0 / ${FOOTER_MAX_SPONSORS}</span>
          </div>

          <div class="dropzone" id="sponsorDrop" role="button" tabindex="0" aria-disabled="true">
            <span class="dropzone-text">Drop sponsor logos here (or click) — PNG, JPG or SVG, up to ${FOOTER_MAX_SPONSORS}</span>
          </div>
          <input type="file" id="sponsorFiles" class="hidden" multiple accept="${ACCEPT}" tabindex="-1" aria-hidden="true">

          <p class="sponsor-progress hidden" id="sponsorProgress"></p>
          <ul class="sponsor-messages" id="sponsorMessages" role="status"></ul>

          <ol class="sponsor-list hidden" id="sponsorList" aria-label="Sponsor logos, in footer order"></ol>

          <div class="sponsor-foot">
            <button type="button" class="btn btn-secondary btn-sm" id="btnCopySponsors" disabled>
              Copy from another competition…
            </button>
          </div>
          <p class="banner-sr-only" id="sponsorLive" aria-live="polite"></p>
        </section>

        <section class="card banner-card reveal reveal-3">
          <span class="micro-label">Options</span>
          <h2>Look</h2>
          <label class="check-row">
            <input type="checkbox" id="footerAccent" disabled>
            <span>Accent line on top</span>
          </label>
          <p class="field-note footer-option-note">A thin line in the banner's colours along the top edge.</p>
          <p class="field-note">
            The logos are spaced evenly and sized to the same visual weight
            automatically. Tick “Main sponsor” on a logo to draw it larger.
          </p>
        </section>

        <section class="card banner-card reveal reveal-4">
          <span class="micro-label">Download</span>
          <h2>Get your footer</h2>

          <div class="download-primary">
            <button type="button" class="btn btn-primary" id="btnFooterBmp" disabled>
              Download BMP (1200 × 120)
            </button>
          </div>

          <div class="download-row">
            <span class="field-label">Other formats</span>
            <div class="download-buttons">
              <button type="button" class="btn btn-secondary btn-sm" id="btnFooterPng" disabled>PNG</button>
              <button type="button" class="btn btn-secondary btn-sm" id="btnFooterJpeg" disabled>JPEG</button>
            </div>
          </div>
          <p class="field-note">The background is always white — BMP has no transparency.</p>
        </section>
      </div>
  `;
}

/* ════════════════════════════════════════════════════════════════
   Drawing
   ════════════════════════════════════════════════════════════════ */

/** The sponsors that can be drawn, with their decoded logos */
function drawable(): { sponsor: FooterSponsor; image: HTMLImageElement }[] {
  const out: { sponsor: FooterSponsor; image: HTMLImageElement }[] = [];
  for (const sponsor of state.sponsors) {
    const view = views.get(sponsor.id);
    if (view?.image && !view.broken) out.push({ sponsor, image: view.image });
  }
  return out;
}

/** Paint the footer onto `canvas` at `scale` device pixels per footer pixel */
function paintFooter(canvas: HTMLCanvasElement, scale: number): FooterLayout {
  const W = FOOTER_WIDTH * scale;
  const H = FOOTER_HEIGHT * scale;
  if (canvas.width !== W) canvas.width = W;
  if (canvas.height !== H) canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);
  if (state.accent) {
    const gradient = ctx.createLinearGradient(0, 0, W, 0);
    for (const [offset, color] of FOOTER_ACCENT_STOPS) gradient.addColorStop(offset, color);
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, W, FOOTER_ACCENT_HEIGHT * scale);
  }
  const items = drawable();
  const layout = layoutFooter(
    items.map(({ sponsor, image }) => ({
      w: image.naturalWidth,
      h: image.naturalHeight,
      main: sponsor.main === true,
    })),
    { accent: state.accent },
  );
  layout.boxes.forEach((box, i) => {
    const image = items[i].image;
    // Whole device pixels: no half-covered, blurred logo edges
    const x0 = Math.round(box.x * scale);
    const y0 = Math.round(box.y * scale);
    const x1 = Math.round((box.x + box.w) * scale);
    const y1 = Math.round((box.y + box.h) * scale);
    drawScaled(
      ctx, image, 0, 0, image.naturalWidth, image.naturalHeight,
      x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0),
    );
  });
  return layout;
}

/** A fresh footer canvas, 1200·scale × 120·scale */
export function drawFooter(scale: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  paintFooter(canvas, scale);
  return canvas;
}

function renderPreview(): void {
  const canvas = el<HTMLCanvasElement>('footerPreview');
  const layout = paintFooter(canvas, PREVIEW_SCALE);
  const n = layout.boxes.length;
  const rows = `${layout.rows} ${layout.rows === 1 ? 'row' : 'rows'}`;
  el<HTMLElement>('footerCaption').textContent = `Footer · 1200 × 120 · ${rows}`;
  canvas.setAttribute(
    'aria-label',
    n === 0
      ? 'Sponsor footer preview — no logos yet'
      : `Sponsor footer preview: ${n} ${n === 1 ? 'logo' : 'logos'} in ${rows}`,
  );
  el<HTMLElement>('footerPreviewDesc').textContent = previewDescription(layout);
  el<HTMLElement>('footerPreviewHint').classList.toggle('hidden', state.sponsors.length > 0);
}

/**
 * The picture in words, for a screen reader: whose logos are drawn, in which
 * order and row, which are larger, and which could not be drawn at all.
 */
function previewDescription(layout: FooterLayout): string {
  const drawn = drawable();
  const label = (i: number) => drawn[i].sponsor.name + (drawn[i].sponsor.main === true ? ' (main sponsor)' : '');
  const rowNames = (row: 0 | 1) => layout.boxes.map((box, i) => (box.row === row ? label(i) : '')).filter(Boolean);
  const parts: string[] = [];
  if (drawn.length > 0) {
    parts.push(layout.rows === 1
      ? `Left to right: ${rowNames(0).join(', ')}.`
      : `Top row, left to right: ${rowNames(0).join(', ')}. Bottom row: ${rowNames(1).join(', ')}.`);
    if (state.accent) parts.push('An accent line runs along the top edge.');
  }
  const missing = state.sponsors.length - drawn.length;
  if (missing > 0) parts.push(`${missing} ${missing === 1 ? 'logo is' : 'logos are'} left out because ${missing === 1 ? 'it' : 'they'} could not be displayed.`);
  return parts.join(' ');
}

/* ════════════════════════════════════════════════════════════════
   Tiles
   ════════════════════════════════════════════════════════════════ */

function iconButton(act: string, icon: string, extra = ''): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `sponsor-btn${extra ? ` ${extra}` : ''}`;
  button.dataset.act = act;
  button.innerHTML = icon; // a constant SVG, never user data
  return button;
}

function buildTile(sponsor: FooterSponsor): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'sponsor-tile';
  li.dataset.id = sponsor.id;
  li.draggable = true;

  const thumb = document.createElement('div');
  thumb.className = 'sponsor-thumb';
  // The thumbnail gets its source in updateTile, once the logo is known to be
  // drawable: one refused by decodeLogo is never handed to the browser
  const img = document.createElement('img');
  img.alt = '';
  img.draggable = false;
  const broken = document.createElement('span');
  broken.className = 'sponsor-broken hidden';
  broken.textContent = BROKEN_LOGO;
  thumb.append(img, broken);

  const name = document.createElement('p');
  name.className = 'sponsor-name';
  name.textContent = sponsor.name;
  name.title = sponsor.name;

  const label = document.createElement('label');
  label.className = 'check-row sponsor-main';
  const check = document.createElement('input');
  check.type = 'checkbox';
  check.dataset.act = 'main';
  const text = document.createElement('span');
  text.textContent = 'Main sponsor';
  label.append(check, text);

  const warning = document.createElement('p');
  warning.className = 'sponsor-warning hidden';

  const actions = document.createElement('div');
  actions.className = 'sponsor-actions';
  const left = iconButton('left', ICON_LEFT);
  left.setAttribute('aria-label', `Move ${sponsor.name} earlier`);
  left.title = 'Move earlier';
  const right = iconButton('right', ICON_RIGHT);
  right.setAttribute('aria-label', `Move ${sponsor.name} later`);
  right.title = 'Move later';
  const remove = iconButton('remove', ICON_REMOVE, 'sponsor-btn--remove');
  remove.setAttribute('aria-label', `Remove ${sponsor.name}`);
  remove.title = 'Remove';
  actions.append(left, right, remove);

  li.append(thumb, name, label, warning, actions);
  return li;
}

function updateTile(li: HTMLLIElement, sponsor: FooterSponsor, index: number, count: number): void {
  const view = views.get(sponsor.id);
  const broken = !!view?.broken;
  li.classList.toggle('sponsor-tile--main', sponsor.main === true);
  li.classList.toggle('sponsor-tile--broken', broken);
  li.draggable = uiEnabled;
  const img = li.querySelector('img')!;
  if (view && !broken && img.getAttribute('src') !== sponsor.dataUri) img.src = sponsor.dataUri;
  img.classList.toggle('hidden', broken);
  li.querySelector('.sponsor-broken')!.classList.toggle('hidden', !broken);

  const check = li.querySelector<HTMLInputElement>('input[data-act="main"]')!;
  check.checked = sponsor.main === true;
  check.disabled = !uiEnabled;

  const warning = li.querySelector<HTMLElement>('.sponsor-warning')!;
  const contrast = !broken && view ? view.contrast : 'ok';
  warning.textContent = contrast === 'ok' ? '' : TILE_WARNINGS[contrast];
  warning.classList.toggle('hidden', contrast === 'ok');

  li.querySelector<HTMLButtonElement>('[data-act="left"]')!.disabled = !uiEnabled || index === 0;
  li.querySelector<HTMLButtonElement>('[data-act="right"]')!.disabled = !uiEnabled || index === count - 1;
  li.querySelector<HTMLButtonElement>('[data-act="remove"]')!.disabled = !uiEnabled;
}

function renderTiles(): void {
  const list = el<HTMLOListElement>('sponsorList');
  const ids = new Set(state.sponsors.map((s) => s.id));
  for (const id of Array.from(tiles.keys())) if (!ids.has(id)) tiles.delete(id);
  const items = state.sponsors.map((sponsor, i) => {
    let li = tiles.get(sponsor.id);
    if (!li) {
      li = buildTile(sponsor);
      tiles.set(sponsor.id, li);
    }
    updateTile(li, sponsor, i, state.sponsors.length);
    return li;
  });
  // Only what changed is touched: a tile that stays where it is is never taken
  // out of the document, so its thumbnail does not flicker and a control in it
  // keeps the keyboard focus while other logos land (a batch adds them one by one)
  const keep = new Set<Element>(items);
  for (const child of Array.from(list.children)) if (!keep.has(child)) child.remove();
  items.forEach((li, i) => {
    if (list.children[i] !== li) list.insertBefore(li, list.children[i] ?? null);
  });
  list.classList.toggle('hidden', items.length === 0);

  const count = el<HTMLElement>('sponsorCount');
  count.textContent = `${state.sponsors.length} / ${FOOTER_MAX_SPONSORS}`;
  count.setAttribute('aria-label', `${state.sponsors.length} of ${FOOTER_MAX_SPONSORS} sponsors`);
}

function render(): void {
  renderPreview();
  renderTiles();
  updateDownloads();
}

/** Every user change: redraw, then save */
function changed(): void {
  render();
  memory.commit();
}

/* ════════════════════════════════════════════════════════════════
   Messages and announcements
   ════════════════════════════════════════════════════════════════ */

function clearMessages(): void {
  el<HTMLElement>('sponsorMessages').replaceChildren();
}

function addMessage(text: string, kind: 'error' | 'warning' | 'info'): void {
  const li = document.createElement('li');
  li.className = `sponsor-message sponsor-message--${kind}`;
  li.textContent = text;
  el<HTMLElement>('sponsorMessages').appendChild(li);
}

function setProgress(text: string): void {
  const progress = el<HTMLElement>('sponsorProgress');
  progress.textContent = text;
  progress.classList.toggle('hidden', !text);
}

let announceTimer: number | null = null;

/** Say something through the hidden live region (cleared first, so a repeat is read too) */
function announce(text: string): void {
  const live = el<HTMLElement>('sponsorLive');
  live.textContent = '';
  if (announceTimer !== null) clearTimeout(announceTimer);
  announceTimer = window.setTimeout(() => {
    announceTimer = null;
    live.textContent = text;
  }, 60);
}

/* ════════════════════════════════════════════════════════════════
   Editing
   ════════════════════════════════════════════════════════════════ */

function indexOf(id: string): number {
  return state.sponsors.findIndex((s) => s.id === id);
}

function setSponsors(sponsors: FooterSponsor[]): void {
  state = { ...state, sponsors };
}

function moveBy(id: string, delta: number, act: 'left' | 'right'): void {
  const from = indexOf(id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= state.sponsors.length) return;
  const name = state.sponsors[from].name;
  setSponsors(moveItem(state.sponsors, from, to));
  changed();
  const li = tiles.get(id);
  if (li) {
    let button = li.querySelector<HTMLButtonElement>(`[data-act="${act}"]`);
    if (!button || button.disabled) {
      button = li.querySelector<HTMLButtonElement>(`[data-act="${act === 'left' ? 'right' : 'left'}"]`);
    }
    button?.focus();
  }
  announce(`${name} moved to position ${to + 1} of ${state.sponsors.length}.`);
}

function removeSponsor(id: string): void {
  const index = indexOf(id);
  if (index < 0) return;
  const name = state.sponsors[index].name;
  setSponsors(state.sponsors.filter((s) => s.id !== id));
  views.delete(id);
  changed();
  const next = state.sponsors[index] ?? state.sponsors[index - 1];
  const target = next ? tiles.get(next.id)?.querySelector<HTMLButtonElement>('[data-act="remove"]') : null;
  (target ?? el<HTMLElement>('sponsorDrop')).focus();
  announce(`${name} removed.`);
}

function setMain(id: string, on: boolean): void {
  setSponsors(state.sponsors.map((s) => {
    if (s.id !== id) return s;
    const copy: FooterSponsor = { id: s.id, name: s.name, dataUri: s.dataUri, w: s.w, h: s.h };
    if (on) copy.main = true;
    return copy;
  }));
  changed();
}

/** Drop a dragged tile before or after another */
function dropTile(draggedId: string, onto: HTMLLIElement, after: boolean): void {
  const from = indexOf(draggedId);
  const target = indexOf(onto.dataset.id ?? '');
  if (from < 0 || target < 0) return;
  let to = target + (after ? 1 : 0);
  if (from < to) to--;
  if (to === from) return;
  const name = state.sponsors[from].name;
  setSponsors(moveItem(state.sponsors, from, to));
  changed();
  announce(`${name} moved to position ${to + 1} of ${state.sponsors.length}.`);
}

/* ════════════════════════════════════════════════════════════════
   Adding logos
   ════════════════════════════════════════════════════════════════ */

function prepMessage(error: unknown, name: string): string {
  const kind: LogoPrepErrorKind = error instanceof LogoPrepError ? error.kind : 'unreadable';
  return PREP_MESSAGES[kind](name);
}

/** Dropped or picked files: prepared one by one, after any batch still running */
function addFiles(files: File[]): void {
  if (!uiEnabled || files.length === 0) return;
  const generation = memory.generation;
  pendingBatches++;
  batchStateChanged();
  batchChain = batchChain.then(async () => {
    try {
      await runBatch(files, generation);
    } catch (_e) {
      // Every file reports its own failure; nothing else may stop the queue
    } finally {
      pendingBatches--;
      batchStateChanged();
    }
  });
}

async function runBatch(files: File[], generation: number): Promise<void> {
  // Another competition was loaded since the files were dropped
  if (generation !== memory.generation) return;
  clearMessages();
  // Files are left out only once the footer is really full: one that could
  // not be read, or was already here, takes no place from the ones after it
  let leftOut = 0;
  try {
    for (let i = 0; i < files.length; i++) {
      if (state.sponsors.length >= FOOTER_MAX_SPONSORS) {
        leftOut = files.length - i;
        break;
      }
      const file = files[i];
      setProgress(`Preparing ${i + 1} of ${files.length}…`);
      await nextFrame();
      if (generation !== memory.generation) return;
      let logo: PreparedLogo;
      try {
        logo = await prepareLogo(file);
      } catch (e) {
        if (generation !== memory.generation) return;
        addMessage(prepMessage(e, file.name), 'error');
        continue;
      }
      if (generation !== memory.generation) return;
      if (state.sponsors.some((s) => s.dataUri === logo.dataUri)) {
        addMessage(duplicateMessage(file.name), 'warning');
        continue;
      }
      // A copy from another competition may have filled the footer meanwhile
      if (state.sponsors.length >= FOOTER_MAX_SPONSORS) {
        leftOut = files.length - i;
        break;
      }
      const sponsor: FooterSponsor = {
        id: newSponsorId(),
        name: sponsorNameFromFile(file.name),
        dataUri: logo.dataUri,
        w: logo.w,
        h: logo.h,
      };
      views.set(sponsor.id, { image: logo.image, contrast: logo.contrast, broken: false });
      setSponsors([...state.sponsors, sponsor]);
      batchUnsaved = true;
      if (logo.contrast !== 'ok') addMessage(LIGHT_MESSAGES[logo.contrast](file.name), 'warning');
      render();
    }
    if (leftOut > 0) addMessage(limitMessage(leftOut), 'error');
  } finally {
    if (generation === memory.generation) {
      setProgress('');
      if (batchUnsaved) {
        batchUnsaved = false;
        memory.commit();
      }
    }
  }
}

/**
 * Append another competition's sponsors (decoded first, never replacing what
 * is here). `generation` is the load the dialog
 * was opened under: a competition switched meanwhile (another tab can do it
 * under an open dialog) must not receive them.
 */
async function addCopied(source: FooterSettings, from: PlatformCompetition, generation: number): Promise<void> {
  if (generation !== memory.generation) return;
  const decoded = new Map<string, LogoView>();
  await Promise.all(source.sponsors.map(async (s) => {
    decoded.set(s.dataUri, await viewFor(s.dataUri));
  }));
  if (generation !== memory.generation || !uiEnabled) return;

  const wasEmpty = state.sponsors.length === 0;
  const merged = mergeSponsors(state.sponsors, source.sponsors, newSponsorId);
  for (const s of merged.sponsors) {
    if (!views.has(s.id)) views.set(s.id, decoded.get(s.dataUri) ?? { image: null, contrast: 'ok', broken: true });
  }
  const accent = wasEmpty ? source.accent : state.accent;
  const accentChanged = accent !== state.accent;
  state = { ...state, accent, sponsors: merged.sponsors };
  el<HTMLInputElement>('footerAccent').checked = accent;
  if (merged.added > 0 || accentChanged) changed();

  const label = `“${competitionLabel(from)}”`;
  let text = `Added ${merged.added} ${merged.added === 1 ? 'sponsor' : 'sponsors'} from ${label}.`;
  if (merged.duplicates > 0) {
    text += ` ${merged.duplicates} ${merged.duplicates === 1 ? 'was' : 'were'} already here.`;
  }
  if (merged.leftOut > 0) {
    text += ` ${merged.leftOut} ${merged.leftOut === 1 ? 'was' : 'were'} left out — the footer holds ${FOOTER_MAX_SPONSORS}.`;
  }
  clearMessages();
  addMessage(text, 'info');
}

async function viewFor(dataUri: string): Promise<LogoView> {
  try {
    const image = await decodeLogo(dataUri);
    return { image, contrast: measureContrast(image), broken: false };
  } catch (_e) {
    return { image: null, contrast: 'ok', broken: true };
  }
}

/* ════════════════════════════════════════════════════════════════
   Enabled state, downloads, leaving the page
   ════════════════════════════════════════════════════════════════ */

function setEnabled(enabled: boolean): void {
  uiEnabled = enabled;
  el<HTMLInputElement>('footerAccent').disabled = !enabled;
  el<HTMLButtonElement>('btnCopySponsors').disabled = !enabled;
  el<HTMLInputElement>('sponsorFiles').disabled = !enabled;
  el<HTMLElement>('sponsorDrop').setAttribute('aria-disabled', String(!enabled));
  renderTiles();
  updateDownloads();
  updateUnloadGuard();
}

const FOOTER_DOWNLOAD_IDS = ['btnFooterBmp', 'btnFooterPng', 'btnFooterJpeg'];

function updateDownloads(): void {
  const on = uiEnabled && pendingBatches === 0 && drawable().length > 0;
  for (const id of FOOTER_DOWNLOAD_IDS) el<HTMLButtonElement>(id).disabled = !on;
}

function batchStateChanged(): void {
  updateDownloads();
  updateUnloadGuard();
}

function onBeforeUnload(e: BeforeUnloadEvent): void {
  e.preventDefault();
  // Older browsers show the prompt only when returnValue is set
  e.returnValue = '';
}

/**
 * Ask before leaving while logos are still being prepared or a save is on its
 * way: these bodies are too large for `keepalive`, so they would be lost.
 */
function updateUnloadGuard(): void {
  const want = (pendingBatches > 0 || memory.busy) && (memory.writable || memory.busy);
  if (want === unloadGuarded) return;
  unloadGuarded = want;
  if (want) window.addEventListener('beforeunload', onBeforeUnload);
  else window.removeEventListener('beforeunload', onBeforeUnload);
}

function fileName(ext: string): string {
  return [slugify(memory.competition?.name ?? ''), 'evt_footer'].filter(Boolean).join('_') + ext;
}

async function download(kind: 'bmp' | 'png' | 'jpeg'): Promise<void> {
  const canvas = drawFooter(1);
  try {
    if (kind === 'bmp') save(canvasToBmp(canvas), fileName('.bmp'));
    else if (kind === 'png') save(await canvasToBlob(canvas, 'image/png'), fileName('.png'));
    else save(await canvasToBlob(canvas, 'image/jpeg', 0.95), fileName('.jpg'));
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/* ════════════════════════════════════════════════════════════════
   Competition memory
   ════════════════════════════════════════════════════════════════ */

/** Put a loaded footer on screen — decoded first, so nothing half-drawn shows */
async function show(saved: FooterSettings | null): Promise<void> {
  const generation = memory.generation;
  const next = saved ?? emptyFooterSettings();
  const decoded = await Promise.all(next.sponsors.map((s) => viewFor(s.dataUri)));
  // A newer load owns the screen now
  if (generation !== memory.generation) return;
  state = next;
  views.clear();
  next.sponsors.forEach((s, i) => views.set(s.id, decoded[i]));
  tiles.clear();
  el<HTMLElement>('sponsorList').replaceChildren();
  el<HTMLInputElement>('footerAccent').checked = next.accent;
  render();
}

function setStatus(text: string, isError = false, retry = false): void {
  const status = el<HTMLElement>('footerMemoryStatus');
  status.textContent = text;
  status.classList.toggle('banner-memory-status--error', isError);
  el<HTMLElement>('btnFooterRetry').classList.toggle('hidden', !retry);
}

/** Show another competition's footer: the messages and any batch belong to the old one */
function startLoad(competition: PlatformCompetition | null): Promise<void> {
  if (batchUnsaved) {
    // Logos a batch already added are saved to the competition they were dropped on
    batchUnsaved = false;
    memory.commit();
  }
  clearMessages();
  setProgress('');
  const openDialog = copyDialog;
  if (openDialog) {
    // It was opened for the competition shown until now: what it would add
    // belongs there, not to the one being loaded
    openDialog.close();
    addMessage('The competition changed, so nothing was copied.', 'info');
  }
  return memory.load(competition);
}

function onActiveCompetition(next: PlatformCompetition | null): void {
  const nextId = next?.id ?? null;
  if (nextId !== shownId) {
    shownId = nextId;
    void startLoad(next);
    return;
  }
  if (next) memory.retarget(next);
}

/* ════════════════════════════════════════════════════════════════
   Wiring
   ════════════════════════════════════════════════════════════════ */

function hasType(e: DragEvent, type: string): boolean {
  const types = e.dataTransfer?.types;
  return !!types && Array.from(types).includes(type);
}

function bindDropZone(): void {
  const card = el<HTMLElement>('sponsorCard');
  const drop = el<HTMLElement>('sponsorDrop');
  const input = el<HTMLInputElement>('sponsorFiles');

  const pick = () => {
    if (uiEnabled) input.click();
  };
  drop.addEventListener('click', pick);
  drop.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      pick();
    }
  });
  input.addEventListener('change', () => {
    const files = Array.from(input.files ?? []);
    input.value = ''; // the same file can be picked again
    addFiles(files);
  });

  // Files may be dropped anywhere on the Sponsors card; tile drags never count
  let depth = 0;
  card.addEventListener('dragenter', (e) => {
    if (!hasType(e, 'Files')) return;
    e.preventDefault();
    depth++;
    if (uiEnabled) drop.classList.add('dropzone--active');
  });
  card.addEventListener('dragover', (e) => {
    if (!hasType(e, 'Files')) return;
    e.preventDefault(); // never let the browser open the file instead
    if (e.dataTransfer) e.dataTransfer.dropEffect = uiEnabled ? 'copy' : 'none';
  });
  card.addEventListener('dragleave', (e) => {
    if (!hasType(e, 'Files')) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) drop.classList.remove('dropzone--active');
  });
  card.addEventListener('drop', (e) => {
    if (!hasType(e, 'Files')) return;
    e.preventDefault();
    depth = 0;
    drop.classList.remove('dropzone--active');
    if (uiEnabled) addFiles(Array.from(e.dataTransfer?.files ?? []));
  });
}

function clearDropMarks(): void {
  for (const li of tiles.values()) {
    li.classList.remove('sponsor-tile--drop-before', 'sponsor-tile--drop-after');
  }
}

function tileOf(target: EventTarget | null): HTMLLIElement | null {
  return target instanceof Element ? target.closest<HTMLLIElement>('li.sponsor-tile') : null;
}

function dropsAfter(li: HTMLLIElement, e: DragEvent): boolean {
  const rect = li.getBoundingClientRect();
  return e.clientX > rect.left + rect.width / 2;
}

function bindTiles(): void {
  const list = el<HTMLOListElement>('sponsorList');

  list.addEventListener('click', (e) => {
    const button = e.target instanceof Element ? e.target.closest<HTMLButtonElement>('button[data-act]') : null;
    const li = tileOf(button);
    if (!button || !li || !uiEnabled || button.disabled) return;
    const id = li.dataset.id ?? '';
    const act = button.dataset.act;
    if (act === 'left') moveBy(id, -1, 'left');
    else if (act === 'right') moveBy(id, 1, 'right');
    else if (act === 'remove') removeSponsor(id);
  });

  list.addEventListener('change', (e) => {
    const check = e.target;
    if (!(check instanceof HTMLInputElement) || check.dataset.act !== 'main') return;
    const li = tileOf(check);
    if (!li || !uiEnabled) return;
    setMain(li.dataset.id ?? '', check.checked);
  });

  list.addEventListener('dragstart', (e) => {
    const li = tileOf(e.target);
    if (!li || !uiEnabled || !e.dataTransfer) {
      e.preventDefault();
      return;
    }
    dragId = li.dataset.id ?? null;
    e.dataTransfer.setData(SPONSOR_DRAG_TYPE, dragId ?? '');
    e.dataTransfer.effectAllowed = 'move';
    li.classList.add('sponsor-tile--dragging');
  });

  list.addEventListener('dragover', (e) => {
    if (!dragId || !hasType(e, SPONSOR_DRAG_TYPE)) return;
    const li = tileOf(e.target);
    if (!li) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    clearDropMarks();
    if (li.dataset.id !== dragId) {
      li.classList.add(dropsAfter(li, e) ? 'sponsor-tile--drop-after' : 'sponsor-tile--drop-before');
    }
  });

  list.addEventListener('dragleave', (e) => {
    const li = tileOf(e.target);
    if (li && !li.contains(e.relatedTarget as Node | null)) {
      li.classList.remove('sponsor-tile--drop-before', 'sponsor-tile--drop-after');
    }
  });

  list.addEventListener('drop', (e) => {
    if (!hasType(e, SPONSOR_DRAG_TYPE)) return;
    e.preventDefault();
    e.stopPropagation();
    const li = tileOf(e.target);
    const id = e.dataTransfer?.getData(SPONSOR_DRAG_TYPE) || dragId;
    clearDropMarks();
    if (li && id && uiEnabled) dropTile(id, li, dropsAfter(li, e));
  });

  list.addEventListener('dragend', () => {
    dragId = null;
    clearDropMarks();
    for (const li of tiles.values()) li.classList.remove('sponsor-tile--dragging');
  });
}

/** Wire the footer tab; `activate()` loads it the first time the tab is shown */
export function initFooter(): { activate(): void } {
  memory = createCompetitionMemory<FooterSettings>({
    tool: 'bannerfooter',
    texts: MEMORY_TEXTS,
    parse: toFooterSettings,
    read: () => ({
      v: 1,
      accent: state.accent,
      sponsors: state.sponsors.map((s) => {
        const out: FooterSponsor = { id: s.id, name: s.name, dataUri: s.dataUri, w: s.w, h: s.h };
        if (s.main === true) out.main = true;
        return out;
      }),
    }),
    show,
    setEnabled,
    setStatus,
    onBusyChange: () => updateUnloadGuard(),
    onSaveLost: (competition) => {
      addMessage(`Your last change to “${competitionLabel(competition)}” couldn't be saved.`, 'error');
    },
  });

  bindDropZone();
  bindTiles();

  el<HTMLInputElement>('footerAccent').addEventListener('change', (e) => {
    if (!uiEnabled) return;
    state = { ...state, accent: (e.target as HTMLInputElement).checked };
    changed();
  });
  el<HTMLButtonElement>('btnFooterRetry').addEventListener('click', () => memory.commit());
  el<HTMLButtonElement>('btnFooterBmp').addEventListener('click', () => void download('bmp'));
  el<HTMLButtonElement>('btnFooterPng').addEventListener('click', () => void download('png'));
  el<HTMLButtonElement>('btnFooterJpeg').addEventListener('click', () => void download('jpeg'));

  const copyButton = el<HTMLButtonElement>('btnCopySponsors');
  copyButton.addEventListener('click', () => {
    if (!uiEnabled) return;
    const generation = memory.generation;
    copyDialog = openCopySponsorsDialog({
      trigger: copyButton,
      excludeId: memory.competition?.id ?? null,
      currentSponsors: () => state.sponsors,
      onAdd: (source, from) => void addCopied(source, from, generation),
      onClose: () => {
        copyDialog = null;
      },
    });
  });

  render();

  return {
    activate(): void {
      if (activated) return;
      activated = true;
      const active = getActiveCompetition();
      shownId = active?.id ?? null;
      subscribeActiveCompetition(onActiveCompetition);
      void startLoad(active);
    },
  };
}
