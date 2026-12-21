import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';
import { r2Mock } from './r2Mock.mjs';
import { seedEvents, seedHeads, seedPages } from '../src/lib/cms/seed.ts';
import { publicEvents, scriptJson } from '../src/lib/cms/public.ts';
import { johannesburgDate, isExpired } from '../src/lib/cms/time.ts';
import { isVisible } from '@cloudkid-labs/sda-church-site-core';
import { UI_CONFIG } from '../src/data/uiConfig.ts';

/*
 * What visitors get from the CMS (C-70): live items only, never a draft and
 * never an audit field; once-off events gone the day after their date in
 * Johannesburg; CMS pages at /<slug>/ only once published; and Worker-written
 * HTML that matches what the island renders from the same payload.
 */

const { buildHomePayload } = await import('../src/lib/cms/payload.ts');
const { renderWeekSection, renderEventsSection, renderAboutSection, renderGallerySection, renderPageRoot } = await import('../src/worker/cmsRender.tsx');
const { rebuildEventPages } = await import('../src/worker/cmsStore.ts');
const { rewriteHome, serveHome, serveCmsPage, serveSitemap, findElement } = await import('../src/worker/cmsPublic.ts');

const RENDER = {
  week: renderWeekSection,
  events: renderEventsSection,
  about: renderAboutSection,
  gallery: renderGallerySection,
  page: renderPageRoot,
};

/** The homepage as the build would emit it, reduced to what the Worker edits. */
function builtHome() {
  const payload = buildHomePayload();
  const week = isVisible(UI_CONFIG, 'home.this-week') ? renderWeekSection(payload) : '';
  return `<!doctype html><html lang="af"><head><title>Home</title></head><body>
<script type="application/json" id="cms-home">${scriptJson(payload)}</script>
<astro-island><div><main>${week}${renderEventsSection(payload)}${renderAboutSection(payload)}${renderGallerySection(payload)}</main></div></astro-island>
</body></html>`;
}

function builtShell() {
  return `<!doctype html><html lang="af"><head><title>Struisbaai SDA</title>
<meta name="description" content="Struisbaai SDA"><link rel="canonical" href="https://sdastruisbaai.co.za/page-shell/">
<meta property="og:url" content="https://sdastruisbaai.co.za/page-shell/"><meta property="og:title" content="Struisbaai SDA"></head><body>
<script type="application/json" id="cms-page">${scriptJson({ page: null })}</script>
<astro-island>${renderPageRoot({ slug: 'page-shell', title: { af: '', en: '' }, eyebrow: { af: '', en: '' }, intro: { af: '', en: '' }, blocks: [] })}</astro-island>
</body></html>`;
}

const assets = {
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === '/') return new Response(builtHome(), { headers: { 'Content-Type': 'text/html', ETag: '"build"' } });
    if (pathname === '/page-shell/') return new Response(builtShell(), { headers: { 'Content-Type': 'text/html' } });
    return new Response('404 page', { status: 404 });
  },
};

const payloadIn = (html) => JSON.parse(/<script[^>]*id="cms-home"[^>]*>([\s\S]*?)<\/script>/.exec(html)[1]);
const section = (html, id) => html.slice(...findElement(html, new RegExp(`<section id="${id}"`), 'section'));

const event = (over) => ({
  id: 'x',
  kind: 'weekly',
  day: 'Maandag',
  start: '18:00',
  end: '19:00',
  name: { af: 'Naam', en: 'Name' },
  where: { af: '', en: '' },
  order: 99,
  status: 'live',
  updatedBy: 'member@example.co.za',
  updatedAt: '2026-10-31T10:00:00.000Z',
  ...over,
});

async function bucketWith({ events, heads, pages = [], live = [] } = {}) {
  const b = r2Mock();
  if (events) await b.put('content/events.json', JSON.stringify({ rev: 1, items: events }));
  if (heads) await b.put('content/heads.json', JSON.stringify({ rev: 1, items: heads }));
  for (const page of pages) await b.put(`pages/draft/${page.slug}.json`, JSON.stringify({ rev: 1, page }));
  for (const page of live) await b.put(`pages/live/${page.slug}.json`, JSON.stringify({ page }));
  return b;
}

/** A gallery record as `handleGalleries` stores it: live metadata drives the list. */
async function bucketWithGallery(slug, summary) {
  const b = r2Mock();
  await b.put(`galleries/records/${slug}.json`, JSON.stringify({ slug, rev: 2, draft: summary, published: summary }), {
    customMetadata: { live: JSON.stringify({ title: summary.title, date: summary.date, cover: summary.cover }) },
  });
  return b;
}

describe('Johannesburg dates', () => {
  test('the date turns at midnight SAST, not UTC', () => {
    assert.equal(johannesburgDate(new Date('2026-11-05T21:59:59Z')), '2026-11-05');
    assert.equal(johannesburgDate(new Date('2026-11-05T22:00:00Z')), '2026-11-06');
  });

  test('a once-off is visible on its date and gone the day after', () => {
    const once = event({ kind: 'once', day: undefined, date: '2026-11-05' });
    assert.equal(isExpired(once, '2026-11-05'), false);
    assert.equal(isExpired(once, '2026-11-06'), true);
    assert.equal(isExpired(event({}), '2030-01-01'), false, 'weekly never expires');
  });
});

describe('the homepage', () => {
  test('with an empty bucket it is the build, byte for byte', async () => {
    const res = await serveHome(new Request('https://x/'), { ASSETS: assets, CMS: r2Mock() }, RENDER, new Date('2026-10-31T08:00:00Z'));
    assert.equal(await res.text(), builtHome());
  });

  test('hidden week events and their audit fields stay out of the homepage', async () => {
    const events = [
      ...seedEvents(),
      event({ id: 'gepubliseer', name: { af: 'Gepubliseerde Aand', en: 'Published Evening' }, order: 10 }),
      event({ id: 'konsep', name: { af: 'Geheime Konsep', en: 'Secret Draft' }, status: 'draft', order: 11 }),
    ];
    const res = await serveHome(new Request('https://x/'), { ASSETS: assets, CMS: await bucketWith({ events }) }, RENDER, new Date('2026-10-31T08:00:00Z'));
    const html = await res.text();
    assert.deepEqual(payloadIn(html).events, []);
    assert.doesNotMatch(html, /Gepubliseerde Aand|Published Evening|Geheime Konsep|Secret Draft/);
    assert.doesNotMatch(html, /member@example\.co\.za|updatedBy/);
    assert.equal(res.headers.get('etag'), null, 'no stale validator for rewritten HTML');
  });

  test('the Worker HTML is exactly what the island renders from the payload it wrote', async () => {
    const events = [event({ id: 'a', name: { af: 'Eerste', en: 'First' }, order: 0 }), ...seedEvents()];
    const heads = seedHeads().map((h, i) => (i === 1 ? { ...h, visible: false } : h));
    const res = await serveHome(new Request('https://x/'), { ASSETS: assets, CMS: await bucketWith({ events, heads }) }, RENDER, new Date('2026-10-31T08:00:00Z'));
    const html = await res.text();
    const payload = payloadIn(html);
    assert.doesNotMatch(html, /<section id="week"/, 'the hidden section stays absent after CMS rewriting');
    assert.equal(section(html, 'oor'), renderAboutSection(payload));
    assert.equal(payload.heads.length, 0);
    assert.ok(!payload.heads.some((h) => h.id === heads[1].id), 'a hidden head is not in the payload');
  });

  test('a once-off event expires the day after its date (fixed Johannesburg dates)', () => {
    const onceOff = event({ id: 'eenmalig', kind: 'once', day: undefined, date: '2026-11-05', name: { af: 'Eenmalige Byeenkoms', en: 'One-off' } });
    assert.equal(publicEvents([onceOff], '2026-11-05').length, 1, 'still visible on its date');
    assert.equal(publicEvents([onceOff], '2026-11-06').length, 0, 'expired on the next date');
  });

  test('publicEvents orders by `order` and drops drafts', () => {
    const out = publicEvents([event({ id: 'b', order: 2 }), event({ id: 'a', order: 1 }), event({ id: 'd', status: 'draft', order: 0 })], '2026-10-31');
    assert.deepEqual(out.map((e) => e.id), ['a', 'b']);
    assert.ok(!('updatedBy' in out[0]) && !('status' in out[0]));
  });

  test('Events lists live pages marked showInEvents, newest publish first, and nothing else', async () => {
    const L = (af, en = af) => ({ af, en });
    const pg = (slug, over) => ({ slug, title: L(slug), eyebrow: L('Kamp'), intro: L('Inleiding'), blocks: [], status: 'live', updatedBy: 'member@example.co.za', ...over });
    const live = [
      pg('somerkamp', { showInEvents: true, updatedAt: '2026-10-01T00:00:00.000Z' }),
      pg('konferensie', { showInEvents: true, updatedAt: '2026-10-20T00:00:00.000Z' }),
      pg('gewone-bladsy', { updatedAt: '2026-10-25T00:00:00.000Z' }),
    ];
    const CMS = await bucketWith({ live, pages: [pg('konsep', { showInEvents: true, status: 'draft', updatedAt: '2026-10-30T00:00:00.000Z' })] });
    await rebuildEventPages(CMS);
    const html = await (await serveHome(new Request('https://x/'), { ASSETS: assets, CMS }, RENDER, new Date('2026-10-31T08:00:00Z'))).text();
    const payload = payloadIn(html);
    assert.deepEqual(payload.eventPages.map((p) => p.slug), ['konferensie', 'somerkamp'], 'live + marked only, newest first; drafts never');
    assert.ok(!('updatedBy' in payload.eventPages[0]), 'no audit fields reach the page');
    const events = section(html, 'geleenthede');
    assert.equal(events, renderEventsSection(payload), 'hydration-exact');
    assert.match(events, /href="\/konferensie\/"/);
    assert.doesNotMatch(events, /gewone-bladsy|konsep/);
  });

  test('the build ships an empty Events section that says so', () => {
    const html = renderEventsSection(buildHomePayload());
    assert.match(html, /^<section id="geleenthede"/);
    assert.match(html, /geen komende geleenthede/);
  });

  test('a published gallery fills the Resources section; zero galleries leave it hidden', async () => {
    const summary = {
      title: { af: 'Jeugsabbat', en: 'Youth Sabbath' },
      date: '2026-11-28',
      cover: 'a'.repeat(64),
    };
    const res = await serveHome(
      new Request('https://x/'),
      { ASSETS: assets, CMS: await bucketWithGallery('jeugsabbat', summary) },
      RENDER,
      new Date('2026-11-29T08:00:00Z'),
    );
    const html = await res.text();
    const payload = payloadIn(html);
    assert.deepEqual(payload.galleries.map((g) => g.slug), ['jeugsabbat']);
    assert.deepEqual(Object.keys(payload.galleries[0]).sort(), ['cover', 'date', 'slug', 'title'], 'no draft photos or rev reach the page');
    assert.equal(section(html, 'galery'), renderGallerySection(payload), 'hydration-exact');
    assert.match(section(html, 'galery'), /href="\/gallery\/jeugsabbat\/"/);
    assert.match(section(html, 'galery'), new RegExp(`/media/gallery/jeugsabbat/${summary.cover}/thumb\\.webp`));

    const empty = await (await serveHome(
      new Request('https://x/'),
      { ASSETS: assets, CMS: r2Mock() },
      RENDER,
      new Date('2026-11-29T08:00:00Z'),
    )).text();
    assert.deepEqual(payloadIn(empty).galleries, []);
    assert.match(empty, /<section id="galery" hidden=""/, 'no heading or link for an empty list');
  });

  test('a deleted gallery leaves the homepage and the sitemap', async () => {
    const summary = { title: { af: 'Jeugsabbat', en: 'Youth Sabbath' }, date: '2026-11-28', cover: 'a'.repeat(64) };
    const CMS = await bucketWithGallery('jeugsabbat', summary);
    const map = { async fetch() {
      return new Response('<?xml version="1.0"?><urlset><url><loc>https://sdastruisbaai.co.za/</loc></url></urlset>',
        { headers: { 'Content-Type': 'application/xml' } });
    } };
    const sitemap = async () => (await serveSitemap(new Request('https://x/sitemap.xml'), { ASSETS: map, CMS })).text();
    assert.match(await sitemap(), /<loc>https:\/\/sdastruisbaai\.co\.za\/gallery\/jeugsabbat\/<\/loc>/);

    await CMS.delete('galleries/records/jeugsabbat.json');
    const home = await (await serveHome(new Request('https://x/'), { ASSETS: assets, CMS }, RENDER, new Date('2026-11-29T08:00:00Z'))).text();
    assert.deepEqual(payloadIn(home).galleries, []);
    assert.match(home, /<section id="galery" hidden=""/, 'no card is left behind');
    assert.doesNotMatch(await sitemap(), /gallery\/jeugsabbat\//);
  });

  test('the homepage grid can reveal every published gallery, newest first', async () => {
    const CMS = r2Mock();
    for (let day = 1; day <= 10; day++) {
      const slug = `galery-${day}`;
      const live = { title: { af: slug, en: slug }, date: `2026-11-${String(day).padStart(2, '0')}`, cover: 'a'.repeat(64) };
      await CMS.put(`galleries/records/${slug}.json`, JSON.stringify({ slug, rev: 1, draft: live, published: live }), {
        customMetadata: { live: JSON.stringify(live) },
      });
    }
    const res = await serveHome(new Request('https://x/'), { ASSETS: assets, CMS }, RENDER, new Date('2026-11-29T08:00:00Z'));
    const html = await res.text();
    const payload = payloadIn(html);
    assert.deepEqual(payload.galleries.map((g) => g.slug),
      Array.from({ length: 10 }, (_, i) => `galery-${10 - i}`));
    const grid = section(html, 'galery');
    assert.match(grid, /sda-gallery-album-grid/);
    assert.deepEqual(Array.from(grid.matchAll(/href="\/gallery\/(galery-\d+)\/"/g), match => match[1]),
      ['galery-10', 'galery-9', 'galery-8'], 'only the first row is rendered before hydration');
    assert.match(grid, /href="\/gallery\/"/, 'the archive link works without JavaScript');
    assert.doesNotMatch(grid, /<button/, 'no inactive Load More button before hydration');
  });

  test('markers missing → the build is served, never a half-rewritten page', () => {
    assert.equal(rewriteHome('<html><body>no payload</body></html>', { events: [], heads: [] }, '2026-10-31', RENDER), null);
  });
});

describe('CMS pages at /<slug>/', () => {
  const draft = seedPages()[0];
  const livePage = { ...draft, status: 'live' };

  test('a draft is 404 to the public', async () => {
    const CMS = await bucketWith({ pages: [draft] });
    assert.equal(await serveCmsPage(new Request('https://x/pastoral-counselling/'), { ASSETS: assets, CMS }, RENDER), null);
  });

  test('a published page renders at /<slug>/ with its own title and canonical', async () => {
    const CMS = await bucketWith({ pages: [draft], live: [livePage] });
    const res = await serveCmsPage(new Request('https://x/pastoral-counselling/'), { ASSETS: assets, CMS }, RENDER);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /<title>Pastorale Berading · Struisbaai SDA<\/title>/);
    assert.match(html, /<link rel="canonical" href="https:\/\/sdastruisbaai\.co\.za\/pastoral-counselling\/">/);
    assert.match(html, /<h1[^>]*>Pastorale Berading<\/h1>/);
    assert.doesNotMatch(html, /updatedBy|seed"/);
    const payload = JSON.parse(/id="cms-page">([\s\S]*?)<\/script>/.exec(html)[1]);
    const root = html.slice(...findElement(html, /<div id="cms-page-root"/, 'div'));
    assert.equal(root, renderPageRoot(payload.page), 'Worker HTML matches the island render');
  });

  test('without a trailing slash it redirects; unknown slugs and other paths fall through', async () => {
    const CMS = await bucketWith({ live: [livePage] });
    const res = await serveCmsPage(new Request('https://x/pastoral-counselling'), { ASSETS: assets, CMS }, RENDER);
    assert.equal(res.status, 301);
    assert.equal(res.headers.get('location'), '/pastoral-counselling/');
    assert.equal(await serveCmsPage(new Request('https://x/onbekend/'), { ASSETS: assets, CMS }, RENDER), null);
    assert.equal(await serveCmsPage(new Request('https://x/a/b/'), { ASSETS: assets, CMS }, RENDER), null);
  });
});
