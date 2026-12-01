/**
 * A tool's memory on the selected competition (`/api/competitions/{id}/
 * settings/{tool}`), for the sponsor footer. The header banner keeps its own,
 * older code in `generator.ts`; this reproduces its guarantees:
 *
 * - Loading waits for every save still queued or on its way, so a queued save
 *   reads the state still shown (it belongs to the previous competition), and
 *   A → B → A reads A back only after A's last save landed.
 * - A load that a newer one overtook is dropped.
 * - Saves run one after another and read the state when they are sent, never
 *   when they were queued: at most one in flight plus one queued, and the
 *   queued one always carries the newest state.
 * - Nothing is saved without a competition, with view-only access, or when
 *   the saved state could not be read (it would be overwritten blind).
 */

import {
  CompetitionApiError,
  competitionLabel,
  getToolSettings,
  isReadOnlyCompetition,
  saveToolSettings,
  type PlatformCompetition,
  type SettingsTool,
} from '@figureskatingtools/shared-ui';

/** The platform's cap on one settings body is 1 MiB; stay clearly below it */
const MAX_BODY_CHARS = 1_000_000;
/** Browsers refuse `keepalive` bodies over 64 kB */
const KEEPALIVE_MAX_CHARS = 60_000;
/** Before the one extra attempt at a save whose competition is no longer shown */
const RETRY_DELAY_MS = 1500;

/** The platform said no (view-only, gone, too large): trying again cannot help */
function isRefusal(error: unknown): boolean {
  return error instanceof CompetitionApiError && error.status >= 400 && error.status < 500;
}

/** Every status line the helper shows; `name` is the quoted competition label */
export interface MemoryTexts {
  noCompetition: string;
  loading(name: string): string;
  /** First sentence when something is saved */
  showing(name: string): string;
  /** First sentence when nothing is saved yet */
  nothingSaved(name: string): string;
  /** Appended after `showing` for a writable competition */
  autoSaved: string;
  /** Appended after `nothingSaved` for a writable competition */
  autoSavedFirst: string;
  /** Appended after either first sentence with view-only access */
  viewOnly: string;
  loadFailed(name: string): string;
  saving: string;
  saved(name: string): string;
  gone(name: string): string;
  tooLarge: string;
  saveFailed: string;
}

export interface CompetitionMemory {
  load(competition: PlatformCompetition | null): Promise<void>;
  /** Same competition id: follow a new name or a changed role */
  retarget(next: PlatformCompetition): void;
  /** Save the current state now */
  commit(): void;
  readonly competition: PlatformCompetition | null;
  readonly writable: boolean;
  /** Bumped at the start of every `load()` */
  readonly generation: number;
  /**
   * A change has not reached the platform yet: a save is queued or in flight,
   * or the last one failed and has not been repeated
   */
  readonly busy: boolean;
}

interface Target {
  competition: PlatformCompetition;
  /** The saved state could not be read — saving would overwrite it blind */
  loadFailed: boolean;
  /** Something was saved when it was loaded */
  hadSaved: boolean;
  /** The platform refused a save: `read_only`, or the competition is gone */
  refused: '' | 'read_only' | 'gone';
  /**
   * The last save did not land, so what is shown is newer than what is stored:
   * `failed` may pass when tried again, `too_large` only once something is removed
   */
  unsaved: '' | 'failed' | 'too_large';
}

export function createCompetitionMemory<T extends object>(o: {
  tool: SettingsTool;
  texts: MemoryTexts;
  parse(raw: Record<string, unknown> | null): T | null;
  /** Called when the request is sent, never when it was queued */
  read(): T;
  show(saved: T | null, competition: PlatformCompetition | null): void | Promise<void>;
  setEnabled(enabled: boolean): void;
  setStatus(text: string, isError?: boolean, retry?: boolean): void;
  onBusyChange?(busy: boolean): void;
  /**
   * A save failed after another competition began to load: its status line and
   * "Try again" are no longer this competition's, so the loss is reported here.
   */
  onSaveLost?(competition: PlatformCompetition): void;
}): CompetitionMemory {
  const texts = o.texts;
  let target: Target | null = null;
  /** The competition a load in progress is for (follows a rename meanwhile) */
  let loading: PlatformCompetition | null = null;
  let generation = 0;
  let chain: Promise<void> = Promise.resolve();
  /** A save is queued behind another and not yet sent */
  let queued = false;
  let inFlight = 0;
  let wasBusy = false;

  const quoted = (c: PlatformCompetition) => `“${competitionLabel(c)}”`;
  const isWritable = (t: Target | null): t is Target =>
    !!t && !t.loadFailed && t.refused === '' && !isReadOnlyCompetition(t.competition);
  /** A save is queued or on its way */
  const isSaving = () => queued || inFlight > 0;
  /** A change has not reached the platform: a save is under way, or the last one failed */
  const isBusy = () => isSaving() || (isWritable(target) && target.unsaved !== '');

  function busyChanged(): void {
    const busy = isBusy();
    if (busy === wasBusy) return;
    wasBusy = busy;
    o.onBusyChange?.(busy);
  }

  /**
   * The status line once no save is under way. A save that did not land stays
   * on it, with its "Try again", whatever else redraws the line meanwhile.
   */
  function idleStatus(t: Target): void {
    const name = quoted(t.competition);
    const first = t.hadSaved ? texts.showing(name) : texts.nothingSaved(name);
    if (t.loadFailed) o.setStatus(texts.loadFailed(name), true);
    else if (t.refused === 'gone') o.setStatus(texts.gone(name), true);
    else if (t.refused === 'read_only' || isReadOnlyCompetition(t.competition)) o.setStatus(first + texts.viewOnly);
    else if (t.unsaved === 'too_large') o.setStatus(texts.tooLarge, true);
    else if (t.unsaved === 'failed') o.setStatus(texts.saveFailed, true, true);
    else o.setStatus(first + (t.hadSaved ? texts.autoSaved : texts.autoSavedFirst));
  }

  function onSaveError(t: Target, error: unknown): void {
    const code = error instanceof CompetitionApiError ? error.code : '';
    if (code === 'read_only') {
      t.refused = 'read_only';
      t.unsaved = '';
    } else if (code === 'not_found' || code === 'competition_deleted') {
      t.refused = 'gone';
      t.unsaved = '';
    } else {
      t.unsaved = code === 'settings_too_large' ? 'too_large' : 'failed';
    }
    idleStatus(t);
  }

  async function load(competition: PlatformCompetition | null): Promise<void> {
    const gen = ++generation;
    // A change the competition shown never received gets a last attempt (the
    // load below waits for it), or is reported as lost: its state is replaced
    const left = target;
    if (isWritable(left) && left.unsaved === 'failed') commit();
    else if (isWritable(left) && left.unsaved === 'too_large') o.onSaveLost?.(left.competition);
    target = null;
    busyChanged();
    loading = competition;
    o.setEnabled(false);
    o.setStatus(competition ? texts.loading(quoted(competition)) : 'Loading…');

    // A queued save reads the state still shown, so it stays until every save
    // has gone out — and one still on its way (A → B → A) lands before A is read
    await chain;
    if (gen !== generation) return;

    if (!competition) {
      await o.show(null, null);
      if (gen !== generation) return;
      loading = null;
      o.setEnabled(true);
      o.setStatus(texts.noCompetition);
      return;
    }

    let saved: T | null = null;
    let loadFailed = false;
    try {
      saved = o.parse((await getToolSettings(competition.id, o.tool)).settings);
    } catch (_e) {
      loadFailed = true;
    }
    if (gen !== generation) return;
    await o.show(saved, loading ?? competition);
    if (gen !== generation) return;

    const t: Target = {
      competition: loading ?? competition,
      loadFailed,
      hadSaved: saved !== null,
      refused: '',
      unsaved: '',
    };
    loading = null;
    target = t;
    o.setEnabled(true);
    idleStatus(t);
  }

  function retarget(next: PlatformCompetition): void {
    if (loading && loading.id === next.id) loading = next;
    const t = target;
    if (!t || t.competition.id !== next.id) return;
    t.competition = next;
    // A changed role may allow saving again; a still read-only one says so itself
    if (t.refused === 'read_only') t.refused = '';
    if (!isSaving()) idleStatus(t);
    busyChanged();
  }

  function commit(): void {
    const t = target;
    if (!isWritable(t)) return;
    o.setStatus(texts.saving);
    // The queued save has not read the state yet: it will carry this change
    if (queued) return;
    queued = true;
    busyChanged();
    const previous = chain;
    chain = (async () => {
      await previous;
      queued = false;
      // An earlier save may have found the competition read-only or gone
      if (!isWritable(t)) {
        busyChanged();
        return;
      }
      inFlight++;
      try {
        const settings = o.read() as unknown as Record<string, unknown>;
        const chars = JSON.stringify({ settings }).length;
        if (chars > MAX_BODY_CHARS) {
          throw new CompetitionApiError(413, 'Settings too large', 'settings_too_large');
        }
        const send = () => saveToolSettings(t.competition.id, o.tool, { ...settings }, {
          keepalive: chars < KEEPALIVE_MAX_CHARS,
        });
        try {
          await send();
        } catch (e) {
          // Another competition is being loaded (it waits for this save): there
          // will be no "Try again" for this one, so a failure that may pass
          // gets one more attempt before the state shown is replaced
          if (target === t || isRefusal(e)) throw e;
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
          await send();
        }
        // From here on a status line says "saved for", not "nothing saved yet"
        t.hadSaved = true;
        t.unsaved = '';
        if (target === t && !queued) o.setStatus(texts.saved(quoted(t.competition)));
      } catch (e) {
        if (target === t) onSaveError(t, e);
        else o.onSaveLost?.(t.competition);
      } finally {
        inFlight--;
        busyChanged();
      }
    })();
  }

  return {
    load,
    retarget,
    commit,
    get competition() {
      return target?.competition ?? null;
    },
    get writable() {
      return isWritable(target);
    },
    get generation() {
      return generation;
    },
    get busy() {
      return isBusy();
    },
  };
}
