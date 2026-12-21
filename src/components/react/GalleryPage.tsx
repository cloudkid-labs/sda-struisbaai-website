import { useState } from 'react';
import { GalleryAlbumGrid, GalleryGrid } from '@cloudkid-labs/sda-church-site-core/gallery';
import { LanguageProvider, useLanguage } from '../../context/LanguageContext';
import { galleryCopy } from '../../data/galleryCopy';
import { readJsonScript } from '../../lib/cms/payload';
import { galleryPhotoUrl, galleryVideoUrl, GALLERY_PAYLOAD_ID, type GalleryPayload } from '../../lib/gallery';
import { withBase } from '../../lib/base';
import { SubPageHeader } from './SubPageHeader';
import { SubPageFooter } from './SubPageFooter';

function GalleryContent({ payload }: { payload: GalleryPayload }) {
  const { lang } = useLanguage();
  const copy = galleryCopy[lang];
  const dates = new Intl.DateTimeFormat(lang === 'af' ? 'af-ZA' : 'en-ZA', { dateStyle: 'long', timeZone: 'UTC' });
  const formatDate = (date: string) => dates.format(new Date(date + 'T00:00:00Z'));
  const gallery = 'gallery' in payload ? payload.gallery : null;
  const href = (slug: string) => withBase('/gallery/' + slug + '/');
  const image = (slug: string, id: string, size: 'thumb' | 'full') => withBase(galleryPhotoUrl(slug, id, size));

  return (
    <div id="gallery-root" className="flex min-h-screen flex-col bg-cream text-ink">
      <SubPageHeader backHome={copy.home} />
      <main id="main" className="mx-auto flex w-full max-w-content flex-1 flex-col px-4 py-10 sm:px-7 sm:py-16">
        {gallery && (
          <a className="font-bold text-navy underline underline-offset-4" href={withBase('/gallery/')}>{copy.back}</a>
        )}
        <header className="mb-8 mt-4">
          <h1 className="font-serif text-4xl leading-tight text-navy sm:text-6xl">{gallery?.title[lang] ?? copy.title}</h1>
          {gallery && <time className="mt-3 block text-slate" dateTime={gallery.date}>{formatDate(gallery.date)}</time>}
        </header>
        <div className="[--gallery-card:var(--color-cream-card)] [--gallery-border:var(--color-subtle)] [--gallery-focus:var(--color-navy)]">
          {'galleries' in payload ? (
            <GalleryAlbumGrid labels={copy} galleries={payload.galleries.map(item => ({
              href: href(item.slug), title: item.title[lang], date: item.date, dateLabel: formatDate(item.date),
              cover: image(item.slug, item.cover, 'thumb'),
            }))} />
          ) : (
            <GalleryGrid labels={copy} photos={payload.gallery.photos.map(photo => ({
              thumbnail: image(payload.slug, photo.id, 'thumb'),
              full: image(payload.slug, photo.id, 'full'),
              width: photo.width, height: photo.height, alt: photo.alt[lang], caption: photo.caption[lang],
            }))} />
          )}
        </div>
        {'gallery' in payload && !!payload.gallery.videos?.length && (
          <section className="mt-10" aria-labelledby="gallery-videos-heading">
            <h2 id="gallery-videos-heading" className="mb-4 font-serif text-3xl text-navy">{copy.videos}</h2>
            <ul className="grid list-none gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {payload.gallery.videos.map((clip, index) => (
                <li key={clip.id}>
                  <figure className="overflow-hidden rounded-lg border border-subtle bg-cream-card">
                    <video className="aspect-video w-full bg-black object-contain" controls playsInline preload="none"
                      aria-label={clip.caption[lang] || `${copy.video} ${index + 1}`}
                      poster={image(payload.slug, payload.gallery.cover, 'thumb')}>
                      <source src={withBase(galleryVideoUrl(payload.slug, clip.id))} type="video/mp4" />
                      <a href={withBase(galleryVideoUrl(payload.slug, clip.id))}>{copy.video} {index + 1}</a>
                    </video>
                    {clip.caption[lang] && <figcaption className="p-3">{clip.caption[lang]}</figcaption>}
                  </figure>
                </li>
              ))}
            </ul>
          </section>
        )}
      </main>
      <SubPageFooter backHome={copy.home} />
    </div>
  );
}

export function GalleryPage({ payload }: { payload?: GalleryPayload }) {
  const [current] = useState(() => payload ?? readJsonScript<GalleryPayload>(GALLERY_PAYLOAD_ID) ?? { galleries: [] });
  return <LanguageProvider><GalleryContent payload={current} /></LanguageProvider>;
}
