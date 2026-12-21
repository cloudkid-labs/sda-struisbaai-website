import { createSiteCmsValidators, validateEvent, validateEvents, validateHeads, isIsoDate,
  LIMITS, BLOCK_TYPES, SLUG_RE, type Result } from '@cloudkid-labs/sda-church-site-core/site-cms';

export const RESERVED_SLUGS = new Set([
  '404',
  '_astro',
  'admin',
  'api',
  'auth',
  'beliefs',
  'bible-studies',
  'blood-bank',
  'cdn-cgi',
  'connect',
  'favicon',
  'giving',
  'health',
  'images',
  'index',
  'kerkraad',
  'llms',
  'login',
  'logos',
  'map',
  'media',
  'members',
  'no-access',
  'og-image',
  'page-shell',
  'gallery',
  'privacy',
  'robots',
  'sitemap',
  'staging',
  'terms',
  'youth',
]);

/** Static pages an event card may link to, besides live CMS pages. */
export const STATIC_PAGE_SLUGS = new Set(['beliefs', 'bible-studies', 'blood-bank', 'connect', 'giving', 'map', 'youth']);

export { validateEvent, validateEvents, validateHeads, isIsoDate, LIMITS, BLOCK_TYPES, SLUG_RE, type Result };
export const { validatePage, isValidSlug, isSafeHref } = createSiteCmsValidators({
  reservedSlugs: RESERVED_SLUGS,
  allowDefaultLang: false,
});
