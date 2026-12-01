/**
 * The Competition Banner Generator page: title, lead and two tabs — the
 * header banner (`generator.ts`) and the sponsor footer (`footer.ts`).
 */

import { initFooter, renderFooterPanel } from './footer.js';
import { initGenerator, renderHeaderPanel } from './generator.js';
import { initTabs } from './tabs.js';

/** The page below the site nav */
export function renderBannerPage(): string {
  return `
    <main class="auth-main banner-main">
      <header class="banner-header reveal reveal-1">
        <span class="micro-label">Tools</span>
        <h1>Competition Banner Generator</h1>
        <p class="banner-lead">
          Make the header banner and the sponsor footer FS Manager prints on every
          page — fill in the details, add logos and download. Everything is drawn
          right here in your browser.
        </p>
      </header>

      <div class="banner-tabs reveal reveal-1" role="tablist" aria-label="What to make">
        <button type="button" class="banner-tab" role="tab" id="tabHeader" aria-controls="panelHeader" aria-selected="true">Header banner</button>
        <button type="button" class="banner-tab" role="tab" id="tabFooter" aria-controls="panelFooter" aria-selected="false" tabindex="-1">Sponsor footer</button>
      </div>

      <div role="tabpanel" id="panelHeader" aria-labelledby="tabHeader" class="banner-panel">
        ${renderHeaderPanel()}
      </div>
      <div role="tabpanel" id="panelFooter" aria-labelledby="tabFooter" class="banner-panel hidden">
        ${renderFooterPanel()}
      </div>
    </main>
  `;
}

/** Wire both tabs; the footer loads its saved logos only once it is first shown */
export function initBannerPage(): void {
  initGenerator();
  const footer = initFooter();
  initTabs({
    onSelect: (tab) => {
      if (tab === 'footer') footer.activate();
    },
  });
}
