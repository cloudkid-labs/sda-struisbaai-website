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
const uploadApi = rev => api + '&rev=' + rev;
const recordKey = 'galleries/records/' + slug + '.json';
const assetKeys = bucket => bucket.keys().filter(key => !key.startsWith('galleries/records/') && !key.startsWith('audit/'));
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
    const streaming = body instanceof ReadableStream;
    if (body !== undefined && !streaming && !(body instanceof Uint8Array)) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(body);
    }
    return worker.fetch(new Request(origin + path, { method, body, headers, ...(streaming ? { duplex: 'half' } : {}) }), env, ctx);
  }
  const admin = (method, body, path = api) => call(method, path, body, { auth: true });
  const upload = (rev, bytes) => admin('POST', bytes, uploadApi(rev));
  const draft = {
    title: { af: 'Jeugsabbat', en: 'Youth Sabbath' }, date: '2026-11-28', cover: '', photos: [],
  };
  return { bucket, transforms, env, call, admin, upload, draft, pending, cacheHits: () => cacheHits,
    fail: value => { failTransform = value; } };
}

const record = async response => {
  assert.equal(response.status, 200);
  return (await response.json()).gallery;
};

test('gallery pause blocks writes before body or storage, while reads and other routes still work', async () => {
  const f = await fixture();
  const created = await record(await f.admin('PUT', { rev: 0, draft: f.draft }));
  const uploaded = await record(await f.upload(created.rev, jpeg(1)));
  const edited = { ...uploaded.draft, photos: uploaded.draft.photos.map(photo => ({
    ...photo, alt: { af: 'Foto', en: 'Photo' },
  })) };
  const saved = await record(await f.admin('PUT', { rev: uploaded.rev, draft: edited }));
  const published = await record(await f.admin('PATCH', { rev: saved.rev, action: 'publish' }));
  assert.equal(created.rev, 1);
  f.env.GALLERY_WRITES_PAUSED = 'on';
  assert.equal((await f.admin('GET', undefined, '/api/cms/galleries')).status, 200);
  assert.match(await (await f.call('GET', '/gallery/' + slug + '/')).text(), /Jeugsabbat/);
  assert.equal((await f.call('GET', '/media/gallery/' + slug + '/' + edited.cover + '/thumb.webp')).status, 200);
  assert.equal((await f.call('GET', '/api/cms/events', undefined, { auth: true })).status, 200);
  assert.equal((await f.call('PUT', api, {})).status, 401);
  assert.equal((await f.admin('DELETE', {})).status, 405);

  const before = f.bucket.keys().map(key => [key, f.bucket.bytes(key).slice()]);
  const transformCount = f.transforms.length;
  const host = 'https://alternate.example';
  const cookie = '__Host-kerkraad=' + await signSession(editor, secret);
  let reads = 0;
  for (const [method, path, payload] of [
    ['PUT', api, { rev: published.rev, draft: edited }],
    ['PATCH', api, { rev: published.rev, action: 'publish' }],
    ['PATCH', api, { rev: published.rev, action: 'unpublish' }],
    ['PATCH', api, { rev: published.rev, action: 'delete' }],
    ['POST', uploadApi(published.rev), jpeg(2)],
  ]) {
    const body = new ReadableStream({
      pull(controller) {
        reads++;
        controller.enqueue(method === 'POST' ? payload : new TextEncoder().encode(JSON.stringify(payload)));
        controller.close();
      },
    }, { highWaterMark: 0 });
    const headers = { cookie, origin: host };
    if (method !== 'POST') headers['content-type'] = 'application/json';
    const request = new Request(host + path, { method, headers, body, duplex: 'half' });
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
  assert.equal(reads, 0);
  assert.equal(f.transforms.length, transformCount);
  assert.deepEqual(f.bucket.keys().map(key => [key, f.bucket.bytes(key)]), before);
  let { rev } = published;
  for (const value of [undefined, 'off']) {
    f.env.GALLERY_WRITES_PAUSED = value;
    ({ rev } = await record(await f.admin('PUT', { rev, draft: edited })));
  }
});

function pauseNext(object, method, matches, { after = false } = {}) {
  const original = object[method];
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  object[method] = async (...args) => {
    if (!matches(...args)) return original(...args);
    object[method] = original;
    const result = after ? await original(...args) : undefined;
    entered.resolve();
    await resume.promise;
    return after ? result : original(...args);
  };
  return { entered: entered.promise, release: resume.resolve };
}

const remove = (f, rev) => f.admin('PATCH', { rev, action: 'delete' });
const create = f => f.admin('PUT', { rev: 0, draft: f.draft });
const deleteAudits = async f => (await (await f.admin('GET', undefined, '/api/cms/audit?limit=25')).json()).items
  .filter(item => item.action === 'gallery.delete');

async function publishUpload(f, uploaded) {
  const draft = { ...uploaded.draft, photos: uploaded.draft.photos.map(photo => ({
    ...photo, alt: { af: 'Sing saam', en: 'Singing together' },
  })) };
  const saved = await record(await f.admin('PUT', { rev: uploaded.rev, draft }));
  return record(await f.admin('PATCH', { rev: saved.rev, action: 'publish' }));
}

test('CMS upload, publish, draft changes and unpublish govern both HTML and cached pictures', async () => {
  const f = await fixture();
  assert.equal((await f.call('GET', api)).status, 401);
  assert.equal((await f.call('GET', '/api/cms/gallery-photo')).status, 401);
  assert.equal((await f.call('GET', '/gallery/' + slug + '/')).status, 404);
  assert.match(await (await f.call('GET', '/gallery/')).text(), /nog geen fotogalerye/);
  const initial = await record(await f.admin('PUT', { rev: 0, draft: f.draft }));
  assert.equal(Object.hasOwn(initial, 'generation'), false);
  assert.equal((await f.admin('PATCH', { rev: initial.rev, action: 'publish' })).status, 400);

  const original = jpeg(1);
  const uploaded = await record(await f.upload(initial.rev, original));
  const repeated = await record(await f.upload(uploaded.rev, original));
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
  assert.deepEqual(f.bucket.bytes('galleries/photos-v2/' + slug + '/' + initial.rev + '/' + id + '/original'), original);

  const withSecond = await record(await f.upload(repeated.rev, jpeg(2)));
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
  const index = await (await f.call('GET', '/gallery/')).text();
  assert.match(index, /href="\/gallery\/youth-sabbath\/"/);
  assert.match(index, /class="sda-gallery-album-grid"/);
  assert.doesNotMatch(index, /class="sda-gallery-track"/);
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

test('delete persists only a private tombstone and recreation rejects a stale editor rev', async () => {
  const f = await fixture();
  assert.equal((await remove(f, 0)).status, 404);
  const created = await record(await create(f));
  const uploaded = await record(await f.upload(created.rev, jpeg(1)));
  const published = await publishUpload(f, uploaded);
  const id = published.draft.photos[0].id;
  const photo = '/media/gallery/' + slug + '/' + id + '/full.webp';
  assert.equal((await f.call('GET', photo)).status, 200);
  await Promise.all(f.pending);
  assert.match(await (await f.call('GET', '/sitemap.xml')).text(), /gallery\/youth-sabbath/);

  const stale = await f.admin('PATCH', { rev: published.rev - 1, action: 'delete' });
  assert.equal(stale.status, 409, 'a stale rev never deletes');
  assert.equal((await stale.json()).outcome, 'conflict');

  const deleted = await remove(f, published.rev);
  assert.equal(deleted.status, 200);
  assert.equal(deleted.headers.get('cache-control'), 'no-store');
  assert.equal((await f.admin('GET')).status, 404);
  assert.deepEqual((await (await f.admin('GET', undefined, '/api/cms/galleries')).json()).slugs, []);
  assert.equal((await f.admin('GET', undefined, '/api/cms/gallery-photo?slug=' + slug + '&id=' + id)).status, 404);
  const tombstone = await f.bucket.get(recordKey);
  assert.deepEqual(await tombstone.json(), { slug, rev: published.rev + 1, deleted: true });
  assert.equal(tombstone.customMetadata.live, undefined);
  assert.deepEqual(assetKeys(f.bucket), []);
  assert.equal((await f.call('GET', '/gallery/' + slug + '/')).status, 404);
  assert.doesNotMatch(await (await f.call('GET', '/gallery/')).text(), /youth-sabbath/);
  assert.doesNotMatch(await (await f.call('GET', '/sitemap.xml')).text(), /gallery\/youth-sabbath/);
  assert.equal((await f.call('GET', photo)).status, 404, 'the cached photo is no longer served');
  const [entry] = await deleteAudits(f);
  assert.equal(entry.target, '/gallery/' + slug + '/');
  assert.equal(entry.by, editor);

  assert.equal((await remove(f, 0)).status, 404, 'nothing left to delete');
  assert.equal((await remove(f, published.rev)).status, 409, 'the old delete is stale');
  assert.equal((await deleteAudits(f)).length, 1);
  const gate = pauseNext(f.bucket, 'get', key => key === recordKey, { after: true });
  const firstCreator = create(f);
  await gate.entered;
  const replacement = await record(await create(f));
  gate.release();
  assert.equal((await firstCreator).status, 409, 'only one creator can replace the tombstone');
  assert.ok(replacement.rev > published.rev);
  const staleSave = await f.admin('PUT', { rev: created.rev, draft: f.draft });
  assert.equal(staleSave.status, 409, 'an old rev 1 must never match the replacement');
  assert.deepEqual(await record(await f.admin('GET')), replacement);
});

test('delete losing the ETag race leaves the winning save and photos intact and emits no delete audit', async () => {
  const f = await fixture();
  const created = await record(await create(f));
  const uploaded = await record(await f.upload(created.rev, jpeg(1)));
  const photos = assetKeys(f.bucket);
  const gate = pauseNext(f.bucket, 'get', key => key === recordKey, { after: true });
  const deleting = remove(f, uploaded.rev);
  await gate.entered;
  const updated = await record(await f.admin('PUT', {
    rev: uploaded.rev,
    draft: { ...uploaded.draft, title: { af: 'Anders', en: 'Changed' } },
  }));
  gate.release();
  const lost = await deleting;
  assert.equal(lost.status, 409);
  assert.equal((await lost.json()).outcome, 'conflict');
  assert.deepEqual(await record(await f.admin('GET')), updated);
  assert.deepEqual(assetKeys(f.bucket), photos);
  assert.deepEqual(await deleteAudits(f), []);
});

for (const mode of ['legacy flat assets', 'generated assets']) {
  test(`paused paginated cleanup of ${mode} cannot touch a recreated slug or share its cache`, async () => {
    const f = await fixture();
    const legacyPrefix = 'galleries/photos/' + slug + '/';
    let rev;
    if (mode === 'legacy flat assets') {
      const id = 'a'.repeat(64);
      const draft = { ...f.draft, cover: id, photos: [{
        id, width: 1, height: 1, alt: { af: 'Oud', en: 'Old' }, caption: { af: '', en: '' },
      }] };
      rev = 3;
      await f.bucket.put(recordKey, JSON.stringify({ slug, rev, draft, published: draft }));
      await f.bucket.put(legacyPrefix + id + '/full.webp', webp(1, 1));
      assert.equal((await f.call('GET', '/media/gallery/' + slug + '/' + id + '/full.webp')).status, 200);
    } else {
      rev = (await record(await create(f))).rev;
    }
    const oldUpload = await record(await f.upload(rev, jpeg(1)));
    const id = oldUpload.draft.photos.at(-1).id;
    const old = await publishUpload(f, oldUpload);
    const oldAssets = assetKeys(f.bucket);
    const photoUrl = '/media/gallery/' + slug + '/' + id + '/full.webp';
    if (mode === 'legacy flat assets') assert.ok(oldAssets.every(key => key.startsWith(legacyPrefix)));
    assert.ok(oldAssets.length > 2);
    assert.equal((await f.call('GET', photoUrl)).status, 200);
    await Promise.all(f.pending);

    const list = f.bucket.list;
    f.bucket.list = options => list({ ...options, limit: options.prefix.startsWith('galleries/photos') ? 2 : options.limit });
    const gate = pauseNext(f.bucket, 'delete', keys => [keys].flat().some(key => oldAssets.includes(key)));
    const deleting = remove(f, old.rev);
    await gate.entered;
    const recreated = await record(await create(f));
    const uploaded = await record(await f.upload(recreated.rev, jpeg(1)));
    assert.equal(uploaded.draft.cover, id);
    await publishUpload(f, uploaded);
    gate.release();
    assert.equal((await deleting).status, 200);
    const remaining = assetKeys(f.bucket);
    assert.equal(remaining.length, 3);
    assert.ok(remaining.every(key => !oldAssets.includes(key)), 'all old pages were cleaned');
    assert.equal((await f.call('GET', photoUrl)).status, 200);
    assert.equal(f.cacheHits(), 0, 'same public URL does not reuse cached bytes from the old incarnation');
  });
}

test('a late upload retries only within its original incarnation and cleans known-dead writes', async () => {
  const f = await fixture();
  const original = await record(await create(f));
  const gate = pauseNext(f.bucket, 'put', key => key.endsWith('/original'));
  const uploading = f.upload(original.rev, jpeg(1));
  await gate.entered;
  assert.equal((await remove(f, original.rev)).status, 200);
  const recreated = await record(await create(f));
  const replacement = await record(await f.upload(recreated.rev, jpeg(1)));
  const expectedAssets = assetKeys(f.bucket);
  gate.release();
  assert.equal((await uploading).status, 409, 'even a duplicate in the replacement must conflict');
  assert.deepEqual(await record(await f.admin('GET')), replacement);
  assert.deepEqual(assetKeys(f.bucket), expectedAssets);
});

test('a duplicate upload cannot return a stale gallery after delete/recreate', async () => {
  const f = await fixture();
  const created = await record(await create(f));
  const uploaded = await record(await f.upload(created.rev, jpeg(1)));
  const gate = pauseNext(f.bucket, 'get', key => key === recordKey, { after: true });
  const duplicate = f.upload(uploaded.rev, jpeg(1));
  await gate.entered;
  assert.equal((await remove(f, uploaded.rev)).status, 200);
  const replacement = await record(await create(f));
  gate.release();
  assert.equal((await duplicate).status, 409);
  assert.deepEqual(await record(await f.admin('GET')), replacement);
  assert.deepEqual(assetKeys(f.bucket), []);
});

test('an upload merges with a winning edit within the same incarnation', async () => {
  const f = await fixture();
  const created = await record(await create(f));
  const gate = pauseNext(f.bucket, 'put', key => key.endsWith('/original'));
  const uploading = f.upload(created.rev, jpeg(1));
  await gate.entered;
  const edit = await record(await f.admin('PUT', {
    rev: created.rev,
    draft: { ...created.draft, title: { af: 'Anders', en: 'Changed' } },
  }));
  gate.release();
  const merged = await record(await uploading);
  assert.deepEqual(merged.draft.title, edit.draft.title);
  assert.equal(merged.rev, edit.rev + 1);
  assert.equal(merged.draft.photos.length, 1);
  assert.equal(assetKeys(f.bucket).length, 3);
});

test('photo cleanup failure leaves only unreachable bytes and does not suppress delete audit', async () => {
  const f = await fixture();
  const created = await record(await create(f));
  const published = await publishUpload(f, await record(await f.upload(created.rev, jpeg(1))));
  f.bucket.delete = async () => { throw new Error('test cleanup unavailable'); };
  assert.equal((await remove(f, published.rev)).status, 200);
  assert.equal((await f.call('GET', '/media/gallery/' + slug + '/' + published.draft.cover + '/full.webp')).status, 404);
  assert.equal((await deleteAudits(f)).length, 1);
  assert.equal(assetKeys(f.bucket).length, 3);
});

test('upload admission rejects missing, malformed and old-incarnation revisions without reading the body', async () => {
  const f = await fixture();
  let reads = 0;
  const post = path => f.admin('POST', new ReadableStream({
    pull(controller) {
      reads++;
      controller.enqueue(jpeg(1));
      controller.close();
    },
  }, { highWaterMark: 0 }), path);
  assert.equal((await post(api)).status, 404);
  const old = await record(await create(f));
  assert.equal((await remove(f, old.rev)).status, 200);
  assert.equal((await post(uploadApi(old.rev))).status, 404);
  const replacement = await record(await create(f));

  for (const path of [api, uploadApi(0), uploadApi('1.5'), uploadApi('1e0'), uploadApi('9007199254740992'),
    uploadApi(replacement.rev) + '&rev=' + replacement.rev]) {
    const invalid = await post(path);
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).outcome, 'upload-rev');
    assert.equal(invalid.headers.get('cache-control'), 'no-store');
  }
  const stale = await post(uploadApi(old.rev));
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).outcome, 'conflict');
  assert.equal(reads, 0);
  assert.equal(f.transforms.length, 0);
  assert.deepEqual(assetKeys(f.bucket), []);
  assert.deepEqual(await record(await f.admin('GET')), replacement);
});

test('sequential uploads must send the latest revision returned by the previous file', async () => {
  const f = await fixture();
  const saved = await record(await create(f));
  const first = await record(await f.upload(saved.rev, jpeg(1)));
  assert.equal((await f.upload(saved.rev, jpeg(2))).status, 409);
  assert.equal(f.transforms.length, 2);
  const second = await record(await f.upload(first.rev, jpeg(2)));
  assert.equal(second.rev, first.rev + 1);
  assert.equal(second.draft.photos.length, 2);
});

for (const [mode, invariant] of [
  ['retired', 'cleans late dead keys without touching the replacement'],
  ['live', 'keeps a live concurrent duplicate intact'],
  ['unknown', 'keeps a concurrent duplicate intact if retirement cannot be checked'],
]) {
  test(`a partial asset failure ${invariant}`, async () => {
    const f = await fixture();
    const old = await record(await create(f));
    const gate = pauseNext(f.bucket, 'put', key => key.endsWith('/original'));
    const uploading = f.upload(old.rev, jpeg(1));
    await gate.entered;
    let current = old;
    if (mode === 'retired') {
      assert.equal((await remove(f, old.rev)).status, 200);
      current = await record(await create(f));
    }
    const winner = await record(await f.upload(current.rev, jpeg(1)));
    const winnerKeys = assetKeys(f.bucket);
    const cleanup = [];
    const removeAssets = f.bucket.delete;
    f.bucket.delete = async keys => {
      cleanup.push(keys.map(key => key.split('/').at(-1)));
      await removeAssets(keys);
    };
    const put = f.bucket.put;
    f.bucket.put = async (key, ...args) => {
      if (key.endsWith('/thumb.webp')) {
        if (mode === 'unknown') {
          const get = f.bucket.get;
          f.bucket.get = async () => {
            f.bucket.get = get;
            throw new Error('test retirement read unavailable');
          };
        }
        throw new Error('test thumb write unavailable');
      }
      return put(key, ...args);
    };
    gate.release();
    assert.equal((await uploading).status, mode === 'retired' ? 409 : 502);
    assert.deepEqual(cleanup, mode === 'retired' ? [['original', 'thumb.webp']] : []);
    assert.deepEqual(assetKeys(f.bucket), winnerKeys);
    assert.deepEqual(await record(await f.admin('GET')), winner);
  });
}

for (const [failure, confirmed] of [['record PUT', true], ['retry read', true], ['retry read', false]]) {
  test(`upload ${confirmed ? 'cleans retired assets and conflicts' : 'returns 503 without cleanup if retirement is unknown'} when the ${failure} throws`, async () => {
    const f = await fixture();
    const old = await record(await create(f));
    const gate = pauseNext(f.bucket, 'put', key => key.endsWith('/original'));
    const uploading = f.upload(old.rev, jpeg(1));
    await gate.entered;
    assert.equal((await remove(f, old.rev)).status, 200);
    const recreated = await record(await create(f));
    const successor = await record(await f.upload(recreated.rev, jpeg(1)));
    const expectedKeys = assetKeys(f.bucket);
    const method = failure === 'record PUT' ? 'put' : 'get';
    const original = f.bucket[method];
    let faults = confirmed ? 1 : 2;
    f.bucket[method] = async (key, ...args) => {
      if (key !== recordKey) return original(key, ...args);
      if (--faults === 0) f.bucket[method] = original;
      throw new Error('test ' + failure + ' unavailable');
    };
    gate.release();
    const failed = await uploading;
    assert.equal(failed.status, confirmed ? 409 : 503);
    assert.equal((await failed.json()).outcome, confirmed ? 'conflict' : 'storage-unavailable');
    assert.equal(failed.headers.get('cache-control'), 'no-store');
    const keys = assetKeys(f.bucket);
    assert.deepEqual(keys.filter(key => !expectedKeys.includes(key)).map(key => key.split('/').at(-1)),
      confirmed ? [] : ['full.webp', 'original', 'thumb.webp']);
    assert.ok(expectedKeys.every(key => keys.includes(key)));
    assert.deepEqual(await record(await f.admin('GET')), successor);
  });
}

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

test('Publish requires titles, date and cover, not photo text', () => {
  const photo = { id: 'a', width: 320, height: 640, alt: { af: 'Al', en: 'Alt' }, caption: { af: '', en: '' } };
  const draft = { title: { af: 'Titel', en: 'Title' }, date: '2026-11-29', cover: 'a', photos: [photo] };
  assert.equal(galleryPublishable(draft), true);
  assert.equal(galleryPublishable({ ...draft, photos: [{ ...photo, alt: { af: '', en: 'Alt' } }] }), true, 'empty af alt');
  assert.equal(galleryPublishable({ ...draft, photos: [{ ...photo, alt: { af: 'Al', en: ' ' } }] }), true, 'blank en alt');
  assert.equal(galleryPublishable({ ...draft, cover: 'b' }), false, 'cover not in photos');
  assert.equal(galleryPublishable({ ...draft, title: { af: ' ', en: 'Title' } }), false, 'empty title');
  assert.equal(galleryPublishable({ ...draft, date: '2026-02-31' }), false, 'impossible date');
});

test('invalid uploads, failed transforms, retries and conditional writes leave a consistent draft', async () => {
  const f = await fixture();
  const creating = () => f.admin('PUT', { rev: 0, draft: f.draft });
  assert.deepEqual((await Promise.all([creating(), creating()])).map(r => r.status).sort(), [200, 409]);
  const { rev } = await record(await f.admin('GET'));
  assert.equal((await f.call('POST', uploadApi(rev), jpeg(1), { auth: true, from: 'https://other.test' })).status, 403);
  assert.equal((await f.upload(rev, new Uint8Array([1, 2, 3]))).status, 415);
  assert.equal((await f.upload(rev, new Uint8Array(5 * 1024 * 1024 + 1))).status, 413);
  f.fail(true);
  assert.equal((await f.upload(rev, jpeg(1))).status, 502);
  assert.equal((await record(await f.admin('GET'))).draft.photos.length, 0);
  f.fail(false);
  const uploaded = await record(await f.upload(rev, jpeg(1)));
  const update = () => f.admin('PUT', { rev: uploaded.rev, draft: uploaded.draft });
  assert.deepEqual((await Promise.all([update(), update()])).map(r => r.status).sort(), [200, 409]);
  const final = await record(await f.admin('GET'));
  assert.equal(final.draft.photos.length, 1);
  assert.equal(final.published, null);

  const { id } = final.draft.photos[0];
  const saved = await record(await f.admin('PUT', {
    rev: final.rev, draft: { ...final.draft, photos: [{ id }] },
  }));
  const published = await record(await f.admin('PATCH', { rev: saved.rev, action: 'publish' }));
  assert.deepEqual(published.published.photos[0].alt, { af: '', en: '' });
  assert.deepEqual(published.published.photos[0].caption, { af: '', en: '' });
  const page = await f.call('GET', '/gallery/' + slug + '/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /alt=""/);
});

function sampleMp4(seconds = 1) {
  const box = (kind, ...payloads) => {
    const payload = Buffer.concat(payloads);
    const header = Buffer.alloc(8);
    header.writeUInt32BE(8 + payload.length);
    header.write(kind, 4);
    return Buffer.concat([header, payload]);
  };
  const mvhd = Buffer.alloc(20);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(seconds * 1000, 16);
  const handler = Buffer.alloc(12);
  handler.write('vide', 8);
  return box('file',
    box('ftyp', Buffer.from('isom\0\0\0\0isom')),
    box('moov', box('mvhd', mvhd), box('trak', box('mdia', box('hdlr', handler)))),
    box('mdat', Buffer.from([1, 2, 3, 4])),
  ).subarray(8);
}

test('video upload validates editor, origin, duration and streamed size; clips use the transformed bytes', async () => {
  const f = await fixture();
  const initial = await record(await f.admin('PUT', { rev: 0, draft: f.draft }));
  const withPhoto = await record(await f.upload(initial.rev, jpeg(1)));
  const endpoint = uploadApi(withPhoto.rev) + '&kind=video';
  const video = sampleMp4(2);
  const optimized = sampleMp4(1);
  let calls = 0;
  assert.equal((await f.admin('POST', video, endpoint)).status, 503);
  f.env.MEDIA = { input(bytes) {
    calls++;
    return { transform(options) {
      assert.deepEqual(options, { width: 960, height: 540, fit: 'scale-down' });
      return { output(opts) {
        assert.deepEqual(opts, { mode: 'video', time: '0s', duration: '60s' });
        return { async response() {
          assert.deepEqual(Buffer.from(await new Response(bytes).arrayBuffer()), video);
          return new Response(optimized, { headers: { 'Content-Type': 'video/mp4' } });
        } };
      } };
    } };
  } };

  assert.equal((await f.call('POST', endpoint, video)).status, 401);
  assert.equal((await f.call('POST', endpoint, video, { auth: true, from: 'https://other.test' })).status, 403);
  assert.equal((await f.admin('POST', jpeg(1), endpoint)).status, 415);
  assert.equal((await f.admin('POST', video.subarray(0, 20), endpoint)).status, 415);
  assert.equal((await f.admin('POST', sampleMp4(181), endpoint)).status, 400);
  const large = new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(1024 * 1024)); } });
  assert.equal((await f.admin('POST', large, endpoint)).status, 413);
  assert.equal(calls, 0);

  const withClip = await record(await f.admin('POST', video, endpoint));
  assert.equal(calls, 1);
  assert.deepEqual(withClip.draft.photos, withPhoto.draft.photos);
  const [{ id }] = withClip.draft.videos;
  const publicClip = '/media/gallery/' + slug + '/' + id + '/clip.mp4';
  const draftClip = '/api/cms/gallery-video?slug=' + slug + '&id=' + id;
  assert.equal((await f.call('GET', publicClip)).status, 404);
  assert.equal((await f.call('GET', draftClip)).status, 401);
  const preview = await f.admin('GET', undefined, draftClip);
  assert.equal(preview.status, 200);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), optimized);

  const videoCaption = { af: 'Welkom', en: 'Welcome' };
  const edited = await record(await f.admin('PUT', {
    rev: withClip.rev, draft: { ...withClip.draft, videos: [{ id, caption: videoCaption }] },
  }));
  const published = await publishUpload(f, edited);
  const page = await (await f.call('GET', '/gallery/' + slug + '/')).text();
  assert.match(page, /<video[^>]+controls=""[^>]+preload="none"/);
  assert.match(page, /poster="[^"]+thumb\.webp"/);
  assert.match(page, /<source src="[^"]+clip\.mp4" type="video\/mp4"/);
  assert.doesNotMatch(page, /autoplay=/);
  assert.match(page, /<figcaption[^>]*>Welkom<\/figcaption>/);

  function ranged(range, method = 'GET', ifRange) {
    return worker.fetch(new Request(origin + publicClip, {
      method, headers: { Range: range, ...(ifRange && { 'If-Range': ifRange }) },
    }), f.env, { waitUntil() {} });
  }
  const full = await f.call('GET', publicClip);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('Content-Type'), 'video/mp4');
  assert.equal(full.headers.get('Cache-Control'), 'no-store');
  assert.equal(full.headers.get('Accept-Ranges'), 'bytes');
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), optimized);
  const partial = await ranged('bytes=2-8');
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('Content-Range'), 'bytes 2-8/' + optimized.length);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), optimized.subarray(2, 9));
  assert.deepEqual(Buffer.from(await (await ranged('bytes=-3')).arrayBuffer()), optimized.subarray(-3));
  assert.deepEqual(Buffer.from(await (await ranged('bytes=2-')).arrayBuffer()), optimized.subarray(2));
  assert.equal((await ranged('bytes=99999-')).status, 416);
  assert.equal((await ranged('bytes=1-2', 'GET', '"stale"')).status, 200);
  const head = await ranged('bytes=1-2', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Content-Length'), String(optimized.length));
  assert.equal(await head.text(), '');

  const removed = await record(await f.admin('PUT', { rev: published.rev, draft: { ...published.draft, videos: [] } }));
  assert.equal((await ranged('bytes=0-')).status, 206);
  assert.equal((await f.admin('GET', undefined, draftClip)).status, 404);
  assert.equal(f.bucket.keys().some(key => key.startsWith('galleries/videos/')), true);
  const unpublished = await record(await f.admin('PATCH', { rev: removed.rev, action: 'unpublish' }));
  assert.equal(f.bucket.keys().some(key => key.startsWith('galleries/videos/')), false);
  assert.equal((await ranged('bytes=0-')).status, 404);
  assert.equal((await f.admin('PATCH', { rev: unpublished.rev, action: 'delete' })).status, 200);
  assert.equal(f.bucket.keys().some(key => key.startsWith('galleries/videos/')), false);
});

test('three-minute clips store and serve three ordered parts, with complete rollback', async () => {
  const f = await fixture();
  const initial = await record(await f.admin('PUT', { rev: 0, draft: f.draft }));
  const withPhoto = await record(await f.upload(initial.rev, jpeg(1)));
  const endpoint = uploadApi(withPhoto.rev) + '&kind=video';
  const offsets = [];
  let failSecond = true;
  f.env.MEDIA = { input() {
    return { transform() { return { output({ time, duration }) {
      assert.equal(duration, '60s');
      offsets.push(time);
      return { async response() {
        if (time === '60s' && failSecond) return new Response(null, { status: 502 });
        return new Response(sampleMp4(1), { headers: { 'Content-Type': 'video/mp4' } });
      } };
    } }; } };
  } };

  assert.equal((await f.admin('POST', sampleMp4(180), endpoint)).status, 502);
  assert.deepEqual(offsets, ['0s', '60s']);
  assert.equal(f.bucket.keys().some(key => key.startsWith('galleries/videos/')), false);
  assert.equal((await record(await f.admin('GET'))).draft.videos, undefined);
  failSecond = false;
  offsets.length = 0;

  const withClip = await record(await f.admin('POST', sampleMp4(180), endpoint));
  assert.deepEqual(offsets, ['0s', '60s', '120s']);
  const [{ id, parts }] = withClip.draft.videos;
  assert.equal(parts, 3);
  assert.equal(f.bucket.keys().filter(key => key.startsWith('galleries/videos/')).length, 3);
  const part = i => '/media/gallery/' + slug + '/' + id + (i === 1 ? '/clip.mp4' : '/clip-' + i + '.mp4');
  const draftPart = i => '/api/cms/gallery-video?slug=' + slug + '&id=' + id + '&part=' + i;
  for (const i of [1, 2, 3]) {
    assert.equal((await f.call('GET', part(i))).status, 404);
    assert.equal((await f.call('GET', draftPart(i))).status, 401);
    assert.equal((await f.admin('GET', undefined, draftPart(i))).status, 200);
  }
  assert.equal((await f.admin('GET', undefined, draftPart(4))).status, 404);
  // The editor cannot change the authoritative number of stored parts.
  const saved = await record(await f.admin('PUT', {
    rev: withClip.rev, draft: { ...withClip.draft, videos: [{ id, parts: 99 }] },
  }));
  assert.equal(saved.draft.videos[0].parts, 3);

  const published = await publishUpload(f, saved);
  assert.equal(published.published.videos[0].parts, 3);
  for (const i of [1, 2, 3]) {
    const response = await f.call('GET', part(i));
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), sampleMp4(1));
  }

  const removed = await record(await f.admin('PUT', { rev: published.rev, draft: { ...published.draft, videos: [] } }));
  assert.equal((await f.call('GET', part(3))).status, 200);
  await record(await f.admin('PATCH', { rev: removed.rev, action: 'unpublish' }));
  assert.equal((await f.call('GET', part(3))).status, 404);
  assert.equal(f.bucket.keys().filter(key => key.startsWith('galleries/videos/')).length, 0);
});
