/**
 * "Copy from another competition…": a native modal dialog listing the
 * caller's other competitions. Picking one reads its saved sponsor footer and
 * shows what would be added; Add appends (never replaces) through `onAdd`.
 *
 * Reading works with any access, so a view-only user can copy too — and with
 * no competition selected the copy simply stays on this device.
 */

import {
  CompetitionApiError,
  competitionLabel,
  formatDateFi,
  getToolSettings,
  listCompetitions,
  type PlatformCompetition,
} from '@figureskatingtools/shared-ui';
import {
  FOOTER_MAX_SPONSORS,
  mergeSponsors,
  newSponsorId,
  toFooterSettings,
  type FooterSettings,
  type FooterSponsor,
} from './footer-settings.js';
import { decodeLogo } from './logo-prep.js';

export interface CopySponsorsOptions {
  /** Focus returns here when the dialog closes */
  trigger: HTMLElement;
  /** The competition shown (left out of the list), null when none is selected */
  excludeId: string | null;
  /** The footer's sponsors right now (read whenever the preview is worked out) */
  currentSponsors(): readonly FooterSponsor[];
  onAdd(source: FooterSettings, from: PlatformCompetition): void;
  /** The dialog is gone, however it was closed (before `onAdd` when adding) */
  onClose(): void;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** An open dialog: `close()` takes it away without adding anything */
export interface CopySponsorsDialog {
  close(): void;
}

export function openCopySponsorsDialog(opts: CopySponsorsOptions): CopySponsorsDialog {
  const dialog = document.createElement('dialog');
  dialog.className = 'banner-dialog';
  dialog.setAttribute('aria-labelledby', 'copySponsorsTitle');
  // Static markup only: every competition name and sponsor goes in through the DOM
  dialog.innerHTML = `
    <div class="banner-dialog-body">
      <span class="micro-label">Sponsor footer</span>
      <h2 class="banner-dialog-title" id="copySponsorsTitle">Copy sponsors from another competition</h2>
      <p class="banner-dialog-lead">
        The logos are added after the ones already here — nothing is replaced.
      </p>
      <div class="field">
        <label class="field-label" for="copySponsorsSource">Competition</label>
        <select id="copySponsorsSource" class="field-input" disabled>
          <option value="">Loading your competitions…</option>
        </select>
      </div>
      <div class="copy-result">
        <p class="copy-status" data-copy-status aria-live="polite"></p>
        <ul class="copy-thumbs hidden" data-copy-thumbs aria-label="Sponsor logos saved for that competition"></ul>
      </div>
    </div>
    <div class="banner-dialog-actions">
      <button type="button" class="btn btn-secondary btn-sm" data-copy-cancel>Cancel</button>
      <button type="button" class="btn btn-primary btn-sm" data-copy-add disabled>Add sponsors</button>
    </div>
  `;
  document.body.appendChild(dialog);

  const select = dialog.querySelector<HTMLSelectElement>('select')!;
  const status = dialog.querySelector<HTMLElement>('[data-copy-status]')!;
  const thumbs = dialog.querySelector<HTMLElement>('[data-copy-thumbs]')!;
  const cancelButton = dialog.querySelector<HTMLButtonElement>('[data-copy-cancel]')!;
  const addButton = dialog.querySelector<HTMLButtonElement>('[data-copy-add]')!;

  let competitions: PlatformCompetition[] = [];
  let request = 0;
  let source: { settings: FooterSettings; from: PlatformCompetition } | null = null;
  let closed = false;

  const close = (): void => {
    if (closed) return;
    closed = true;
    request++;
    dialog.close();
    dialog.remove();
    if (opts.trigger.isConnected) opts.trigger.focus();
    opts.onClose();
  };
  cancelButton.addEventListener('click', close);
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    close();
  });

  function setStatus(text: string, isError = false): void {
    status.textContent = text;
    status.classList.toggle('copy-status--error', isError);
  }

  function setAdd(count: number): void {
    addButton.textContent = count > 0 ? `Add ${plural(count, 'sponsor', 'sponsors')}` : 'Add sponsors';
    addButton.disabled = count === 0;
  }

  function showThumbs(sponsors: readonly FooterSponsor[]): void {
    thumbs.replaceChildren(...sponsors.map((s) => {
      const li = document.createElement('li');
      li.className = 'copy-thumb';
      li.title = s.name;
      // The picture says whose logo it is only to the eye: the name goes with it
      const name = document.createElement('span');
      name.className = 'banner-sr-only';
      name.textContent = s.name;
      li.appendChild(name);
      // Shown only once decodeLogo has accepted it (a validated PNG/JPEG data
      // URI of a size this tool stores); anything else leaves the place empty
      void decodeLogo(s.dataUri).then((img) => {
        img.alt = '';
        li.appendChild(img);
      }, () => {
        li.classList.add('copy-thumb--broken');
      });
      return li;
    }));
    thumbs.classList.toggle('hidden', sponsors.length === 0);
  }

  /** What Add would do, against the footer as it is now */
  function summarise(): void {
    if (!source) return;
    const all = source.settings.sponsors;
    const merged = mergeSponsors(opts.currentSponsors(), all, newSponsorId);
    const parts = [plural(all.length, 'sponsor', 'sponsors')];
    if (merged.leftOut > 0 && merged.added > 0) {
      parts.push(`${merged.added} fit (the footer holds ${FOOTER_MAX_SPONSORS})`);
    }
    if (merged.duplicates > 0) {
      parts.push(`${merged.duplicates} ${merged.duplicates === 1 ? 'is' : 'are'} already here`);
    }
    let text = parts.join(' · ');
    if (merged.added === 0) {
      text += merged.duplicates === all.length ? ' — nothing new to add.' : ' — the footer is full.';
    }
    setStatus(text);
    setAdd(merged.added);
  }

  async function choose(id: string): Promise<void> {
    const token = ++request;
    source = null;
    setAdd(0);
    showThumbs([]);
    const from = competitions.find((c) => c.id === id);
    if (!from) {
      setStatus('');
      return;
    }
    const name = `“${competitionLabel(from)}”`;
    setStatus(`Loading the sponsors saved for ${name}…`);
    let settings: FooterSettings | null;
    try {
      settings = toFooterSettings((await getToolSettings(from.id, 'bannerfooter')).settings);
    } catch (e) {
      if (token !== request) return;
      const notFound = e instanceof CompetitionApiError && (e.status === 404 || e.code === 'not_found');
      setStatus(notFound ? `${name} is no longer available to you.` : "Couldn't load it — try again.", true);
      return;
    }
    if (token !== request) return;
    if (!settings || settings.sponsors.length === 0) {
      setStatus(`No sponsor footer is saved for ${name}.`);
      return;
    }
    source = { settings, from };
    showThumbs(settings.sponsors);
    summarise();
  }

  select.addEventListener('change', () => void choose(select.value));
  addButton.addEventListener('click', () => {
    if (!source || addButton.disabled) return;
    const chosen = source;
    close();
    opts.onAdd(chosen.settings, chosen.from);
  });

  dialog.showModal();
  cancelButton.focus();

  void (async () => {
    const token = request;
    try {
      competitions = (await listCompetitions()).filter((c) => c.id !== opts.excludeId);
    } catch (e) {
      if (closed || token !== request) return;
      select.replaceChildren(new Option('No competitions', ''));
      const unreachable = !(e instanceof CompetitionApiError) || e.status === 0;
      setStatus(unreachable ? "Couldn't load your competitions — try again." : e.message, true);
      return;
    }
    if (closed || token !== request) return;
    if (competitions.length === 0) {
      select.replaceChildren(new Option('No other competitions', ''));
      setStatus('You have no other competitions.');
      return;
    }
    const options = competitions.map((c) => {
      const date = c.date ? formatDateFi(c.date) : '';
      return new Option(date ? `${competitionLabel(c)} · ${date}` : competitionLabel(c), c.id);
    });
    select.replaceChildren(new Option('Choose a competition…', ''), ...options);
    select.disabled = false;
  })();

  return { close };
}
