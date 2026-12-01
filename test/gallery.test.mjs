import assert from 'node:assert/strict';
import test from 'node:test';
import { r2Mock } from './r2Mock.mjs';
import { signSession } from '../src/worker/auth.ts';
import { hasIdentifyingMetadata, imageSize } from '../src/lib/cms/imageMeta.ts';
import { galleryPublishable } from '../src/lib/gallery.ts';
globalThis.caches ??= { default: {} };
const { default: worker } = await import('../src/worker/index.ts');

const origin = 'https://church.test';
const slug = 'youth-sabbath';
const api = '/api/cms/galleries?slug=' + slug;
const secret = 'test-secret';
const editor = 'editor@example.org';
const shell = '<title>Fotogalery</title><link rel="canonical" href="https://church.test/gallery/">' +
  '<script id="gallery-payload" type="application/json">{"galleries":[]}</script>' +
  '<div id="gallery-root"><div>Shell</div></div>';
const sitemap = '<?xml version="1.0"?><urlset><url><loc>https://church.test/</loc></url></urlset>';

function jpeg(tag) {
  return Uint8Array.from([255, 216, 255, 225, 0, 8, 69, 120, 105, 102, 0, tag,
    255, 192, 0, 11, 8, 7, 208, 3, 232, 1, 1, 17, 0, 255, 217]);
}

function webp(width, height) {
  const little = n => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >> 24) & 255];
  const ascii = s => [...Buffer.from(s)];
  const body = [
    ...ascii('WEBPVP8X'), ...little(10), 8, 0, 0, 0, ...little(width - 1).slice(0, 3),
    ...little(height - 1).slice(0, 3), ...ascii('EXIF'), ...little(2), 7, 8,
  ];
  return Uint8Array.from([...ascii('RIFF'), ...little(body.length), ...body]);
}

async function fixture() {
  const bucket = r2Mock();
  const transforms = [];
  const cache = new Map();
  let cacheHits = 0;
  let failTransform = false;
  globalThis.caches = { default: {
    async match(key) {
      const hit = cache.get(key.url);
      if (hit) cacheHits++;
      return hit?.clone();
    },
    async put(key, response) { cache.set(key.url, response); },
  } };
  const env = {
    CMS: bucket, SESSION_SECRET: secret, BOARD_ALLOWED_EMAILS: editor,
    ASSETS: { async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === '/gallery/') return new Response(shell);
      if (pathname === '/sitemap.xml') return new Response(sitemap, { headers: { 'Content-Type': 'application/xml' } });
      return new Response(null, { status: 404 });
    } },
    IMAGES: { input(stream) {
      return {
        transform(options) {
          return { async output(output) {
            transforms.push({ options, output, input: new Uint8Array(await new Response(stream).arrayBuffer()) });
            if (failTransform && options.width === 1600) throw new Error('test transformer unavailable');
            return { response: () => new Response(webp(options.width / 2, options.height)) };
          } };
        },
      };
    } },
  };
  const cookie = '__Host-kerkraad=' + await signSession(editor, secret);
  const pending = [];
  const ctx = { waitUntil(promise) { pending.push(promise); } };
  async function call(method, path, body, { auth = false, from = origin } = {}) {
    const headers = new Headers();
    if (auth) headers.set('cookie', cookie);
    if (body !== undefined) headers.set('origin', from);
    if (body !== undefined && !(body instanceof Uint8Array)) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(body);
    }
    return worker.fetch(new Request(origin + path, { method, body, headers }), env, ctx);
  }
  const admin = (method, body, path = api) => call(method, path, body, { auth: true });
  const draft = {
    title: { af: 'Jeugsabbat', en: 'Youth Sabbath' }, date: '2026-11-28', cover: '', photos: [],
  };
  return { bucket, transforms, env, call, admin, draft, pending, cacheHits: () => cacheHits,
    fail: value => { failTransform = value; } };
}

const record = async response => {
  assert.equal(response.status, 200);
  return (await response.json()).gallery;
};

test('gallery pause blocks writes before body or storage, while reads and other routes still work', async () => {
  const f = await fixture();
  const created = await record(await f.admin('PUT', { rev: 0, draft: f.draft }));
  const uploaded = await record(await f.admin('POST', jpeg(1)));
  const edited = { ...uploaded.draft, photos: uploaded.draft.photos.map(photo => ({
    ...photo, alt: { af: 'Foto', en: 'Photo' },
  })) };
  const saved = await record(await f.admin('PUT', { rev: uploaded.rev, draft: edited }));
  await record(await f.admin('PATCH', { rev: saved.rev, action: 'publish' }));
  assert.equal(created.rev, 1);
  f.env.GALLERY_WRITES_PAUSED = 'on';
  assert.equal((await f.admin('GET', undefined, '/api/cms/galleries')).status, 200);
  assert.match(await (await f.call('GET', '/gallery/' + slug + '/')).text(), /Jeugsabbat/);
  assert.equal((await f.call('GET', '/media/gallery/' + slug + '/' + edited.cover + '/thumb.webp')).status, 200);
  assert.equal((await f.call('GET', '/api/cms/events', undefined, { auth: true })).status, 200);
  assert.equal((await f.call('PUT', api, {})).status, 401);
  assert.equal((await f.admin('DELETE', {})).status, 405);

  const before = f.bucket.keys().map(key => [key, f.bucket.bytes(key).slice()]);
  for (const method of ['PUT', 'PATCH', 'POST']) {
    const cookie = '__Host-kerkraad=' + await signSession(editor, secret);
    const request = new Request('https://alternate.example' + api, { method, headers: { cookie }, body: 'bad body' });
    request.arrayBuffer = () => { throw new Error('body accessed'); };
    const bucket = f.env.CMS;
    f.env.CMS = new Proxy(bucket, { get(target, key) {
      if (['get', 'head', 'list', 'put', 'delete'].includes(key)) throw new Error('bucket accessed');
      return target[key];
    } });
    const response = await worker.fetch(request, f.env, { waitUntil() {} });
    f.env.CMS = bucket;
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { ok: false, outcome: 'paused' });
  }
  assert.deepEqual(f.bucket.keys().map(key => [key, f.bucket.bytes(key)]), before);
  for (const value of [undefined, 'off']) {
    f.env.GALLERY_WRITES_PAUSED = value;
    assert.equal((await f.admin('PUT', { rev: saved.rev + 1, draft: edited })).status, 200);
    // Subsequent writes must use the revision returned by the previous save.
    saved.rev++;
  }
});

test('CMS upload, publish, draft changes and unpublish govern both HTML and cached pictures', async () => {
  const f = await fixture();
  assert.equal((await f.call('GET', api)).status, 401);
  assert.equal((await f.call('GET', '/api/cms/gallery-photo')).status, 401);
  assert.equal((await f.call('GET', '/gallery/' + slug + '/')).status, 404);
  assert.match(await (await f.call('GET', '/gallery/')).text(), /nog geen fotogalerye/);
  const initial = await record(await f.admin('PUT', { rev: 0, draft: f.draft }));
  assert.equal((await f.admin('PATCH', { rev: initial.rev, action: 'publish' })).status, 400);

  const original = jpeg(1);
  const uploaded = await record(await f.admin('POST', original));
  const repeated = await record(await f.admin('POST', original));
  assert.equal(repeated.rev, uploaded.rev);
  const id = uploaded.draft.cover;
  const first = '/media/gallery/' + slug + '/' + id + '/';
  assert.equal((await f.call('GET', first + 'thumb.webp')).status, 404);
  assert.equal((await f.call('GET', first + 'original')).status, 404);
  assert.equal((await f.admin('GET', undefined, '/api/cms/gallery-photo?slug=' + slug + '&id=' + id)).status, 200);
  assert.equal(f.transforms.length, 2);
  for (const transform of f.transforms) {
    assert.equal(transform.options.fit, 'scale-down');
    assert.equal(transform.output.format, 'image/webp');
    assert.deepEqual(transform.input, original);
  }
  assert.deepEqual(f.bucket.bytes('galleries/photos/' + slug + '/' + id + '/original'), original);

  const withSecond = await record(await f.admin('POST', jpeg(2)));
  const edited = {
    ...withSecond.draft,
    photos: withSecond.draft.photos.map(photo => ({
      ...photo, alt: { af: 'Sing saam', en: 'Singing together' }, caption: { af: '</script>', en: '' },
    })),
  };
  const saved = await record(await f.admin('PUT', { rev: withSecond.rev, draft: edited }));
  const published = await record(await f.admin('PATCH', { rev: saved.rev, action: 'publish' }));
  const audit = await (await f.admin('GET', undefined, '/api/cms/audit?limit=25')).json();
  assert.deepEqual(audit.items.map(item => item.action).sort(),
    ['gallery.create', 'gallery.publish', 'gallery.save']);
  assert.ok(audit.items.every(item => item.by === editor && item.target === '/gallery/' + slug + '/'));
  const detail = await (await f.call('GET', '/gallery/' + slug + '/')).text();
  assert.match(detail, /Jeugsabbat/);
  assert.match(detail, /href="[^"]+\/full\.webp"/);
  assert.match(detail, /alt="Sing saam"/);
  assert.match(detail, /canonical" href="https:\/\/church\.test\/gallery\/youth-sabbath\/"/);
  assert.doesNotMatch(detail, /<div>Shell/);
  assert.match(detail, /\\u003c\/script>/);
  assert.match(await (await f.call('GET', '/gallery/')).text(), /href="\/gallery\/youth-sabbath\/"/);
  const map = await (await f.call('GET', '/sitemap.xml')).text();
  assert.match(map, /<loc>https:\/\/church\.test\/gallery\/youth-sabbath\/<\/loc>/);

  const thumb = await f.call('GET', first + 'thumb.webp');
  assert.equal(thumb.headers.get('cache-control'), 'no-store');
  const thumbBytes = new Uint8Array(await thumb.arrayBuffer());
  assert.deepEqual(imageSize(thumbBytes, 'image/webp'), { width: 320, height: 640 });
  assert.equal(hasIdentifyingMetadata(thumbBytes, 'image/webp'), false);
  await Promise.all(f.pending);
  const head = await f.call('HEAD', first + 'thumb.webp');
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
  assert.equal(f.cacheHits(), 1);

  const remaining = edited.photos[1];
  const next = await record(await f.admin('PUT', {
    rev: published.rev,
    draft: { ...edited, cover: remaining.id, photos: [remaining] },
  }));
  assert.equal((await f.call('GET', first + 'thumb.webp')).status, 200, 'draft removal is private');
  const republished = await record(await f.admin('PATCH', { rev: next.rev, action: 'publish' }));
  assert.equal((await f.call('GET', first + 'thumb.webp')).status, 404, 'republish revokes cached photo');
  const second = '/media/gallery/' + slug + '/' + remaining.id + '/full.webp';
  assert.equal((await f.call('GET', second)).status, 200);
  await Promise.all(f.pending);
  await record(await f.admin('PATCH', { rev: republished.rev, action: 'unpublish' }));
  const traced = await (await f.admin('GET', undefined, '/api/cms/audit?limit=25')).json();
  assert.deepEqual(traced.items.map(item => item.action).sort(),
    ['gallery.create', 'gallery.publish', 'gallery.publish', 'gallery.save', 'gallery.save', 'gallery.unpublish']);
  assert.equal((await f.call('GET', second)).status, 404, 'unpublish revokes cached photo');
  assert.equal((await f.call('GET', '/gallery/' + slug + '/')).status, 404);
  assert.doesNotMatch(await (await f.call('GET', '/gallery/')).text(), /Jeugsabbat/);
  assert.doesNotMatch(await (await f.call('GET', '/sitemap.xml')).text(), /gallery\/youth-sabbath/);
});

test('deleting a published gallery removes its record, photos, page, list and sitemap entry', async () => {
  const f = await fixture();
  const created = await record(await f.admin('PUT', { rev: 0, draft: f.draft }));
  const uploaded = await record(await f.admin('POST', jpeg(1)));
  const draft = { ...uploaded.draft, photos: uploaded.draft.photos.map(photo => ({
    ...photo, alt: { af: 'Sing saam', en: 'Singing together' },
  })) };
  const saved = await record(await f.admin('PUT', { rev: uploaded.rev, draft }));
  const published = await record(await f.admin('PATCH', { rev: saved.rev, action: 'publish' }));
  const id = published.draft.photos[0].id;
  const photo = '/media/gallery/' + slug + '/' + id + '/full.webp';
  assert.equal((await f.call('GET', photo)).status, 200);
  await Promise.all(f.pending);
  assert.match(await (await f.call('GET', '/sitemap.xml')).text(), /gallery\/youth-sabbath/);

  const stale = await f.admin('PATCH', { rev: published.rev - 1, action: 'delete' });
  assert.equal(stale.status, 409, 'a stale rev never deletes');
  assert.equal((await stale.json()).outcome, 'conflict');

  assert.equal((await f.admin('PATCH', { rev: published.rev, action: 'delete' })).status, 200);
  assert.equal((await f.admin('GET')).status, 404);
  assert.equal(f.bucket.bytes('galleries/records/' + slug + '.json'), undefined);
  assert.deepEqual(f.bucket.keys().filter(key => key.startsWith('galleries/photos/')), []);
  assert.equal((await f.call('GET', '/gallery/' + slug + '/')).status, 404);
  assert.doesNotMatch(await (await f.call('GET', '/gallery/')).text(), /youth-sabbath/);
  assert.doesNotMatch(await (await f.call('GET', '/sitemap.xml')).text(), /gallery\/youth-sabbath/);
  assert.equal((await f.call('GET', photo)).status, 404, 'the cached photo is no longer served');
  const entry = (await (await f.admin('GET', undefined, '/api/cms/audit?limit=25')).json()).items
    .find(item => item.action === 'gallery.delete');
  assert.equal(entry.target, '/gallery/' + slug + '/');
  assert.equal(entry.by, editor);

  assert.equal((await f.admin('PATCH', { rev: 0, action: 'delete' })).status, 404, 'nothing left to delete');
  assert.equal((await record(await f.admin('PUT', { rev: 0, draft: f.draft }))).rev, created.rev, 'the slug is free again');
});

test('an R2 failure serves the built page or 503, never a 500', async () => {
  const f = await fixture();
  f.env.CMS = {
    async get() { throw new Error('r2 down'); },
    async list() { throw new Error('r2 down'); },
  };
  const list = await f.call('GET', '/gallery/');
  assert.equal(list.status, 200);
  assert.match(await list.text(), /<div>Shell/);
  assert.equal(list.headers.get('cache-control'), 'no-store');
  const detail = await f.call('GET', '/gallery/' + slug + '/');
  assert.equal(detail.status, 503);
  assert.equal(detail.headers.get('cache-control'), 'no-store');
});

test('Publish stays disabled until titles, date, cover and both alt texts are complete', () => {
  const photo = { id: 'a', width: 320, height: 640, alt: { af: 'Al', en: 'Alt' }, caption: { af: '', en: '' } };
  const draft = { title: { af: 'Titel', en: 'Title' }, date: '2026-11-29', cover: 'a', photos: [photo] };
  assert.equal(galleryPublishable(draft), true);
  assert.equal(galleryPublishable({ ...draft, photos: [{ ...photo, alt: { af: '', en: 'Alt' } }] }), false, 'empty af alt');
  assert.equal(galleryPublishable({ ...draft, photos: [{ ...photo, alt: { af: 'Al', en: ' ' } }] }), false, 'blank en alt');
  assert.equal(galleryPublishable({ ...draft, cover: 'b' }), false, 'cover not in photos');
  assert.equal(galleryPublishable({ ...draft, title: { af: ' ', en: 'Title' } }), false, 'empty title');
  assert.equal(galleryPublishable({ ...draft, date: '2026-02-31' }), false, 'impossible date');
});

test('invalid uploads, failed transforms, retries and conditional writes leave a consistent draft', async () => {
  const f = await fixture();
  const creating = () => f.admin('PUT', { rev: 0, draft: f.draft });
  assert.deepEqual((await Promise.all([creating(), creating()])).map(r => r.status).sort(), [200, 409]);
  assert.equal((await f.call('POST', api, jpeg(1), { auth: true, from: 'https://other.test' })).status, 403);
  assert.equal((await f.admin('POST', new Uint8Array([1, 2, 3]))).status, 415);
  assert.equal((await f.admin('POST', new Uint8Array(5 * 1024 * 1024 + 1))).status, 413);
  f.fail(true);
  assert.equal((await f.admin('POST', jpeg(1))).status, 502);
  assert.equal((await record(await f.admin('GET'))).draft.photos.length, 0);
  f.fail(false);
  const uploaded = await record(await f.admin('POST', jpeg(1)));
  const noAlt = await f.admin('PATCH', { rev: uploaded.rev, action: 'publish' });
  assert.equal(noAlt.status, 400, 'publish needs alt text in both languages');
  assert.equal((await noAlt.json()).outcome, 'publish-invalid');
  const update = () => f.admin('PUT', { rev: uploaded.rev, draft: uploaded.draft });
  assert.deepEqual((await Promise.all([update(), update()])).map(r => r.status).sort(), [200, 409]);
  const final = await record(await f.admin('GET'));
  assert.equal(final.draft.photos.length, 1);
  assert.equal(final.published, null);
});
