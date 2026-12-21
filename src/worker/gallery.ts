import { galleryText } from '@cloudkid-labs/sda-church-site-core/gallery-editor';
import { imageSize, sniffImage, stripImageMetadata } from '../lib/cms/imageMeta';
import { audit } from './cmsStore';
import { MAX_UPLOAD_BYTES } from './cmsMedia';
import { galleryVideoResponse, storeOptimizedGalleryVideo, readGalleryVideoUpload, type GalleryMediaBinding } from '@cloudkid-labs/sda-church-site-core/gallery-video';
import { isValidSlug, isIsoDate } from '../lib/cms/validate';
import {
  emptyGalleryText, galleryPhotoUrl, galleryPublishable,
  MAX_GALLERY_VIDEOS,
  type DraftVideo, type DraftPhoto, type GalleryDraft, type GalleryRecord, type GallerySummary,
} from '../lib/gallery';

export type GalleryEnv = { CMS?: R2Bucket; IMAGES?: ImagesBinding; MEDIA?: GalleryMediaBinding };

const RECORD_PREFIX = 'galleries/records/';
const galleryVideoPrefix = ({ slug, generation }: { slug: string; generation?: number }) =>
  `galleries/videos/${slug}/${generation ?? 'legacy'}/`;
const galleryVideoKey = (record: LiveRecord, id: string, part = 1) =>
  galleryVideoPrefix(record) + id + (part === 1 ? '' : '-' + part) + '.mp4';
const galleryVideoKeys = (record: LiveRecord, clip: DraftVideo) =>
  Array.from({ length: clip.parts ?? 1 }, (_, index) => galleryVideoKey(record, clip.id, index + 1));
const SIZES = { thumb: 640, full: 1600 } as const;
const NO_STORE = { 'Cache-Control': 'no-store' };
type Slot = keyof typeof SIZES;
type LiveRecord = GalleryRecord & { generation?: number };
type Tombstone = Pick<GalleryRecord, 'slug' | 'rev'> & { deleted: true };
type Entry = LiveRecord | Tombstone;
type Stored<T extends Entry = Entry> = { record: T; etag: string };

const recordKey = (slug: string) => RECORD_PREFIX + slug + '.json';
// Keep legacy sweeps disjoint from every generated namespace.
const photoPrefix = ({ slug, generation }: LiveRecord) => generation === undefined
  ? `galleries/photos/${slug}/`
  : `galleries/photos-v2/${slug}/${generation}/`;
const isLive = (value: Stored | null): value is Stored<LiveRecord> => value !== null && !('deleted' in value.record);
const validSlug = isValidSlug;

function json(body: object, status = 200) {
  return Response.json(body, { status, headers: NO_STORE });
}

const conflict = () => json({ ok: false, outcome: 'conflict' }, 409);
const notFound = () => json({ ok: false, outcome: 'not-found' }, 404);

function galleryJson({ slug, rev, draft, published }: LiveRecord) {
  return json({ ok: true, gallery: { slug, rev, draft, published } });
}

async function readRecord(bucket: R2Bucket, slug: string): Promise<Stored | null> {
  const object = await bucket.get(recordKey(slug));
  return object ? { record: await object.json<Entry>(), etag: object.etag } : null;
}

async function readLiveRecord(bucket: R2Bucket | undefined, slug: string | null) {
  const current = bucket && validSlug(slug) ? await readRecord(bucket, slug) : null;
  return isLive(current) ? current.record : null;
}

async function writeRecord(bucket: R2Bucket, record: Entry, current: Stored | null) {
  const live = 'deleted' in record ? null : record.published;
  return bucket.put(recordKey(record.slug), JSON.stringify(record), {
    onlyIf: current ? { etagMatches: current.etag } : { etagDoesNotMatch: '*' },
    customMetadata: 'deleted' in record ? { deleted: 'true' }
      : live ? { live: JSON.stringify({ title: live.title, date: live.date, cover: live.cover }) } : {},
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

async function deletePhotos(bucket: R2Bucket, prefix: string) {
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    if (page.objects.length) await bucket.delete(page.objects.map(object => object.key));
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
  return (await readLiveRecord(bucket, slug))?.published ?? null;
}

function parseDraft(body: Record<string, unknown>, current: GalleryDraft | undefined): GalleryDraft | null {
  const title = galleryText(body.title, 120);
  const { date, cover, photos, videos } = body;
  if (!title || !title.af || !title.en || !isIsoDate(date) ||
      typeof cover !== 'string' || !Array.isArray(photos) || photos.length > 200) return null;

  const available = new Map(current?.photos.map(photo => [photo.id, photo]));
  const ordered: DraftPhoto[] = [];
  for (const photo of photos) {
    if (!photo || typeof photo !== 'object') return null;
    const original = available.get(photo.id);
    if (!original) return null;
    const alt = galleryText(photo.alt, 240, original.alt);
    const caption = galleryText(photo.caption, 400, original.caption);
    if (!alt || !caption) return null;
    available.delete(photo.id);
    ordered.push({ ...original, alt, caption });
  }
  if (cover !== '' && !ordered.some(photo => photo.id === cover)) return null;
  if (videos === undefined) {
    // Older cached editors don't send videos. Preserve them instead of deleting them.
    return { title, date, cover, photos: ordered, ...(current?.videos && { videos: current.videos }) };
  }
  if (!Array.isArray(videos) || videos.length > MAX_GALLERY_VIDEOS) return null;
  const existing = new Map(current?.videos?.map(video => [video.id, video]));
  const clips: DraftVideo[] = [];
  for (const clip of videos) {
    if (!clip || typeof clip !== 'object') return null;
    const original = existing.get(clip.id);
    if (!original) return null;
    const caption = galleryText(clip.caption, 400, original.caption);
    if (!caption) return null;
    clips.push({ ...original, caption });
    existing.delete(original.id);
  }
  return { title, date, cover, photos: ordered, videos: clips };
}

async function boundedBytes(request: Request) {
  const limit = MAX_UPLOAD_BYTES;
  if (!request.body || Number(request.headers.get('content-length')) > limit) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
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

async function upload(request: Request, env: GalleryEnv, bucket: R2Bucket, current: LiveRecord) {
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
  const sameGeneration = (value: Stored | null): value is Stored<LiveRecord> =>
    isLive(value) && value.record.generation === current.generation;
  let latest = await readRecord(bucket, current.slug);
  if (!sameGeneration(latest)) return conflict();
  if (latest.record.draft.photos.some(photo => photo.id === id)) return galleryJson(latest.record);
  if (latest.record.draft.photos.length >= 200) return json({ ok: false, outcome: 'photo-limit' }, 400);

  const photoPath = photoPrefix(current) + id + '/';
  const attempted: string[] = [];
  async function storeAsset(file: string, data: Uint8Array, httpMetadata?: R2HTTPMetadata) {
    const key = photoPath + file;
    attempted.push(key);
    await bucket.put(key, data, { httpMetadata });
  }
  async function cleanupIfRetired(observed: Stored | null) {
    // A live namespace may have a concurrent upload of the same ID; require proof of retirement.
    if (!observed || sameGeneration(observed)) return false;
    await bucket.delete(attempted).catch(error => console.error('gallery: late upload cleanup failed', error));
    return true;
  }
  async function verifyAndCleanupRetired() {
    if (!attempted.length) return false;
    const observed = await readRecord(bucket, current.slug).catch(error => {
      console.error('gallery: could not verify retirement after upload failure', error);
      return null;
    });
    return cleanupIfRetired(observed);
  }
  let full;
  try {
    // Decode the original before stripping metadata so EXIF orientation can be applied.
    const thumb = await transform(env.IMAGES, bytes, SIZES.thumb);
    full = await transform(env.IMAGES, bytes, SIZES.full);
    await storeAsset('original', bytes, { contentType: type });
    await storeAsset('thumb.webp', thumb.bytes);
    await storeAsset('full.webp', full.bytes);
  } catch (error) {
    console.error('gallery: upload transform or storage failed', error);
    if (await verifyAndCleanupRetired()) return conflict();
    return json({ ok: false, outcome: 'transform-unavailable' }, 502);
  }

  const photo = { id, width: full.width, height: full.height, alt: emptyGalleryText(), caption: emptyGalleryText() };
  try {
    // Merge editor changes only within the incarnation that owns these bytes.
    for (let attempt = 0; attempt < 3 && sameGeneration(latest); attempt++) {
      const { record } = latest;
      if (record.draft.photos.some(item => item.id === id)) return galleryJson(record);
      if (record.draft.photos.length >= 200) return json({ ok: false, outcome: 'photo-limit' }, 400);
      const draft = { ...record.draft, photos: [...record.draft.photos, photo], cover: record.draft.cover || id };
      const next = { ...record, rev: record.rev + 1, draft };
      if (await writeRecord(bucket, next, latest)) return galleryJson(next);
      latest = await readRecord(bucket, current.slug);
    }
  } catch (error) {
    console.error('gallery: upload record merge failed', error);
    if (await verifyAndCleanupRetired()) return conflict();
    return json({ ok: false, outcome: 'storage-unavailable' }, 503);
  }
  await cleanupIfRetired(latest);
  return conflict();
}

async function uploadVideo(request: Request, env: GalleryEnv, bucket: R2Bucket, current: LiveRecord) {
  if (!env.MEDIA) return json({ ok: false, outcome: 'video-unavailable' }, 503);
  if ((current.draft.videos?.length ?? 0) >= MAX_GALLERY_VIDEOS) {
    return json({ ok: false, outcome: 'video-limit' }, 400);
  }
  const bytes = await readGalleryVideoUpload(request);
  if (!bytes) return json({ ok: false, outcome: 'video-size' }, 413);

  const id = crypto.randomUUID().replaceAll('-', '');
  const attempted: string[] = [];
  const cleanup = () => attempted.length
    ? bucket.delete(attempted).catch(error => console.error('gallery: video cleanup failed', error))
    : Promise.resolve();
  let parts: number;
  try {
    const result = await storeOptimizedGalleryVideo(env.MEDIA, bytes, async (part, rendition) => {
      const key = galleryVideoKey(current, id, part);
      attempted.push(key);
      await bucket.put(key, rendition, { httpMetadata: { contentType: 'video/mp4' } });
    });
    if ('error' in result) {
      await cleanup();
      return json({ ok: false, outcome: result.error }, result.status);
    }
    parts = result.parts;
  } catch (error) {
    await cleanup();
    console.error('gallery: video transform or storage failed', error);
    return json({ ok: false, outcome: 'video-unavailable' }, 502);
  }

  let latest: Awaited<ReturnType<typeof readRecord>>;
  try {
    latest = await readRecord(bucket, current.slug);
  } catch (error) {
    await cleanup();
    console.error('gallery: could not reload upload record', error);
    return json({ ok: false, outcome: 'storage-unavailable' }, 503);
  }
  if (!isLive(latest) || latest.record.rev !== current.rev || latest.record.generation !== current.generation) {
    await cleanup();
    return conflict();
  }
  const draft = {
    ...current.draft,
    videos: [...(current.draft.videos ?? []), { id, parts, caption: emptyGalleryText() }],
  };
  const next = { ...current, rev: current.rev + 1, draft };
  try {
    if (await writeRecord(bucket, next, latest)) return galleryJson(next);
  } catch (error) {
    // A timed-out conditional write may have committed. On an unreadable record,
    // retain the attempted objects rather than deleting a possibly valid clip.
    const observed = await readRecord(bucket, current.slug).catch(() => undefined);
    if (observed !== undefined) {
      if (isLive(observed) && observed.record.generation === current.generation &&
          observed.record.draft.videos?.some(video => video.id === id)) return galleryJson(observed.record);
      if (!isLive(observed) || observed.record.generation !== current.generation ||
          !observed.record.published?.videos?.some(video => video.id === id)) await cleanup();
    }
    console.error('gallery: video record update failed', error);
    return json({ ok: false, outcome: 'storage-unavailable' }, 503);
  }
  await cleanup();
  return conflict();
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
    const objects = await galleryObjects(bucket);
    return json({ ok: true, slugs: objects.filter(object => !object.customMetadata?.deleted).map(slugOf) });
  }
  if (!validSlug(slug)) return json({ ok: false, outcome: 'slug' }, 400);
  if (request.method !== 'GET' && request.headers.get('origin') !== url.origin) {
    return json({ ok: false, outcome: 'origin' }, 403);
  }
  const current = await readRecord(bucket, slug);
  const live = isLive(current) ? current.record : null;
  if (request.method === 'GET') {
    return live ? galleryJson(live) : notFound();
  }
  if (request.method === 'POST') {
    if (!live) return notFound();
    const [expected, duplicate] = url.searchParams.getAll('rev');
    const rev = Number(expected);
    if (duplicate !== undefined || !expected || !/^[1-9][0-9]*$/.test(expected) || !Number.isSafeInteger(rev)) {
      return json({ ok: false, outcome: 'upload-rev' }, 400);
    }
    if (rev !== live.rev) return conflict();
    return url.searchParams.get('kind') === 'video'
      ? uploadVideo(request, env, bucket, live)
      : upload(request, env, bucket, live);
  }
  if (request.method !== 'PUT' && request.method !== 'PATCH') {
    return json({ ok: false, outcome: 'method' }, 405);
  }

  const input = await readBody(request);
  if (!input.ok) return input.response;
  if (input.body.rev !== (live?.rev ?? 0)) return conflict();
  // A recreation accepts the CMS's rev 0 but continues the persisted revision sequence.
  const nextRev = (current?.record.rev ?? 0) + 1;
  if (request.method === 'PATCH' && input.body.action === 'delete') {
    if (!live) return notFound();
    // R2 has no conditional delete. CAS away the content before touching its photos.
    if (!await writeRecord(bucket, { slug, rev: nextRev, deleted: true }, current)) return conflict();
    await audit(bucket, { by, action: 'gallery.delete', target: `/gallery/${slug}/` });
    await deletePhotos(bucket, photoPrefix(live)).catch(error => console.error('gallery: photo cleanup failed', error));
    await deletePhotos(bucket, galleryVideoPrefix(live)).catch(error => console.error('gallery: video cleanup failed', error));
    return json({ ok: true });
  }
  let next: LiveRecord;
  if (request.method === 'PUT') {
    const draft = parseDraft(input.body.draft as Record<string, unknown> ?? {}, live?.draft);
    if (!draft) return json({ ok: false, outcome: 'invalid' }, 400);
    next = { slug, rev: nextRev, generation: live ? live.generation : nextRev, draft, published: live?.published ?? null };
  } else {
    if (!live) return notFound();
    next = { ...live, rev: nextRev };
    if (input.body.action === 'publish' && galleryPublishable(next.draft)) next.published = next.draft;
    else if (input.body.action === 'unpublish') next.published = null;
    else return json({ ok: false, outcome: 'publish-invalid' }, 400);
  }
  const written = await writeRecord(bucket, next, current);
  if (!written) return conflict();
  if (live) {
    // A removed draft clip remains playable until the published snapshot no longer references it.
    // After CAS, removed UUIDs cannot be reintroduced: edits can only select from the current draft.
    const referenced = new Set([...(next.draft.videos ?? []), ...(next.published?.videos ?? [])].map(clip => clip.id));
    const retired = [...new Set([...(live.draft.videos ?? []), ...(live.published?.videos ?? [])]
      .filter(clip => !referenced.has(clip.id))
      .flatMap(clip => galleryVideoKeys(live, clip)))];
    if (retired.length) {
      await bucket.delete(retired)
        .catch(error => console.error('gallery: removed video cleanup failed', error));
    }
  }
  const action = request.method === 'PUT'
    ? (live ? 'gallery.save' : 'gallery.create')
    : (next.published ? 'gallery.publish' : 'gallery.unpublish');
  await audit(bucket, { by, action, target: `/gallery/${slug}/` });
  return galleryJson(next);
}

async function photoResponse(bucket: R2Bucket, gallery: LiveRecord, id: string, slot: Slot, method: string) {
  const key = photoPrefix(gallery) + id + '/' + slot + '.webp';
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
  const gallery = await readLiveRecord(env.CMS, slug);
  if (!gallery?.published?.photos.some(photo => photo.id === id)) return missing();

  // Only this route reads the cache, after a fresh publication check.
  const cache = (globalThis.caches as CacheStorage & { default?: Cache } | undefined)?.default;
  const cacheKey = new Request(new URL('/__gallery-cache/v2/' + (gallery.generation ?? 'legacy') +
    galleryPhotoUrl(slug, id, slot), url.origin));
  const hit = await cache?.match(cacheKey).catch(() => undefined);
  if (hit) {
    const headers = new Headers(hit.headers);
    headers.set('Cache-Control', 'no-store');
    return new Response(request.method === 'HEAD' ? null : hit.body, { headers });
  }

  const response = await photoResponse(env.CMS, gallery, id, slot, request.method);
  if (cache && request.method === 'GET' && response.ok) {
    const copy = response.clone();
    const headers = new Headers(copy.headers);
    headers.set('Cache-Control', 'public, max-age=604800');
    ctx.waitUntil(cache.put(cacheKey, new Response(copy.body, { headers })).catch(() => {}));
  }
  return response;
}

export async function serveGalleryVideo(request: Request, env: GalleryEnv) {
  const match = /^\/media\/gallery\/([a-z0-9-]+)\/([a-f0-9]{32})\/clip(?:-([23]))?\.mp4$/.exec(new URL(request.url).pathname);
  if (!match || !env.CMS) return new Response(null, { status: 404, headers: NO_STORE });
  const [, slug, id, partText] = match;
  const part = Number(partText ?? 1);
  const gallery = await readLiveRecord(env.CMS, slug);
  const clip = gallery?.published?.videos?.find(item => item.id === id);
  if (!gallery || !clip || part > (clip.parts ?? 1)) {
    return new Response(null, { status: 404, headers: NO_STORE });
  }
  return galleryVideoResponse(request, env.CMS, galleryVideoKey(gallery, id, part));
}

export async function serveDraftGalleryVideo(request: Request, bucket: R2Bucket) {
  const params = new URL(request.url).searchParams;
  const partText = params.get('part') ?? '1';
  if (!/^[123]$/.test(partText) || params.getAll('part').length > 1) {
    return new Response(null, { status: 404, headers: NO_STORE });
  }
  const part = Number(partText);
  const gallery = await readLiveRecord(bucket, params.get('slug'));
  const id = params.get('id');
  const clip = gallery?.draft.videos?.find(item => item.id === id);
  if (!gallery || !clip || part > (clip.parts ?? 1)) {
    return new Response(null, { status: 404, headers: NO_STORE });
  }
  return galleryVideoResponse(request, bucket, galleryVideoKey(gallery, clip.id, part));
}

export async function serveDraftGalleryPhoto(request: Request, bucket: R2Bucket) {
  const params = new URL(request.url).searchParams;
  const slug = params.get('slug');
  const id = params.get('id');
  const gallery = await readLiveRecord(bucket, slug);
  if (request.method !== 'GET' || !id || !gallery?.draft.photos.some(photo => photo.id === id)) {
    return new Response(null, { status: 404, headers: NO_STORE });
  }
  return photoResponse(bucket, gallery, id, 'thumb', request.method);
}
