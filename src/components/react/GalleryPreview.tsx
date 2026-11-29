import { GalleryCarousel } from '@cloudkid-labs/sda-church-site-core/gallery';
import { useLanguage } from '../../context/LanguageContext';
import { formatDate } from '../../data/dateNames';
import { galleryCopy } from '../../data/galleryCopy';
import { GALLERY_SECTION_ID } from '../../data/gallerySection';
import { galleryPhotoUrl, type GallerySummary } from '../../lib/gallery';
import { withBase } from '../../lib/base';

/**
 * The Photo Galleries block under Resources. Zero published galleries renders a
 * hidden marker, not nothing: the Worker replaces that marker per request once a
 * gallery is published, and keeps the payload and this render in step (C-70).
 */
export function GalleryPreview({ galleries }: { galleries: GallerySummary[] }) {
  const { lang } = useLanguage();
  if (galleries.length === 0) {
    return <section id={GALLERY_SECTION_ID} hidden aria-hidden="true" />;
  }
  const copy = galleryCopy[lang];
  return (
    <section id={GALLERY_SECTION_ID} className="mt-10">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <h3 className="font-serif text-[26px] font-medium text-ink">{copy.browse}</h3>
        <a
          href={withBase('/gallery/')}
          className="text-sm font-bold text-navy underline underline-offset-4 hover:text-orange"
        >
          {copy.viewAll}
        </a>
      </div>
      <div className="[--gallery-card:var(--color-cream-card)] [--gallery-border:var(--color-subtle)] [--gallery-focus:var(--color-navy)]">
        <GalleryCarousel
          labels={copy}
          galleries={galleries.map((item) => ({
            href: withBase('/gallery/' + item.slug + '/'),
            title: item.title[lang],
            date: item.date,
            dateLabel: formatDate(item.date, lang),
            cover: withBase(galleryPhotoUrl(item.slug, item.cover, 'thumb')),
          }))}
        />
      </div>
    </section>
  );
}
