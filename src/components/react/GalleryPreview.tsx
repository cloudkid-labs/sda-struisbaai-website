import { useEffect, useRef, useState } from 'react';
import { GalleryAlbumGrid } from '@cloudkid-labs/sda-church-site-core/gallery';
import { useLanguage } from '../../context/LanguageContext';
import { formatDate } from '../../data/dateNames';
import { galleryCopy } from '../../data/galleryCopy';
import { GALLERY_SECTION_ID } from '../../data/gallerySection';
import { galleryPhotoUrl, type GallerySummary } from '../../lib/gallery';
import { withBase } from '../../lib/base';

const ROW_SIZE = 3;
const buttonClass = 'inline-flex min-h-11 items-center justify-center rounded-full border border-navy px-4 py-2 text-sm font-bold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-navy';

/**
 * The Photo Galleries block under Resources. Zero published galleries renders a
 * hidden marker so the Worker can insert the live gallery section (C-70).
 */
export function GalleryPreview({ galleries }: { galleries: GallerySummary[] }) {
  const { lang } = useLanguage();
  const [visible, setVisible] = useState(ROW_SIZE);
  const [ready, setReady] = useState(false);
  const grid = useRef<HTMLDivElement>(null);
  const nextFocus = useRef<number | null>(null);

  useEffect(() => { setReady(true); }, []);
  useEffect(() => {
    if (nextFocus.current === null) return;
    grid.current?.querySelectorAll<HTMLAnchorElement>('.sda-gallery-card')[nextFocus.current]?.focus();
    nextFocus.current = null;
  }, [visible]);

  if (galleries.length === 0) {
    return <section id={GALLERY_SECTION_ID} hidden aria-hidden="true" />;
  }

  const copy = galleryCopy[lang];
  const gridId = GALLERY_SECTION_ID + '-albums';
  return (
    <section id={GALLERY_SECTION_ID} className="mt-10">
      <h3 className="mb-4 font-serif text-[26px] font-medium text-ink">{copy.browse}</h3>
      <div ref={grid} id={gridId} className="[--gallery-card:var(--color-cream-card)] [--gallery-border:var(--color-subtle)] [--gallery-focus:var(--color-navy)]">
        <GalleryAlbumGrid
          labels={copy}
          galleries={galleries.slice(0, visible).map((item) => ({
            href: withBase('/gallery/' + item.slug + '/'),
            title: item.title[lang],
            date: item.date,
            dateLabel: formatDate(item.date, lang),
            cover: withBase(galleryPhotoUrl(item.slug, item.cover, 'thumb')),
          }))}
        />
      </div>
      <div className="mt-4 flex flex-wrap justify-center gap-3">
        {ready && visible < galleries.length && (
          <button
            type="button"
            aria-controls={gridId}
            className={buttonClass + ' cursor-pointer bg-navy text-white hover:opacity-90'}
            onClick={(event) => {
              if (event.detail === 0 || visible + ROW_SIZE >= galleries.length) {
                nextFocus.current = visible;
              }
              setVisible(visible + ROW_SIZE);
            }}
          >
            {copy.loadMore}
          </button>
        )}
        <a href={withBase('/gallery/')} className={buttonClass + ' text-navy hover:bg-navy hover:text-white'}>
          {copy.allGalleries}
        </a>
      </div>
    </section>
  );
}
