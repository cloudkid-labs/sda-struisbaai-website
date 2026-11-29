import { imageSize, sniffImage, stripImageMetadata } from '../lib/cms/imageMeta';
import { audit } from './cmsStore';
import { MAX_UPLOAD_BYTES } from './cmsMedia';
import { isValidSlug, isIsoDate } from '../lib/cms/validate';
import {
  emptyGalleryText, galleryPhotoUrl,
  type DraftPhoto, type GalleryDraft, type GalleryRecord, type GallerySummary, type GalleryText,
} from '../lib/gallery';

export type GalleryEnv = { CMS?: R2Bucket; IMAGES?: ImagesBinding };

const RECORD_PREFIX = 'galleries/records/';
const SIZES = { thumb: 640, full: 1600 } as const;
const NO_STORE = { 'Cache-Control': 'no-store' };
type Slot = keyof typeof SIZES;
type Stored = { record: GalleryRecord; etag: string };

const recordKey = (slug: string) => RECORD_PREFIX + slug + '.json';
const assetKey = (slug: string, id: string, file: string) => 'galleries/photos/' + slug + '/' + id + '/' + file;
const validSlug = isValidSlug;

function json(body: object, status = 200) {
  return Response.json(body, { status, headers: NO_STORE });
}

async function readRecord(bucket: R2Bucket, slug: string): Promise<Stored | null> {
  const object = await bucket.get(recordKey(slug));
  return object ? { record: await object.json<GalleryRecord>(), etag: object.etag } : null;
}

async function writeRecord(bucket: R2Bucket, record: GalleryRecord, current: Stored | null) {
  const live = record.published;
  return bucket.put(recordKey(record.slug), JSON.stringify(record), {
    onlyIf: current ? { etagMatches: current.etag } : { etagDoesNotMatch: '*' },
    customMetadata: live ? { live: JSON.stringify({ title: live.title, date: live.date, cover: live.cover }) } : {},
  });
}

async function galleryObjects(bucket: R2Bucket) {
  const objects: R2Object[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: RECORD_PREFIX, include: ['customMetadata'], cursor });
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return objects;
}

const slugOf = (object: R2Object) => object.key.slice(RECORD_PREFIX.length, -'.json'.length);

async function deletePhotos(bucket: R2Bucket, slug: string) {
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: 'galleries/photos/' + slug + '/', cursor });
    await Promise.all(page.objects.map(object => bucket.delete(object.key)));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

export async function publicGalleryList(bucket?: R2Bucket): Promise<GallerySummary[]> {
  if (!bucket) return [];
  return (await galleryObjects(bucket))
    .filter(object => object.customMetadata?.live)
    .map(object => ({ slug: slugOf(object), ...JSON.parse(object.customMetadata!.live) } as GallerySummary))
    .sort((a, b) => b.date.localeCompare(a.date) || a.slug.localeCompare(b.slug));
}

export async function publishedGallery(bucket: R2Bucket | undefined, slug: string) {
  return bucket && validSlug(slug) ? (await readRecord(bucket, slug))?.record.published ?? null : null;
}

function localized(input: unknown, max: number): GalleryText | null {
  if (!input || typeof input !== 'object') return null;
  const { af, en } = input as Partial<GalleryText>;
  if (typeof af !== 'string' || typeof en !== 'string' || af.length > max || en.length > max) return null;
  return { af: af.trim(), en: en.trim() };
}

function parseDraft(body: Record<string, unknown>, current: GalleryDraft | undefined): GalleryDraft | null {
  const title = localized(body.title, 120);
  const { date, cover, photos } = body;
  if (!title || !title.af || !title.en || !isIsoDate(date) ||
      typeof cover !== 'string' || !Array.isArray(photos) || photos.length > 200) return null;

  const available = new Map(current?.photos.map(photo => [photo.id, photo]));
  const ordered: DraftPhoto[] = [];
  for (const photo of photos) {
    if (!photo || typeof photo !== 'object') return null;
    const original = available.get(photo.id);
    const alt = localized(photo.alt, 240);
    const caption = localized(photo.caption, 400);
    if (!original || !alt || !caption) return null;
    available.delete(photo.id);
    ordered.push({ ...original, alt, caption });
  }
  if (cover !== '' && !ordered.some(photo => photo.id === cover)) return null;
  return { title, date, cover, photos: ordered };
}

function canPublish(draft: GalleryDraft) {
  return draft.photos.some(photo => photo.id === draft.cover) &&
    draft.photos.every(photo => photo.alt.af && photo.alt.en);
}

async function boundedBytes(request: Request) {
  if (!request.body || Number(request.headers.get('content-length')) > MAX_UPLOAD_BYTES) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_UPLOAD_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function transform(images: ImagesBinding, bytes: Uint8Array<ArrayBuffer>, max: number) {
  const output = await images.input(new Blob([bytes]).stream())
    .transform({ width: max, height: max, fit: 'scale-down' })
    .output({ format: 'image/webp', quality: 82, anim: false });
  const response = output.response();
  if (!response.ok) throw new Error('image transform failed');
  const result = new Uint8Array(await response.arrayBuffer());
  const size = imageSize(result, 'image/webp');
  if (sniffImage(result) !== 'image/webp' || !size || size.width < 1 || size.height < 1 ||
      Math.max(size.width, size.height) > max) throw new Error('invalid transform output');
  return { bytes: stripImageMetadata(result, 'image/webp'), ...size };
}

async function upload(request: Request, env: GalleryEnv, bucket: R2Bucket, slug: string, current: Stored) {
  if (!env.IMAGES) return json({ ok: false, outcome: 'not-configured' }, 503);
  const bytes = await boundedBytes(request);
  if (!bytes) return json({ ok: false, outcome: 'size' }, 413);
  const type = sniffImage(bytes);
  const size = type && imageSize(bytes, type);
  if ((type !== 'image/jpeg' && type !== 'image/png') || !size || size.width < 1 || size.height < 1) {
    return json({ ok: false, outcome: 'type' }, 415);
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const id = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  if (current.record.draft.photos.some(photo => photo.id === id)) return json({ ok: true, gallery: current.record });
  if (current.record.draft.photos.length >= 200) return json({ ok: false, outcome: 'photo-limit' }, 400);

  let full;
  try {
    // Decode the original before stripping metadata so EXIF orientation can be applied.
    const thumb = await transform(env.IMAGES, bytes, SIZES.thumb);
    full = await transform(env.IMAGES, bytes, SIZES.full);
    await bucket.put(assetKey(slug, id, 'original'), bytes, { httpMetadata: { contentType: type } });
    await bucket.put(assetKey(slug, id, 'thumb.webp'), thumb.bytes);
    await bucket.put(assetKey(slug, id, 'full.webp'), full.bytes);
  } catch (error) {
    console.error('gallery: upload transform or storage failed', error);
    return json({ ok: false, outcome: 'transform-unavailable' }, 502);
  }

  const photo = { id, width: full.width, height: full.height, alt: emptyGalleryText(), caption: emptyGalleryText() };
  // Merge a completed upload into the latest draft without overwriting editor changes.
  let latest: Stored | null = current;
  for (let attempt = 0; attempt < 3 && latest; attempt++) {
    const { record } = latest;
    if (record.draft.photos.some(item => item.id === id)) return json({ ok: true, gallery: record });
    if (record.draft.photos.length >= 200) return json({ ok: false, outcome: 'photo-limit' }, 400);
    const draft = { ...record.draft, photos: [...record.draft.photos, photo], cover: record.draft.cover || id };
    const next = { ...record, rev: record.rev + 1, draft };
    if (await writeRecord(bucket, next, latest)) return json({ ok: true, gallery: next });
    latest = await readRecord(bucket, slug);
  }
  return json({ ok: false, outcome: 'conflict' }, 409);
}

type ReadBody = (request: Request) => Promise<
  { ok: true; body: Record<string, unknown> } | { ok: false; response: Response }
>;

export async function handleGalleries(
  request: Request,
  env: GalleryEnv,
  bucket: R2Bucket,
  by: string,
  readBody: ReadBody,
) {
  const url = new URL(request.url);
  const slug = url.searchParams.get('slug');
  if (request.method === 'GET' && slug === null) {
    return json({ ok: true, slugs: (await galleryObjects(bucket)).map(slugOf) });
  }
  if (!validSlug(slug)) return json({ ok: false, outcome: 'slug' }, 400);
  if (request.method !== 'GET' && request.headers.get('origin') !== url.origin) {
    return json({ ok: false, outcome: 'origin' }, 403);
  }
  const current = await readRecord(bucket, slug);
  if (request.method === 'GET') {
    return current ? json({ ok: true, gallery: current.record }) : json({ ok: false, outcome: 'not-found' }, 404);
  }
  if (request.method === 'POST') {
    return current ? upload(request, env, bucket, slug, current) : json({ ok: false, outcome: 'not-found' }, 404);
  }
  if (request.method !== 'PUT' && request.method !== 'PATCH') {
    return json({ ok: false, outcome: 'method' }, 405);
  }

  const input = await readBody(request);
  if (!input.ok) return input.response;
  const rev = current?.record.rev ?? 0;
  if (input.body.rev !== rev) return json({ ok: false, outcome: 'conflict' }, 409);
  if (request.method === 'PATCH' && input.body.action === 'delete') {
    if (!current) return json({ ok: false, outcome: 'not-found' }, 404);
    // Record first: a failed cleanup leaves unreachable photos, never a gallery whose pictures are gone.
    await bucket.delete(recordKey(slug));
    await deletePhotos(bucket, slug).catch(error => console.error('gallery: photo cleanup failed', error));
    await audit(bucket, { by, action: 'gallery.delete', target: `/gallery/${slug}/` });
    return json({ ok: true });
  }
  let next: GalleryRecord;
  if (request.method === 'PUT') {
    const draft = parseDraft(input.body.draft as Record<string, unknown> ?? {}, current?.record.draft);
    if (!draft) return json({ ok: false, outcome: 'invalid' }, 400);
    next = { slug, rev: rev + 1, draft, published: current?.record.published ?? null };
  } else {
    if (!current) return json({ ok: false, outcome: 'not-found' }, 404);
    next = { ...current.record, rev: rev + 1 };
    if (input.body.action === 'publish' && canPublish(next.draft)) next.published = next.draft;
    else if (input.body.action === 'unpublish') next.published = null;
    else return json({ ok: false, outcome: 'publish-invalid' }, 400);
  }
  const written = await writeRecord(bucket, next, current);
  if (!written) return json({ ok: false, outcome: 'conflict' }, 409);
  const action = request.method === 'PUT'
    ? (current ? 'gallery.save' : 'gallery.create')
    : (next.published ? 'gallery.publish' : 'gallery.unpublish');
  await audit(bucket, { by, action, target: `/gallery/${slug}/` });
  return json({ ok: true, gallery: next });
}

async function photoResponse(bucket: R2Bucket, slug: string, id: string, slot: Slot, method: string) {
  const key = assetKey(slug, id, slot + '.webp');
  const object = method === 'HEAD' ? await bucket.head(key) : await bucket.get(key);
  if (!object) return new Response(null, { status: 404, headers: NO_STORE });
  return new Response(method === 'HEAD' ? null : (object as R2ObjectBody).body, {
    headers: { ...NO_STORE, 'Content-Type': 'image/webp', 'Content-Length': String(object.size) },
  });
}

export async function serveGalleryPhoto(request: Request, env: GalleryEnv, ctx: ExecutionContext) {
  const url = new URL(request.url);
  const match = /^\/media\/gallery\/([a-z0-9-]+)\/([a-f0-9]{64})\/(thumb|full)\.webp$/.exec(url.pathname);
  const missing = () => new Response(null, { status: 404, headers: NO_STORE });
  if (!match || !env.CMS) return missing();
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405, headers: NO_STORE });
  const [, slug, id, rendition] = match;
  const slot = rendition === 'thumb' ? 'thumb' : 'full';
  const gallery = await publishedGallery(env.CMS, slug);
  if (!gallery?.photos.some(photo => photo.id === id)) return missing();

  // Only this route reads the cache, after a fresh publication check.
  const cache = (globalThis.caches as CacheStorage & { default?: Cache } | undefined)?.default;
  const cacheKey = new Request(new URL('/__gallery-cache/v1' + galleryPhotoUrl(slug, id, slot), url.origin));
  const hit = await cache?.match(cacheKey).catch(() => undefined);
  if (hit) {
    const headers = new Headers(hit.headers);
    headers.set('Cache-Control', 'no-store');
    return new Response(request.method === 'HEAD' ? null : hit.body, { headers });
  }

  const response = await photoResponse(env.CMS, slug, id, slot, request.method);
  if (cache && request.method === 'GET' && response.ok) {
    const copy = response.clone();
    const headers = new Headers(copy.headers);
    headers.set('Cache-Control', 'public, max-age=604800');
    ctx.waitUntil(cache.put(cacheKey, new Response(copy.body, { headers })).catch(() => {}));
  }
  return response;
}

export async function serveDraftGalleryPhoto(request: Request, bucket: R2Bucket) {
  const params = new URL(request.url).searchParams;
  const slug = params.get('slug');
  const id = params.get('id');
  const draft = validSlug(slug) ? (await readRecord(bucket, slug))?.record.draft : null;
  if (request.method !== 'GET' || !slug || !id || !draft?.photos.some(photo => photo.id === id)) {
    return new Response(null, { status: 404, headers: NO_STORE });
  }
  return photoResponse(bucket, slug, id, 'thumb', request.method);
}
