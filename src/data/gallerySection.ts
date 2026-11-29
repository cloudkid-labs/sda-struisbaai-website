import { enabledSections, isVisible, type ChurchSiteConfig } from '@cloudkid-labs/sda-church-site-core';
import { CHURCH_SITE } from './churchSite';
import { UI_CONFIG } from './uiConfig';

/**
 * The Photo Galleries block under Resources. Like every other home section it
 * is data: declared in `churchSite.ts` and hideable through the site's
 * visibility config. A section that has no galleries still renders a hidden
 * marker, which is what the Worker fills per request once one is published.
 */
export const GALLERY_SECTION_ID = 'galery';

/** The id `churchSite.ts` declares for the section. */
const SECTION_CONFIG_ID = 'photo-galleries';

/** Exported for the test that proves both switches hide the section. */
export function gallerySectionEnabled(
  site: ChurchSiteConfig,
  visibility: Pick<ChurchSiteConfig, 'visibility'>,
): boolean {
  return (
    enabledSections(site, 'home').some((section) => section.id === SECTION_CONFIG_ID) &&
    isVisible(visibility, 'home.photo-galleries')
  );
}

export const GALLERY_SECTION_ENABLED = gallerySectionEnabled(CHURCH_SITE, UI_CONFIG);
