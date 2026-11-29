import { isIsoDate } from './cms/validate';

export type GalleryText = { af: string; en: string };

export type DraftPhoto = {
  id: string;
  width: number;
  height: number;
  alt: GalleryText;
  caption: GalleryText;
};

export type GalleryDraft = {
  title: GalleryText;
  date: string;
  cover: string;
  photos: DraftPhoto[];
};

export type GalleryRecord = {
  slug: string;
  rev: number;
  draft: GalleryDraft;
  published: GalleryDraft | null;
};

export type GallerySummary = Pick<GalleryDraft, 'title' | 'date' | 'cover'> & { slug: string };

export type GalleryPayload =
  | { galleries: GallerySummary[] }
  | { gallery: GalleryDraft; slug: string };

export const galleryPhotoUrl = (slug: string, id: string, size: 'thumb' | 'full') =>
  '/media/gallery/' + slug + '/' + id + '/' + size + '.webp';

export const emptyGalleryText = (): GalleryText => ({ af: '', en: '' });
export const GALLERY_PAYLOAD_ID = 'gallery-payload';

/**
 * What the editor's Publish button gates on: titles, a real date, a chosen
 * cover and alt text in both languages. The Worker re-checks at the boundary.
 */
export function galleryPublishable(draft: GalleryDraft): boolean {
  return Boolean(draft.title.af.trim() && draft.title.en.trim()) &&
    isIsoDate(draft.date) &&
    draft.photos.some(photo => photo.id === draft.cover) &&
    draft.photos.every(photo => photo.alt.af.trim() && photo.alt.en.trim());
}
