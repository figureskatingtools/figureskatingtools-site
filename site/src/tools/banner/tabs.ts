/**
 * The banner page's two tabs (ARIA tablist, automatic activation): roving
 * tabindex, Left/Right wrap, Home/End jump. The footer tab lives at
 * `#footer` — no element carries that id, so the browser never scrolls to it.
 */

export type BannerTab = 'header' | 'footer';

const FOOTER_HASH = '#footer';

interface TabParts {
  tab: HTMLButtonElement;
  panel: HTMLElement;
}

export function initTabs(o: { onSelect(tab: BannerTab): void }): void {
  const parts: Record<BannerTab, TabParts> = {
    header: {
      tab: document.getElementById('tabHeader') as HTMLButtonElement,
      panel: document.getElementById('panelHeader') as HTMLElement,
    },
    footer: {
      tab: document.getElementById('tabFooter') as HTMLButtonElement,
      panel: document.getElementById('panelFooter') as HTMLElement,
    },
  };
  const order: BannerTab[] = ['header', 'footer'];
  let current: BannerTab | null = null;
  let revealsStripped = false;

  /** The entrance animation plays once, not every time a panel is shown again */
  function stripReveals(): void {
    if (revealsStripped) return;
    revealsStripped = true;
    for (const name of order) {
      for (const node of Array.from(parts[name].panel.querySelectorAll<HTMLElement>('.reveal'))) {
        const stale = Array.from(node.classList).filter((c) => c === 'reveal' || /^reveal-\d+$/.test(c));
        node.classList.remove(...stale);
      }
    }
  }

  function select(name: BannerTab, opts: { focus?: boolean; updateUrl?: boolean } = {}): void {
    if (current !== null && current !== name) stripReveals();
    for (const other of order) {
      const on = other === name;
      parts[other].tab.setAttribute('aria-selected', String(on));
      parts[other].tab.tabIndex = on ? 0 : -1;
      parts[other].panel.classList.toggle('hidden', !on);
    }
    if (opts.focus) parts[name].tab.focus();
    if (opts.updateUrl) {
      // replaceState never scrolls and fires no hashchange
      const base = window.location.pathname + window.location.search;
      history.replaceState(history.state, '', name === 'footer' ? base + FOOTER_HASH : base);
    }
    const changed = current !== name;
    current = name;
    if (changed) o.onSelect(name);
  }

  function fromHash(): BannerTab {
    return window.location.hash === FOOTER_HASH ? 'footer' : 'header';
  }

  for (const name of order) {
    parts[name].tab.addEventListener('click', () => select(name, { updateUrl: true }));
    parts[name].tab.addEventListener('keydown', (e) => {
      const i = order.indexOf(name);
      let next: BannerTab | null = null;
      if (e.key === 'ArrowRight') next = order[(i + 1) % order.length];
      else if (e.key === 'ArrowLeft') next = order[(i - 1 + order.length) % order.length];
      else if (e.key === 'Home') next = order[0];
      else if (e.key === 'End') next = order[order.length - 1];
      if (!next) return;
      e.preventDefault();
      select(next, { focus: true, updateUrl: true });
    });
  }

  window.addEventListener('hashchange', () => select(fromHash()));
  select(fromHash());
}
