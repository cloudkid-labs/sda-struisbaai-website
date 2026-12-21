/// <reference types="@cloudflare/workers-types" />
import { resolveLatestVideoCached, type LatestVideo } from '@cloudkid-labs/sda-church-site-core/latest-video';
export { LATEST_VIDEO_CACHE_SECONDS } from '@cloudkid-labs/sda-church-site-core/latest-video';

export type LatestVideoEnv = {
  YOUTUBE_API_KEY?: string;
  YOUTUBE_CHANNEL_ID?: string;
};

/** Site-owned Worker cache namespace and deployment fallback playlist. */
const CACHE_PATH = '/__latest-video';
const FALLBACK_UPLOADS = 'UUtZlioPBBORWMMMSJ9BE1Wg';
const workerCaches = caches as unknown as { default: Cache };

export async function getLatestVideoCached(
  request: Request, env: LatestVideoEnv, ctx: ExecutionContext,
): Promise<{ video: LatestVideo | null; cached: boolean }> {
  const origin = new URL(request.url).origin;
  return resolveLatestVideoCached({
    origin,
    cache: workerCaches.default,
    cacheKey: new Request(`${origin}${CACHE_PATH}`),
    waitUntil: (work) => ctx.waitUntil(work),
    fallbackUploads: FALLBACK_UPLOADS,
    apiKey: env.YOUTUBE_API_KEY,
    channelId: env.YOUTUBE_CHANNEL_ID,
  });
}
