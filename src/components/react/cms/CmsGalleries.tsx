import { moveItem } from '@cloudkid-labs/sda-church-site-core/cms-reorder';
import { useEffect, useRef, useState } from 'react';
import { GalleryEditorMediaLayout, GalleryFeedback } from '@cloudkid-labs/sda-church-site-core/gallery';
import '@cloudkid-labs/sda-church-site-core/gallery.css';
import { useLanguage } from '../../../context/LanguageContext';
import { withBase } from '../../../lib/base';
import { johannesburgDate } from '../../../lib/cms/time';
import { emptyGalleryText, galleryPublishable, MAX_GALLERY_VIDEO_MB, MAX_GALLERY_VIDEO_SECONDS, MAX_GALLERY_VIDEOS, type GalleryDraft, type GalleryRecord, type GalleryText } from '../../../lib/gallery';
import { isValidSlug } from '../../../lib/cms/validate';
import { buttonAdd, buttonDanger, buttonPrimary, buttonSecondary, cardClass } from './ui';

const labels = {
  af: {
    heading: 'Fotogalerye', create: 'Nuwe galery', open: 'Maak galery oop', choose: 'Kies ’n galery',
    loading: 'Laai tans…', slugLabel: 'Kort URL-naam', slugHelp: 'Gebruik kleinletters, syfers en koppeltekens.',
    slug: 'Kies ’n kort URL-naam met kleinletters, syfers en koppeltekens, byvoorbeeld paasfees-2026.',
    title: 'Titel', date: 'Datum', add: 'Voeg JPEG- of PNG-foto’s by (tot 5 MB elk)',
    upload: 'Laai foto’s en video’s op', drop: 'Sleep lêers hierheen of klik om te kies',
    addVideo: `MP4-video’s: hoogstens ${MAX_GALLERY_VIDEO_SECONDS} sekondes en ${MAX_GALLERY_VIDEO_MB} MB elk.`,
    video: 'Video', part: 'Deel', 'video-unavailable': 'Die video kon nie verwerk word nie. Probeer weer.',
    'video-limit': `Hierdie galery kan hoogstens ${MAX_GALLERY_VIDEOS} video’s bevat.`,
    'video-type': 'Kies ’n geldige MP4-video.', 'video-duration': 'Verkort die video en probeer weer.',
    'video-size': 'Die video is te groot.',
    alt: 'Alternatiewe teks (opsioneel)', caption: 'Onderskrif (opsioneel)', cover: 'Voorbladfoto', photo: 'Foto',
    up: 'Skuif op', down: 'Skuif af', remove: 'Verwyder uit galery', retry: 'Probeer weer',
    save: 'Stoor konsep', publish: 'Publiseer', unpublish: 'Ontpubliseer', view: 'Besoek openbare galery',
    delete: 'Verwyder galery', deleteConfirm: 'Tik die kort URL-naam om te verwyder:',
    cancel: 'Kanselleer', deleted: 'Galery verwyder.',
    saving: 'Stoor tans…', publishing: 'Publiseer tans…', dismiss: 'Sluit kennisgewing',
    saved: 'Konsep gestoor.', live: 'Gepubliseer.', hidden: 'Galery ontpubliseer.',
    working: 'Besig…', ready: 'Gereed', pending: 'Wag', draft: 'Konsep',
    failed: 'Die versoek het misluk. Probeer weer.',
    conflict: 'Die galery het intussen verander. Kopieer jou ongestoorde wysigings en herlaai die galery.',
    'upload-rev': 'Herlaai die blad voordat jy foto’s oplaai.',
    invalid: 'Kontroleer die URL-naam, titels, datum en fotobesonderhede.',
    'publish-invalid': 'Vul albei titels in, kies ’n geldige datum en kies ’n voorbladfoto.',
    paused: 'Galerywysigings is tydelik opgeskort. Probeer later weer.',
    'transform-unavailable': 'Cloudflare kon die foto nie verwerk nie. Probeer weer.',
    'not-configured': 'Galeryberging of Cloudflare Images is nog nie opgestel nie.',
    size: 'Die foto mag hoogstens 5 MB wees.', type: 'Kies ’n geldige JPEG- of PNG-foto.',
    'photo-limit': 'Hierdie galery kan hoogstens 200 foto’s bevat.',
  },
  en: {
    heading: 'Photo galleries', create: 'New gallery', open: 'Open gallery', choose: 'Choose a gallery',
    loading: 'Loading…', slugLabel: 'URL slug', slugHelp: 'Use lowercase letters, numbers and hyphens.',
    slug: 'Choose a short URL slug with lowercase letters, numbers and hyphens, for example easter-2026.',
    title: 'Title', date: 'Date', add: 'Add JPEG or PNG photos (up to 5 MB each)',
    upload: 'Upload photos and videos', drop: 'Drag files here or click to choose',
    addVideo: `MP4 clips: up to ${MAX_GALLERY_VIDEO_SECONDS} seconds and ${MAX_GALLERY_VIDEO_MB} MB each.`,
    video: 'Video', part: 'Part', 'video-unavailable': 'The video could not be processed. Try again.',
    'video-limit': `A gallery can hold up to ${MAX_GALLERY_VIDEOS} videos.`,
    'video-type': 'Choose a valid MP4 video.', 'video-duration': 'Trim the video and try again.',
    'video-size': 'The video is too large.',
    alt: 'Alt text (optional)', caption: 'Caption (optional)', cover: 'Cover photo', photo: 'Photo',
    up: 'Move up', down: 'Move down', remove: 'Remove from gallery', retry: 'Retry',
    save: 'Save draft', publish: 'Publish', unpublish: 'Unpublish', view: 'Visit public gallery',
    delete: 'Delete gallery', deleteConfirm: 'Type the slug to confirm:',
    cancel: 'Cancel', deleted: 'Gallery deleted.',
    saving: 'Saving…', publishing: 'Publishing…', dismiss: 'Dismiss notification',
    saved: 'Draft saved.', live: 'Published.', hidden: 'Gallery unpublished.',
    working: 'Working…', ready: 'Ready', pending: 'Queued', draft: 'Draft',
    failed: 'The request failed. Try again.',
    conflict: 'The gallery changed while you were editing. Copy your unsaved changes and reopen the gallery.',
    'upload-rev': 'Reload the page before uploading photos.',
    invalid: 'Check the slug, titles, date and photo details.',
    'publish-invalid': 'Enter both titles, a valid date and a cover photo to publish.',
    paused: 'Gallery changes are temporarily paused. Try again later.',
    'transform-unavailable': 'Cloudflare could not process the photo. Try again.',
    'not-configured': 'Gallery storage or Cloudflare Images is not configured yet.',
    size: 'Photos must be 5 MB or smaller.', type: 'Choose a valid JPEG or PNG photo.',
    'photo-limit': 'A gallery can hold up to 200 photos.',
  },
} as const;

type Upload = { file: File; status: 'pending' | 'working' | 'ready' | 'failed'; error?: string };
type Api = { slugs?: string[]; gallery?: GalleryRecord; outcome?: string };
const endpoint = (slug?: string) => withBase('/api/cms/galleries') + (slug === undefined ? '' : '?slug=' + encodeURIComponent(slug));
const inputClass = 'w-full rounded-lg border border-subtle bg-white p-2 text-ink';
const newDraft = (): GalleryDraft => ({ title: emptyGalleryText(), date: johannesburgDate(new Date()), cover: '', photos: [] });

async function call(url: string, init?: RequestInit) {
  const response = await fetch(url, init);
  const result = await response.json() as Api;
  if (!response.ok) throw new Error(result.outcome ?? 'failed');
  return result;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : 'failed';
}

function BilingualInputs({ label, value, onChange, max }: {
  label: string; value: GalleryText; onChange: (value: GalleryText) => void; max: number;
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {(['af', 'en'] as const).map(locale => (
        <label key={locale} className="grid gap-1">
          {label} ({locale === 'af' ? 'Afrikaans' : 'English'})
          <input className={inputClass} maxLength={max} lang={locale} value={value[locale]}
            onChange={event => onChange({ ...value, [locale]: event.target.value })} />
        </label>
      ))}
    </div>
  );
}

export function CmsGalleries() {
  const { lang } = useLanguage();
  const copy = labels[lang];
  const [slugs, setSlugs] = useState<string[] | null>(null);
  const [selected, setSelected] = useState('');
  const [open, setOpen] = useState(false);
  const [record, setRecord] = useState<GalleryRecord | null>(null);
  const [slug, setSlug] = useState('');
  const [draft, setDraft] = useState(newDraft);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [uploadStale, setUploadStale] = useState(false);
  const uploadGate = useRef({ busy: false, stale: false });
  const [notice, setNotice] = useState('');
  const [pendingAction, setPendingAction] = useState<'save' | 'publish' | null>(null);
  const [actionError, setActionError] = useState('');
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState('');

  function translate(key: string) {
    return Object.hasOwn(copy, key) ? copy[key as keyof typeof copy] : copy.failed;
  }

  useEffect(() => {
    const controller = new AbortController();
    call(endpoint(), { signal: controller.signal }).then(result => setSlugs(result.slugs ?? []))
      .catch(e => { if (!controller.signal.aborted) setError(message(e)); });
    return () => controller.abort();
  }, []);

  function load(next: GalleryRecord | null) {
    setRecord(next);
    setDraft(next?.draft ?? newDraft());
    setSlug(next?.slug ?? '');
    setConfirming(false);
    setTyped('');
    setOpen(true);
  }

  async function run(action: () => Promise<void>, feedback?: 'save' | 'publish') {
    if (uploadGate.current.busy) return;
    uploadGate.current.busy = true;
    setError('');
    setNotice('');
    setActionError('');
    setPendingAction(feedback ?? null);
    setBusy(true);
    try { await action(); } catch (e) {
      if (feedback) setActionError(message(e));
      else setError(message(e));
    } finally {
      uploadGate.current.busy = false;
      setPendingAction(null);
      setBusy(false);
    }
  }

  function latchUploadStale(stale: boolean) {
    uploadGate.current.stale = stale;
    setUploadStale(stale);
  }

  function canUpload() {
    return !!record && !!slugs && !uploadGate.current.busy && !uploadGate.current.stale;
  }

  function mutate(url: string, init: RequestInit) {
    return call(url, init).catch(error => {
      const reason = message(error);
      if (reason !== 'conflict' && reason !== 'not-found') throw error;
      latchUploadStale(true);
      setUploads(previous => previous.map(item => item.status !== 'ready'
        ? { ...item, status: 'failed', error: 'conflict' } : item));
      throw new Error('conflict');
    });
  }

  async function save() {
    if (record && JSON.stringify(draft) === JSON.stringify(record.draft)) return record;
    const { gallery } = await mutate(endpoint(slug), {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rev: record?.rev ?? 0, draft }),
    });
    if (!gallery) throw new Error('failed');
    load(gallery);
    setSelected(gallery.slug);
    setSlugs(items => items?.includes(gallery.slug) ? items : [...(items ?? []), gallery.slug].sort());
    return gallery;
  }

  function publication(action: 'publish' | 'unpublish') {
    return run(async () => {
      const base = action === 'publish' ? await save() : record;
      if (!base) return;
      const { gallery } = await mutate(endpoint(base.slug), {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rev: base.rev, action }),
      });
      if (!gallery) throw new Error('failed');
      if (action === 'publish') load(gallery);
      else setRecord(gallery);
      setNotice(action === 'publish' ? 'live' : 'hidden');
    }, action === 'publish' ? 'publish' : undefined);
  }

  function removeGallery() {
    return run(async () => {
      if (!record) return;
      await mutate(endpoint(record.slug), {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rev: record.rev, action: 'delete' }),
      });
      setSlugs(items => items?.filter(item => item !== record.slug) ?? []);
      setRecord(null);
      setSelected('');
      setOpen(false);
      setUploads([]);
      setConfirming(false);
      setTyped('');
      setNotice('deleted');
    });
  }

  function uploadFiles(batch: Upload[], start: number) {
    if (!canUpload()) return;
    setUploads(batch);
    return run(async () => {
      let saved = await save();
      for (let i = start; i < batch.length; i++) {
        const upload = batch[i];
        if (upload.status !== 'pending') continue;
        const mark = (status: Upload['status'], error?: string) => {
          setUploads(previous => previous.map((item, index) => index === i ? { ...item, status, error } : item));
        };
        mark('working');
        try {
          const isVideo = upload.file.type === 'video/mp4' || /\.mp4$/i.test(upload.file.name);
          const { gallery } = await mutate(endpoint(saved.slug) + '&rev=' + saved.rev + (isVideo ? '&kind=video' : ''), { method: 'POST', body: upload.file });
          if (!gallery) throw new Error('failed');
          saved = gallery;
          load(gallery);
          mark('ready');
        } catch (e) {
          if (uploadGate.current.stale) throw e;
          mark('failed', message(e));
        }
      }
    }).catch(() => {});
  }

  function addFiles(files: FileList | File[]) {
    const batch: Upload[] = Array.from(files, file => ({ file, status: 'pending' }));
    if (batch.length) void uploadFiles(batch, 0);
  }

  function move(index: number, direction: -1 | 1) {
    const photos = moveItem(draft.photos, index, direction);
    if (photos !== draft.photos) setDraft({ ...draft, photos });
  }

  function remove(id: string) {
    const photos = draft.photos.filter(photo => photo.id !== id);
    setDraft({ ...draft, photos, cover: draft.cover === id ? photos[0]?.id ?? '' : draft.cover });
  }

  const publishable = galleryPublishable(draft);
  const toast = notice === 'saved' || notice === 'live';
  const uploadDisabled = busy || uploadStale || !slugs;

  return (
    <section className={cardClass} aria-label={copy.heading}>
      <h2 className="mb-4 font-serif text-2xl text-navy">{copy.heading}</h2>
      {!slugs && !error && <p role="status">{copy.loading}</p>}
      {uploadStale && <p role="alert" className="mb-3 font-bold text-ink">{copy.conflict}</p>}
      {error && !(uploadStale && error === 'conflict') &&
        <p role="alert" className="mb-3 font-bold text-ink">{translate(error)}</p>}
      {notice && !toast && <p role="status" className="mb-3">{translate(notice)}</p>}
      <GalleryFeedback status={toast ? translate(notice) : undefined}
        error={actionError ? translate(actionError) : undefined} dismissLabel={copy.dismiss}
        onDismiss={() => { setNotice(''); setActionError(''); }} />
      <fieldset disabled={busy || !slugs} aria-busy={busy} className="min-w-0 space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label={copy.choose} value={selected} className="rounded-lg border border-subtle bg-white p-2"
            onChange={event => setSelected(event.target.value)}>
            <option value="">{copy.choose}</option>
            {slugs?.map(item => <option key={item}>{item}</option>)}
          </select>
          <button type="button" className={buttonSecondary} disabled={!selected} onClick={() => run(async () => {
            const { gallery } = await call(endpoint(selected));
            if (!gallery) throw new Error('failed');
            setUploads([]);
            load(gallery);
            latchUploadStale(false);
          })}>{copy.open}</button>
          <button type="button" className={buttonSecondary} onClick={() => {
            latchUploadStale(false);
            setUploads([]);
            setError('');
            setNotice('');
            setActionError('');
            setSelected('');
            load(null);
          }}>{copy.create}</button>
        </div>
        {open && (
          <div className="space-y-4">
            <p>{record?.published ? copy.live : copy.draft}</p>
            <label className="grid gap-1">
              {copy.slugLabel}
              <input className={inputClass} value={slug} maxLength={60} readOnly={!!record}
                aria-invalid={(slug !== '' && !isValidSlug(slug)) || undefined}
                onChange={event => setSlug(event.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))} />
              {!record && <small>{copy.slugHelp}</small>}
            </label>
            <BilingualInputs label={copy.title} value={draft.title} max={120} onChange={title => setDraft({ ...draft, title })} />
            <GalleryEditorMediaLayout
              className="space-y-4"
              date={
                <label className="grid gap-1">{copy.date}
                  <input className={inputClass} type="date" value={draft.date}
                    onChange={event => setDraft({ ...draft, date: event.target.value })} />
                </label>
              }
              actions={
                <>
                  {record && !publishable && <p className="text-sm text-slate">{copy['publish-invalid']}</p>}
                  <div className="flex flex-wrap items-center gap-2">
                    <button type="button" className={buttonPrimary} onClick={() => run(async () => { await save(); setNotice('saved'); }, 'save')}>{pendingAction === 'save' ? copy.saving : copy.save}</button>
                    {record && <button type="button" className={buttonSecondary} disabled={!publishable} onClick={() => publication('publish')}>{pendingAction === 'publish' ? copy.publishing : copy.publish}</button>}
                    {record?.published && (
                      <>
                        <button type="button" className={buttonSecondary} onClick={() => publication('unpublish')}>{copy.unpublish}</button>
                        <a className="font-bold underline" href={withBase('/gallery/' + slug + '/')}>{copy.view}</a>
                      </>
                    )}
                    {record && (confirming ? (
                      <span className="flex flex-wrap items-end gap-2">
                        <label className="grid gap-1">{copy.deleteConfirm}
                          <input className={inputClass} value={typed} autoComplete="off"
                            onChange={event => setTyped(event.target.value)} />
                        </label>
                        <button type="button" className={buttonDanger} disabled={typed !== slug} onClick={() => void removeGallery()}>{copy.delete}</button>
                        <button type="button" className={buttonSecondary} onClick={() => { setConfirming(false); setTyped(''); }}>{copy.cancel}</button>
                      </span>
                    ) : (
                      <button type="button" className={buttonDanger} onClick={() => { setTyped(''); setConfirming(true); }}>{copy.delete}</button>
                    ))}
                  </div>
                </>
              }
              upload={record && (
                  <div className="space-y-2">
                    <p>{copy.add}</p>
                    <p>{copy.addVideo}</p>
                    <div
                      onClick={() => { if (canUpload()) fileInput.current?.click(); }}
                      onDragOver={event => {
                        event.preventDefault();
                        if (canUpload()) setDragging(true);
                      }}
                      onDragLeave={() => setDragging(false)}
                      onDrop={event => {
                        event.preventDefault();
                        setDragging(false);
                        addFiles(event.dataTransfer.files);
                      }}
                      className={`grid justify-items-center gap-2 rounded-xl border-2 border-dashed p-6 text-center text-[13.5px] transition-colors ${uploadDisabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'} ${dragging && !uploadDisabled ? 'border-orange bg-orange/10' : 'border-strong'}`}
                    >
                      {/* One click handler on the zone; the button's click bubbles to it, so Tab + Enter also opens the picker.
                          The input stops its own click so the picker does not re-trigger the zone handler. */}
                      <button type="button" className={buttonAdd} disabled={uploadDisabled}>{copy.upload}</button>
                      <span>{copy.drop}</span>
                      <input ref={fileInput} type="file" multiple accept="image/jpeg,image/png,video/mp4,.mp4" className="sr-only" disabled={uploadDisabled}
                        onClick={event => event.stopPropagation()}
                        onChange={event => {
                          // Snapshot before clearing: input.value = '' empties the live FileList.
                          const files = Array.from(event.target.files ?? []);
                          event.target.value = '';
                          addFiles(files);
                        }} />
                    </div>
                  </div>
                )}
            >
              {!!uploads.length && (
                <ul className="space-y-1" aria-live="polite">
                  {uploads.map((upload, index) => (
                    <li key={index}>
                      {upload.file.name} · {translate(upload.error ?? upload.status)}{' '}
                      {(upload.status === 'failed' || upload.status === 'pending') && (
                        <button type="button" className="font-bold underline" disabled={uploadDisabled} onClick={() => {
                          void uploadFiles(uploads.map((item, i) => i === index ? { ...item, status: 'pending' } : item), index);
                        }}>{copy.retry}</button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {draft.photos.map((photo, index) => (
                <fieldset key={photo.id} className="min-w-0 space-y-3 rounded-lg border border-subtle p-3">
                  <legend className="px-1 font-bold">{copy.photo} {index + 1}</legend>
                  <img className="h-28 w-auto rounded" src={withBase('/api/cms/gallery-photo') +
                    '?slug=' + encodeURIComponent(slug) + '&id=' + photo.id} alt={photo.alt[lang]} loading="lazy" />
                  <BilingualInputs label={copy.alt} value={photo.alt} max={240} onChange={alt => {
                    setDraft({ ...draft, photos: draft.photos.map(item => item.id === photo.id ? { ...item, alt } : item) });
                  }} />
                  <BilingualInputs label={copy.caption} value={photo.caption} max={400} onChange={caption => {
                    setDraft({ ...draft, photos: draft.photos.map(item => item.id === photo.id ? { ...item, caption } : item) });
                  }} />
                  <label className="flex items-center gap-2">
                    <input type="radio" name="gallery-cover" checked={draft.cover === photo.id}
                      onChange={() => setDraft({ ...draft, cover: photo.id })} />{copy.cover}
                  </label>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className={buttonSecondary} disabled={!index} onClick={() => move(index, -1)}>{copy.up}</button>
                    <button type="button" className={buttonSecondary} disabled={index === draft.photos.length - 1} onClick={() => move(index, 1)}>{copy.down}</button>
                    <button type="button" className={buttonSecondary} onClick={() => remove(photo.id)}>{copy.remove}</button>
                  </div>
                </fieldset>
              ))}
              {draft.videos?.map((clip, index) => (
                <fieldset key={clip.id} className="min-w-0 space-y-3 rounded-lg border border-subtle p-3">
                  <legend className="px-1 font-bold">{copy.video} {index + 1}</legend>
                  {Array.from({ length: clip.parts ?? 1 }, (_, i) => (
                    <video key={i} className="max-h-48 w-full max-w-sm rounded bg-black" controls playsInline preload="none"
                      aria-label={(clip.caption[lang] || `${copy.video} ${index + 1}`) + ((clip.parts ?? 1) > 1 ? ` · ${copy.part} ${i + 1}` : '')}
                      src={withBase('/api/cms/gallery-video') + '?slug=' + encodeURIComponent(slug) + '&id=' + clip.id + (i ? '&part=' + (i + 1) : '')} />
                  ))}
                  <BilingualInputs label={copy.caption} value={clip.caption} max={400} onChange={caption => {
                    setDraft({ ...draft, videos: draft.videos?.map(item => item.id === clip.id ? { ...item, caption } : item) });
                  }} />
                  <button type="button" className={buttonSecondary}
                    onClick={() => setDraft({ ...draft, videos: draft.videos?.filter(item => item.id !== clip.id) })}>{copy.remove}</button>
                </fieldset>
              ))}
            </GalleryEditorMediaLayout>
          </div>
        )}
      </fieldset>
    </section>
  );
}
