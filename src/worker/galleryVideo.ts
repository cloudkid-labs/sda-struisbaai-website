import { MAX_GALLERY_VIDEO_MB, MAX_GALLERY_VIDEO_SECONDS } from '../lib/gallery';

export type GalleryMediaBinding = {
  input(bytes: ReadableStream<Uint8Array>): {
    transform(options: { width: number; height: number; fit: 'scale-down' }): {
      output(options: { mode: 'video'; duration: string }): { response(): Promise<Response> };
    };
  };
};

export const galleryVideoPrefix = ({ slug, generation }: { slug: string; generation?: number }) =>
  `galleries/videos/${slug}/${generation ?? 'legacy'}/`;

const noStore = { 'Cache-Control': 'no-store' };
const maxBytes = MAX_GALLERY_VIDEO_MB * 1024 * 1024;
type Box = { kind: string; payload: number; end: number };

function* boxes(view: DataView, start: number, end: number): Generator<Box> {
  let count = 0;
  for (let offset = start; offset < end;) {
    if (++count > 512) throw new Error('Too many boxes');
    if (offset + 8 > end) throw new Error('Truncated box');
    const raw = view.getUint32(offset);
    const header = raw === 1 ? 16 : 8;
    if (offset + header > end) throw new Error('Truncated extended header');
    const size = raw === 1 ? Number(view.getBigUint64(offset + 8)) : raw || end - offset;
    if (size < header || size > end - offset) throw new Error('Invalid box size');
    yield { kind: text(view, offset + 4), payload: offset + header, end: offset + size };
    offset += size;
  }
}

const text = (view: DataView, offset: number) => String.fromCharCode(
  view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3),
);

// Require a real bounded ISO BMFF container, movie header and video track, not only a MIME type or ftyp magic.
// Cloudflare's decoder validates the actual codec/sample data and only its output is stored.
export function videoDuration(bytes: Uint8Array): number | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    const top = boxes(view, 0, view.byteLength);
    const first = top.next().value;
    if (!first || first.kind !== 'ftyp' || first.end - first.payload < 8 || first.end - first.payload > 256) return null;
    // MP4 only. Reject QuickTime, DASH fragments, HEIF and other ISO BMFF formats.
    const brand = /^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV)$/;
    let compatible = brand.test(text(view, first.payload));
    for (let offset = first.payload + 8; offset + 4 <= first.end && !compatible; offset += 4) {
      compatible = brand.test(text(view, offset));
    }
    if (!compatible) return null;
    let duration: number | null = null;
    let video = false;
    let data = false;
    for (const box of top) {
      if (box.kind === 'mdat' && box.payload < box.end) data = true;
      if (box.kind !== 'moov') continue;
      for (const movie of boxes(view, box.payload, box.end)) {
        if (movie.kind === 'mvhd' && movie.payload < movie.end) {
          const version = view.getUint8(movie.payload);
          if (version !== 0 && version !== 1) return null;
          const shift = version === 1 ? 20 : 12;
          if (movie.payload + shift + (version === 1 ? 12 : 8) > movie.end) return null;
          const scale = view.getUint32(movie.payload + shift);
          const ticks = version === 1 ? Number(view.getBigUint64(movie.payload + shift + 4)) : view.getUint32(movie.payload + shift + 4);
          if (!scale || !ticks) return null;
          duration = ticks / scale;
        }
        if (movie.kind !== 'trak') continue;
        for (const track of boxes(view, movie.payload, movie.end)) {
          if (track.kind !== 'mdia') continue;
          for (const media of boxes(view, track.payload, track.end)) {
            if (media.kind === 'hdlr' && media.payload + 12 <= media.end &&
                text(view, media.payload + 8) === 'vide') video = true;
          }
        }
      }
    }
    return data && video ? duration : null;
  } catch {
    return null;
  }
}

export async function optimizeGalleryVideo(binding: GalleryMediaBinding, bytes: Uint8Array<ArrayBuffer>) {
  const duration = videoDuration(bytes);
  if (duration === null) return { error: 'video-type', status: 415 } as const;
  if (duration > MAX_GALLERY_VIDEO_SECONDS) return { error: 'video-duration', status: 400 } as const;
  const rendition = await binding.input(new Response(bytes).body!)
    .transform({ width: 960, height: 540, fit: 'scale-down' })
    .output({ mode: 'video', duration: `${MAX_GALLERY_VIDEO_SECONDS}s` })
    .response();
  if (!rendition.ok || !rendition.body || rendition.headers.get('content-type')?.split(';')[0] !== 'video/mp4') {
    await rendition.body?.cancel();
    return { error: 'video-unavailable', status: 502 } as const;
  }
  const reader = rendition.body.getReader();
  const output = new Uint8Array(maxBytes);
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.length > maxBytes) {
      await reader.cancel();
      return { error: 'video-size', status: 413 } as const;
    }
    output.set(value, length);
    length += value.length;
  }
  // Trust the provider's MP4 output format; streaming renditions may use fragmented boxes.
  if (!length) return { error: 'video-unavailable', status: 502 } as const;
  return { bytes: output.subarray(0, length) };
}

function byteRange(header: string | null, size: number) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2]) || !size) return false;
  const first = Number(match[1]);
  const last = Number(match[2]);
  if (!match[1]) {
    if (!last) return false;
    const length = Math.min(last, size);
    return { offset: size - length, length };
  }
  if (first >= size || (match[2] && last < first)) return false;
  return { offset: first, length: (match[2] ? Math.min(last, size - 1) : size - 1) - first + 1 };
}

export async function galleryVideoResponse(request: Request, bucket: R2Bucket, key: string) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { ...noStore, Allow: 'GET, HEAD' } });
  }
  const file = await bucket.head(key);
  if (!file) return new Response(null, { status: 404, headers: noStore });
  const headers = new Headers({
    ...noStore, 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff', ETag: file.httpEtag,
  });
  const ifRange = request.headers.get('If-Range');
  const range = request.method === 'GET' && (!ifRange || ifRange === file.httpEtag)
    ? byteRange(request.headers.get('Range'), file.size) : null;
  if (range === false) {
    headers.set('Content-Range', `bytes */${file.size}`);
    headers.delete('Content-Type');
    return new Response(null, { status: 416, headers });
  }
  if (range) headers.set('Content-Range', `bytes ${range.offset}-${range.offset + range.length - 1}/${file.size}`);
  headers.set('Content-Length', String(range?.length ?? file.size));
  if (request.method === 'HEAD') return new Response(null, { headers });
  const object = await bucket.get(key, range ? { range } : {});
  if (!object) return new Response(null, { status: 404, headers: noStore });
  return new Response(object.body, { status: range ? 206 : 200, headers });
}
