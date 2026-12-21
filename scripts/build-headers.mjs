#!/usr/bin/env node
/**
 * Finalizes `dist/` for the environment being built.
 *
 * 1. Fills in the Content-Security-Policy in `dist/_headers`.
 *
 * The policy cannot be written by hand because Astro emits inline scripts — the
 * island loader on every page, and `define:vars` on /map/ — and a script-src
 * without `'unsafe-inline'` only allows those if it names their hash. So the
 * hashes are read out of the built HTML, which is the only place they exist.
 *
 * 2. On preview builds (PUBLIC_INDEXABLE=false) sheds discoverability:
 *    `dist/llms.txt` and `dist/sitemap.xml` are removed and an
 *    `X-Robots-Tag: noindex, nofollow` is appended to the `/*` block. The meta
 *    noindex covers HTML pages; the header covers everything else (the PDF,
 *    images — anything without a `<head>`). Production is untouched. C-23
 *
 * Runs from `npm run build`, after `astro build`. Exits non-zero on anything
 * unexpected: a build that silently shipped no CSP would look fine and protect
 * nothing.
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync, statSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIST = fileURLToPath(new URL('../dist', import.meta.url));
const HEADERS = join(DIST, '_headers');
const PLACEHOLDER = /^[ \t]*#[ \t]*CSP-PLACEHOLDER.*(?:\r?\n[ \t]*#.*)*$/m;

/** Every `<script>` without a `src`, whatever its type — CSP covers them all,
 *  including `application/ld+json`, which Chrome blocks without a hash. */
const INLINE_SCRIPT = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;

function htmlFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...htmlFiles(path));
    else if (name.endsWith('.html')) out.push(path);
  }
  return out;
}

const pages = htmlFiles(DIST);
if (pages.length === 0) {
  console.error('✖ scripts/build-headers.mjs: no HTML in dist/. Did astro build run?');
  process.exit(1);
}

const hashes = new Set();
for (const page of pages) {
  for (const [, body] of readFileSync(page, 'utf8').matchAll(INLINE_SCRIPT)) {
    if (!body.trim()) continue;
    hashes.add(`'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`);
  }
}

/*
 * Astro emits at least the island loader inline on every page that hydrates, so
 * finding none means the scan is broken — a regex that stopped matching, or a
 * future Astro that externalises them. Shipping `script-src 'self'` with no
 * hashes would not look wrong here and would kill every island in production.
 */
if (hashes.size === 0) {
  console.error('✖ scripts/build-headers.mjs: no inline scripts found in dist/.');
  console.error('  Either the scan is broken or Astro stopped inlining. Refusing');
  console.error('  to write a hash-less script-src, which would block every island.');
  process.exit(1);
}

const scriptHashes = [...hashes].sort().join(' ');

const CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  // Published clips and logged-in gallery previews are served by the same Worker.
  "media-src 'self'",
  // Same-origin: the homepage frames /map/, and nothing else may frame us.
  "frame-ancestors 'self'",
  "form-action 'self'",
  // unpkg serves Leaflet on /map/, pinned and hash-checked there too.
  // challenges.cloudflare.com serves the Turnstile widget on /connect and
  // /bible-studies (C-21). The verification call itself is Worker-to-Cloudflare
  // and never crosses this policy.
  // static.cloudflareinsights.com is the zone-injected Web Analytics beacon; disabling analytics on the zone is the alternative.
  `script-src 'self' https://unpkg.com https://challenges.cloudflare.com https://static.cloudflareinsights.com ${scriptHashes}`,
  // 'unsafe-inline' is unavoidable for styles: React writes style attributes
  // (Hero's aspect-ratio box), and a hash cannot cover an attribute.
  "style-src 'self' 'unsafe-inline' https://unpkg.com https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  // Transform URLs are same-origin (/cdn-cgi/image/...); the tiles are not.
  // i.ytimg.com: the preview card's thumbnail. A cookieless CDN, and the one
  // Google host the visitor's browser touches before a deliberate click — the
  // video data itself comes through /api/latest-video (C-60).
  // lh3.googleusercontent.com: the Google profile picture the members page
  // shows when Settings names none. The Worker accepts only this host in a
  // session (src/worker/auth.ts), so the policy and the check agree.
  "img-src 'self' data: https://*.tile.openstreetmap.org https://i.ytimg.com https://lh3.googleusercontent.com",
  // /api/live-status, /api/contact and the transformer probe are all same-origin.
  // www.youtube.com: the card's reachability probe (no-cors fetch of the
  // embed URL). Deliberately the ONLY Google host here: on a looping network
  // the probe's redirect leaves this allowlist, the fetch rejects, and that
  // rejection IS the verdict the card wants (C-60).
  // unpkg.com serves Leaflet's own sourcemap (leaflet.js.map) — the map on
  // /connect/ fetches it under a browser sourcemapilot load, which is a
  // connect, not a script, so it needs connect-src, not script-src (where
  // unpkg is already allowed for the Leaflet script itself).
  "connect-src 'self' https://www.youtube.com https://unpkg.com",
  // 'self' is /map/; youtube-nocookie.com is where the embed is served from.
  // challenges.cloudflare.com is the Turnstile iframe on the two form pages.
  //
  // google.com was added here and then taken back out. The console said
  // "Framing 'https://www.google.com/' violates ..." so allowing it looked like
  // the fix; what it actually did was un-hide a redirect loop, and the card
  // rendered Chrome's "redirected you too many times" page where the video
  // belongs. Blocked, the same failure is silent. Neither plays the video —
  // that is a problem with the embed itself and needs a browser to diagnose,
  // not a wider policy. Do not re-add google.com without one. C-60
  // Both hosts: the embed is on youtube.com while the nocookie domain is under
  // test (C-60), and keeping the old one listed makes reverting a one-liner.
  // Neither admits google.com — that was tried and loops rather than plays.
  "frame-src 'self' https://www.youtube.com https://www.youtube-nocookie.com https://challenges.cloudflare.com",
  'upgrade-insecure-requests',
].join('; ');

const source = readFileSync(HEADERS, 'utf8');
if (!PLACEHOLDER.test(source)) {
  console.error(`✖ scripts/build-headers.mjs: no CSP placeholder in ${HEADERS}.`);
  console.error('  public/_headers must carry a `# CSP-PLACEHOLDER` line inside the /* block.');
  process.exit(1);
}

// Preview builds shed discoverability (C-23): the header covers the non-HTML
// responses no meta tag can reach, and llms.txt would otherwise hand crawlers
// a clean crawl map of the preview host. The sitemap file goes too — the
// route already answers 404 at prerender time, but a prerendered body would
// still be served as a static file with a 200, so only deleting it produces a
// real 404 (via the Worker's 404-page handling).
let replacement = `  Content-Security-Policy: ${CSP}`;
if (process.env.PUBLIC_INDEXABLE === 'false') {
  replacement += '\n  X-Robots-Tag: noindex, nofollow';
  rmSync(join(DIST, 'llms.txt'), { force: true });
  rmSync(join(DIST, 'sitemap.xml'), { force: true });
  console.log('✔ preview build: X-Robots-Tag set, dist/llms.txt and dist/sitemap.xml removed');
}

writeFileSync(HEADERS, source.replace(PLACEHOLDER, replacement));
console.log(
  `✔ CSP written to dist/_headers — ${hashes.size} inline script hash(es) across ${pages.length} page(s)`,
);
