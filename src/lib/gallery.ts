import type { GalleryText } from '@cloudkid-labs/sda-church-site-core/gallery-editor';
export type { GalleryText } from '@cloudkid-labs/sda-church-site-core/gallery-editor';
export { galleryPublishable } from '@cloudkid-labs/sda-church-site-core/gallery-editor';

export type DraftPhoto = {
  id: string;
  width: number;
  height: number;
  alt: GalleryText;
  caption: GalleryText;
};

export { MAX_GALLERY_VIDEO_MB, MAX_GALLERY_VIDEO_SECONDS, MAX_GALLERY_VIDEOS } from '@cloudkid-labs/sda-church-site-core/gallery-video';

export type DraftVideo = { id: string; caption: GalleryText; parts?: number };

export type GalleryDraft = {
  title: GalleryText;
  date: string;
  cover: string;
  photos: DraftPhoto[];
  videos?: DraftVideo[];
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

export const galleryVideoUrl = (slug: string, id: string, part = 1) =>
  '/media/gallery/' + slug + '/' + id + '/clip' + (part === 1 ? '' : '-' + part) + '.mp4';

export const emptyGalleryText = (): GalleryText => ({ af: '', en: '' });
export const GALLERY_PAYLOAD_ID = 'gallery-payload';
