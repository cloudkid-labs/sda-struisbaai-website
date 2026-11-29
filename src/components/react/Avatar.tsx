import { MemberAvatar } from '@cloudkid-labs/sda-church-site-core/react';
import { IMAGE_CDN_ENABLED, cdnImageUrl, headshotFallbackFor } from '../../lib/cdnImage';

/**
 * A round profile picture: the photo Settings gives a member (a department
 * head's headshot or an uploaded picture), else the Google profile picture
 * they signed in with, else their initials. Headshots go through the image
 * CDN, or its pre-resized copy where the zone has no transformer (C-02,
 * C-22); a profile upload is already small and served as is.
 */
export function Avatar({
  photo,
  picture,
  name,
  email,
  size = 32,
}: {
  photo?: string | null;
  picture?: string | null;
  name?: string | null;
  email?: string | null;
  size?: number;
}) {
  const isHead = Boolean(photo && (photo.startsWith('/media/heads/') || photo.startsWith('/images/')));
  const src = !photo ? null : isHead && IMAGE_CDN_ENABLED ? cdnImageUrl(photo, 160) : isHead ? headshotFallbackFor(photo) : photo;
  return <MemberAvatar photo={src} picture={picture} name={name} email={email} size={size} />;
}
