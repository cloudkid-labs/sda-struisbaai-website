import { renderToString } from 'react-dom/server';
import { GalleryPage } from '../components/react/GalleryPage';
import { findElement } from './cmsPublic';
import { scriptJson } from '../lib/cms/public';
import { galleryCopy } from '../data/galleryCopy';
import { GALLERY_PAYLOAD_ID, type GalleryPayload } from '../lib/gallery';
import { publicGalleryList, publishedGallery, type GalleryEnv } from './gallery';

const NO_STORE = { 'Cache-Control': 'no-store' };

function safeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function rewriteGallery(html: string, payload: GalleryPayload): string | null {
  const root = findElement(html, /<div id="gallery-root"(?=[\s>])/, 'div');
  const script = new RegExp('(<script\\b[^>]*\\bid="' + GALLERY_PAYLOAD_ID + '"[^>]*>)[\\s\\S]*?(</script>)');
  if (!root || !script.test(html)) return null;
  const rendered = renderToString(<GalleryPage payload={payload} />).replace(/^(?:<link\b[^>]*>)+/, '');
  let out = (html.slice(0, root[0]) + rendered + html.slice(root[1]))
    .replace(script, (_match, open, close) => open + scriptJson(payload) + close);
  if ('gallery' in payload) {
    const title = safeText(payload.gallery.title.af + ' | ' + galleryCopy.af.title);
    const detail = (_match: string, url: string) => url.replace(/\/?$/, '/' + payload.slug + '/');
    out = out.replace(/<title>[\s\S]*?<\/title>/, () => '<title>' + title + '</title>')
      .replace(/(<meta (?:property="og:title"|name="twitter:title") content=")[^"]*(")/g,
        (_match, open, close) => open + title + close)
      .replace(/(<link rel="canonical" href="[^"]+|<meta property="og:url" content="[^"]+)(?=")/g, detail);
  }
  return out;
}

export async function serveGalleryPage(request: Request, env: GalleryEnv & { ASSETS: Fetcher }) {
  const url = new URL(request.url);
  const method = request.method;
  if (method !== 'GET' && method !== 'HEAD') return new Response(null, { status: 405, headers: NO_STORE });
  const missing = () => env.ASSETS.fetch(new Request(new URL('/__missing__', url), { method }));
  const route = /^\/gallery(?:\/([a-z0-9-]+))?\/?$/.exec(url.pathname);
  if (!route) return missing();
  const slug = route[1];
  // A bucket or asset failure degrades to what the build shipped, never a 500.
  // A detail page whose R2 read failed is 503 (nothing cached it), and the list
  // page falls back to the built shell — same rule as serveHome (C-70).
  const unavailable = async (why: string) => {
    console.error(`gallery: ${why}`);
    if (slug) return new Response(null, { status: 503, headers: NO_STORE });
    try {
      const shell = await env.ASSETS.fetch(new Request(new URL('/gallery/', url), { method: 'GET' }));
      if (shell.ok) {
        const headers = new Headers(shell.headers);
        headers.set('Cache-Control', 'no-store');
        return new Response(method === 'HEAD' ? null : await shell.text(), { status: 200, headers });
      }
    } catch { /* fall through to 503 */ }
    return new Response(null, { status: 503, headers: NO_STORE });
  };
  try {
    const gallery = slug ? await publishedGallery(env.CMS, slug) : null;
    if (slug && !gallery) return missing();
    if (!url.pathname.endsWith('/')) {
      url.pathname += '/';
      return Response.redirect(url, 308);
    }
    const payload: GalleryPayload = slug && gallery ? { slug, gallery } : { galleries: await publicGalleryList(env.CMS) };
    const shell = await env.ASSETS.fetch(new Request(new URL('/gallery/', url)));
    if (!shell.ok) return new Response(null, { status: 503, headers: NO_STORE });
    const html = rewriteGallery(await shell.text(), payload);
    if (html === null) {
      console.error('gallery: missing render shell');
      return new Response(null, { status: 503, headers: NO_STORE });
    }
    const headers = new Headers(shell.headers);
    for (const field of ['etag', 'last-modified', 'content-length', 'content-encoding']) headers.delete(field);
    headers.set('Cache-Control', 'no-store');
    return new Response(method === 'HEAD' ? null : html, { headers });
  } catch (err) {
    return unavailable(`render FAILED — ${(err as Error).message}`);
  }
}
