import { PagedGalleryGrid } from '@cloudkid-labs/sda-church-site-core/gallery';
import { useLanguage } from '../../context/LanguageContext';
import { formatDate } from '../../data/dateNames';
import { galleryCopy } from '../../data/galleryCopy';
import { GALLERY_SECTION_ID } from '../../data/gallerySection';
import { galleryPhotoUrl, type GallerySummary } from '../../lib/gallery';
import { withBase } from '../../lib/base';

/**
 * The Photo Galleries block under Resources. Zero published galleries renders a
 * hidden marker so the Worker can insert the live gallery section (C-70).
 */
export function GalleryPreview({ galleries }: { galleries: GallerySummary[] }) {
  const { lang } = useLanguage();
  if (galleries.length === 0) {
    return <section id={GALLERY_SECTION_ID} hidden aria-hidden="true" />;
  }

  const copy = galleryCopy[lang];
  const gridId = GALLERY_SECTION_ID + '-albums';
  return (
    <section id={GALLERY_SECTION_ID} className="mt-10">
      <h3 className="mb-4 font-serif text-[26px] font-medium text-ink">{copy.browse}</h3>
      <div className="[--gallery-card:var(--color-cream-card)] [--gallery-border:var(--color-subtle)] [--gallery-focus:var(--color-navy)]">
        <PagedGalleryGrid
          id={gridId}
          archiveHref={withBase('/gallery/')}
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
