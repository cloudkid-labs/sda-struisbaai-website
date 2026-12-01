import { useCallback, useEffect, useState } from 'react';
import { useLanguage } from '../../context/LanguageContext';
import { boardCopy, type BoardCopy } from '../../data/boardCopy';
import { BOARD_MAIL_ADDRESS } from '../../lib/mailSettings';
import { awaitingAnswer, isUnread } from '../../lib/mailUnread';

type Phase = 'loading' | 'signed-out' | 'ready';
type View = 'inbox' | 'sent' | 'trash' | 'write';
type StorageOutcome = 'mail-conflict' | 'mailbox-limit';
type LoadError = StorageOutcome | 'network' | false;
type FilingNotice = 'sentNotInThread' | 'sentNotInSent' | 'sentNotInEither';
type SendOutcome = StorageOutcome | 'invalid' | 'unauthorised' | 'forbidden' | 'not-allowed' | 'not-configured' | 'send-error' | 'trash' | 'network' | 'restore';

function storageOutcome(value: unknown): StorageOutcome | null {
  return value === 'mail-conflict' || value === 'mailbox-limit' ? value : null;
}

async function readMail<T>(response: Response): Promise<T> {
  const data = (await response.json()) as T & { outcome?: unknown };
  if (!response.ok) throw new Error(storageOutcome(data?.outcome) ?? 'network');
  return data;
}

function loadError(error: unknown): Exclude<LoadError, false> {
  return storageOutcome(error instanceof Error && error.message) ?? 'network';
}

type ThreadReply = { by: string; at: string; body?: string; inbound?: boolean };
type ThreadSummary = {
  id: string;
  submittedAt: string;
  topic: string;
  name: string;
  email: string | null;
  phone: string | null;
  lang: string;
  subject?: string;
  replies: ThreadReply[];
  trashedAt?: string;
  readAt?: string;
};
/** `replyAs`: the address the Worker will answer from (replyAddressFor). */
type Thread = ThreadSummary & { message: string; replyAs: string };
type SentSummary = {
  id: string;
  at: string;
  by: string;
  from: string;
  to: string[];
  subject: string;
  kind: 'compose' | 'reply';
  threadId: string | null;
  trashedAt?: string;
};
type SentItem = SentSummary & { body: string };

type TrashItem = {
  id: string;
  from: string;
  contact: string;
  subject: string;
  date: string;
  source: 'inbox' | 'sent';
};

const inputClass =
  'w-full rounded-card border border-subtle bg-white px-4 py-2.5 text-[15px] text-ink placeholder:text-slate/60';

function displayEmailText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n(?:[ \t]*\n){2,}/g, '\n\n')
    .trim();
}

/**
 * The inbox as two queues: unanswered threads under New, answered ones under
 * Replied. Answering moves the thread — the reply count is the state, so no
 * separate read/unread flag exists to drift out of step with it.
 */
function ThreadSections({
  threads,
  topicLabel,
  fmtDate,
  openMessage,
  t,
}: {
  threads: ThreadSummary[];
  topicLabel: (topic: string) => string;
  fmtDate: (iso: string) => string;
  openMessage: (id: string) => void;
  t: BoardCopy;
}) {
  // New: the visitor spoke last (the enquiry, or an emailed answer).
  const fresh = threads.filter(awaitingAnswer);
  const done = threads.filter((x) => !awaitingAnswer(x));
  const table = (items: ThreadSummary[], answered: boolean) => (
    <table className="w-full border-collapse text-left">
      <thead>
        <tr className="border-b border-subtle text-[13px] text-slate">
          <th scope="col" className="py-2 pr-3 font-bold">{t.colItem}</th>
          <th scope="col" className="py-2 pr-3 font-bold">{t.colTopic}</th>
          <th scope="col" className="py-2 pr-3 font-bold">{t.colDate}</th>
          <th scope="col" className="py-2 font-bold">
            <span className="sr-only">{t.replyAction}</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {items.map((x) => (
          <tr key={`${x.id}:${x.submittedAt}`} className="border-b border-subtle">
            <td className="py-3 pr-3">
              {isUnread(x) && (
                <span aria-hidden="true" className="mr-1.5 inline-block size-2 rounded-full bg-orange align-middle" />
              )}
              <button
                type="button"
                onClick={() => openMessage(x.id)}
                className="text-left font-bold text-navy underline"
              >
                {x.name}
                {isUnread(x) && <span className="sr-only"> ({t.unreadRow})</span>}
              </button>
              <span className="block text-[13px] text-slate">{x.email ?? x.phone ?? ''}</span>
              {answered && (
                <span className="mt-1.5 inline-block rounded-pill bg-orange px-2.5 py-0.5 text-[12px] font-bold text-ink">
                  {t.sectionReplied}
                </span>
              )}
            </td>
            <td className="py-3 pr-3 text-[14px]">{topicLabel(x.topic)}</td>
            <td className="tabular-nums py-3 pr-3 text-[14px] text-slate">{fmtDate(x.submittedAt)}</td>
            <td className="py-3 text-right">
              <button
                type="button"
                onClick={() => openMessage(x.id)}
                className="rounded-pill border-[1.5px] border-navy px-4 py-1.5 text-[13px] font-bold text-navy transition-colors hover:bg-navy hover:text-white"
              >
                {t.replyAction}
              </button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
  return (
    <div>
      <h2 className="mb-2 font-serif text-xl font-medium text-ink">{t.sectionNew}</h2>
      {fresh.length > 0 ? (
        table(fresh, false)
      ) : (
        <p className="mb-8 text-[14.5px] text-slate">{t.emptyHeading}</p>
      )}
      <h2 className="mb-2 mt-10 font-serif text-xl font-medium text-ink">{t.sectionReplied}</h2>
      {done.length > 0 ? (
        table(done, true)
      ) : (
        <p className="text-[14.5px] text-slate">{t.emptyReplied}</p>
      )}
    </div>
  );
}

/**
 * The board's inbox: visitor submissions in a queue, each thread readable and
 * answerable from the page, plus the compose form beside it. Standard
 * list-detail; the view and the open thread live in the URL so a refresh or
 * a shared link lands in the same place.
 *
 * Rendered inside the members area (MembersPage), which owns the page chrome,
 * the heading and the signed-in row. `onUnread` reports the count of
 * unanswered threads for the shell's Board mail badge.
 */
export function BoardMail({ onUnread }: { onUnread?: (count: number) => void }) {
  const { lang } = useLanguage();
  const t = boardCopy[lang];
  const [phase, setPhase] = useState<Phase>('loading');
  const [email, setEmail] = useState('');
  const [isAdmin, setIsAdmin] = useState(false);
  const [allowedSenders, setAllowedSenders] = useState<string[]>([]);
  const [view, setView] = useState<View>('inbox');
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [threadsError, setThreadsError] = useState<LoadError>(false);
  const [threadsLoading, setThreadsLoading] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [openThread, setOpenThread] = useState<Thread | null>(null);
  const [openError, setOpenError] = useState<LoadError>(false);
  const [sentItems, setSentItems] = useState<SentSummary[]>([]);
  const [sentError, setSentError] = useState<LoadError>(false);
  const [sentLoading, setSentLoading] = useState(false);
  const [openSentId, setOpenSentId] = useState<string | null>(null);
  const [openSent, setOpenSent] = useState<SentItem | null>(null);
  const [openSentError, setOpenSentError] = useState<LoadError>(false);
  const [sentThread, setSentThread] = useState<Thread | null>(null);
  const [reply, setReply] = useState('');
  const [replySending, setReplySending] = useState(false);
  const [replyError, setReplyError] = useState<SendOutcome | null>(null);
  const [replyNotice, setReplyNotice] = useState<{ id: string; copy: FilingNotice } | null>(null);
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [armedId, setArmedId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<SendOutcome | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<false | 'sent' | 'sent-not-filed'>(false);
  const [error, setError] = useState<SendOutcome | null>(null);
  const [trashItems, setTrashItems] = useState<TrashItem[]>([]);
  const [trashLoading, setTrashLoading] = useState(false);
  const [trashError, setTrashError] = useState<LoadError>(false);

  const topicLabel = (topic: string) =>
    topic === 'bible-study' ? t.topicBibleStudy : topic === 'email' ? 'Email' : t.topicConnect;

  const fmtDate = (iso: string) => {
    try {
      return new Date(iso).toLocaleString(lang === 'af' ? 'af-ZA' : 'en-ZA', {
        dateStyle: 'medium',
        timeStyle: 'short',
      });
    } catch {
      return iso;
    }
  };

  const showView = useCallback((v: View, id: string | null = null) => {
    setView(v);
    setDeleteError(null);
    setOpenId(v === 'inbox' ? id : null);
    setOpenSentId(v === 'sent' ? id : null);
    const params = new URLSearchParams(window.location.search);
    params.set('view', v);
    if (v === 'inbox' && id) params.set('msg', id);
    else params.delete('msg');
    if (v === 'sent' && id) params.set('smsg', id);
    else params.delete('smsg');
    window.history.replaceState(null, '', `${window.location.pathname}?${params}`);
  }, []);
  const loadInbox = useCallback(async () => {
    setThreadsLoading(true);
    setThreadsError(false);
    try {
      const res = await fetch('/api/mail/inbox', { cache: 'no-store', headers: { Accept: 'application/json' } });
      const data = await readMail<{ items?: ThreadSummary[] }>(res);
      setThreads(data.items ?? []);
    } catch (error) {
      setThreadsError(loadError(error));
    } finally {
      setThreadsLoading(false);
    }
  }, []);

  const loadSent = useCallback(async () => {
    setSentLoading(true);
    setSentError(false);
    try {
      const res = await fetch('/api/mail/sent', { cache: 'no-store', headers: { Accept: 'application/json' } });
      const data = await readMail<{ items?: SentSummary[] }>(res);
      setSentItems(data.items ?? []);
    } catch (error) {
      setSentError(loadError(error));
    } finally {
      setSentLoading(false);
    }
  }, []);

  const loadTrash = useCallback(async () => {
    setTrashLoading(true);
    setTrashError(false);
    try {
      const [inbox, sent] = await Promise.all([
        fetch('/api/mail/inbox?trashed=1', { cache: 'no-store', headers: { Accept: 'application/json' } })
          .then(readMail<{ items?: ThreadSummary[] }>),
        fetch('/api/mail/sent?trashed=1', { cache: 'no-store', headers: { Accept: 'application/json' } })
          .then(readMail<{ items?: SentSummary[] }>),
      ]);
      const rows: TrashItem[] = [
        ...(inbox.items ?? []).map((x) => ({
          id: x.id,
          from: x.name,
          contact: x.email ?? x.phone ?? '',
          subject: topicLabel(x.topic),
          date: x.submittedAt,
          source: 'inbox' as const,
        })),
        ...(sent.items ?? []).map((x) => ({
          id: x.id,
          from: x.from,
          contact: x.to.join(', '),
          subject: x.subject,
          date: x.at,
          source: 'sent' as const,
        })),
      ];
      rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
      setTrashItems(rows);
    } catch (error) {
      setTrashError(loadError(error));
    } finally {
      setTrashLoading(false);
    }
  }, [topicLabel]);

  const openSentMessage = useCallback(
    async (id: string) => {
      showView('sent', id);
      setOpenSent(null);
      setSentThread(null);
      setOpenSentError(false);
      try {
        const res = await fetch(`/api/mail/sent?id=${encodeURIComponent(id)}`, {
          headers: { Accept: 'application/json' },
        });
        const data = await readMail<{ item?: SentItem }>(res);
        setOpenSent(data.item ?? null);
        // Replies read best against the thread they answered: pull the full
        // original so the Sent view carries the whole conversation, not just
        // the outgoing half.
        if (data.item?.threadId) {
          try {
            const tres = await fetch(`/api/mail/message?id=${encodeURIComponent(data.item.threadId)}`, {
              headers: { Accept: 'application/json' },
            });
            if (tres.ok) {
              const tdata = (await tres.json()) as { item?: Thread };
              setSentThread(tdata.item ?? null);
            }
          } catch {
            // Thread gone (deleted) while the sent copy survives — the sent
            // half still renders on its own.
          }
        }
      } catch (error) {
        setOpenSentError(loadError(error));
      }
    },
    [showView],
  );

  const openMessage = useCallback(
    async (id: string) => {
      showView('inbox', id);
      setOpenThread(null);
      setOpenError(false);
      setDeleteArmed(false);
      setDeleteError(null);
      try {
        const res = await fetch(`/api/mail/message?id=${encodeURIComponent(id)}`, {
          headers: { Accept: 'application/json' },
        });
        const data = await readMail<{ item?: Thread }>(res);
        setOpenThread(data.item ?? null);
        // Opened is read: the badges drop now, not on the next list load.
        const readAt = data.item?.readAt;
        if (readAt) setThreads((list) => list.map((x) => (x.id === id && !x.readAt ? { ...x, readAt } : x)));
      } catch (error) {
        setOpenError(loadError(error));
      }
    },
    [showView],
  );

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/mail/session', { headers: { Accept: 'application/json' } });
        if (!res.ok) {
          if (res.status === 503) setError('not-configured');
          setPhase('signed-out');
          return;
        }
        const data = (await res.json()) as { email?: string; admin?: boolean; allowedFrom?: string[] };
        setEmail(data.email ?? '');
        setIsAdmin(data.admin === true);
        const allowed = Array.isArray(data.allowedFrom) ? data.allowedFrom : [];
        setAllowedSenders(allowed);
        setFrom(allowed.includes(BOARD_MAIL_ADDRESS) ? BOARD_MAIL_ADDRESS : '');
        setPhase('ready');
        const params = new URLSearchParams(window.location.search);
        const msg = params.get('msg');
        const smsg = params.get('smsg');
        await loadInbox();
        await loadSent();
        await loadTrash();
        if (msg) await openMessage(msg);
        else if (smsg) await openSentMessage(smsg);
        else if (params.get('view') === 'write') setView('write');
        else if (params.get('view') === 'sent') setView('sent');
      } catch {
        setPhase('signed-out');
      }
    })();
  }, [loadInbox, loadSent, openMessage, openSentMessage]);


  /** Admin-only: trashes the open thread, or permanently deletes it from the trash. */
  async function deleteThread() {
    if (!openThread && !openSent) return;
    if (openThread && openThread.trashedAt) {
      await permanentDelete(openThread.id, 'inbox');
      return;
    }
    if (openSent && openSent.trashedAt) {
      await permanentDelete(openSent.id, 'sent');
      return;
    }
    if (!deleteArmed) {
      setDeleteError(null);
      setArmedId(openThread?.id ?? openSent?.id ?? null);
      setDeleteArmed(true);
      return;
    }
    const id = (openThread?.id ?? openSent?.id) as string;
    const source = openThread ? 'inbox' : 'sent';
    setDeletingId(id);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/mail/trash?id=${encodeURIComponent(id)}`, { method: 'PUT' });
      const data = (await res.json().catch(() => ({}))) as { outcome?: string };
      if (res.ok) {
        const itemId = id!;
        setThreads((ts) => ts.filter((x) => x.id !== itemId));
        setSentItems((ts) => ts.filter((x) => x.id !== itemId));
        setOpenThread(null);
        setOpenSent(null);
        setOpenId(null);
        setOpenSentId(null);
        setDeleteArmed(false);
        setArmedId(null);
        const params = new URLSearchParams(window.location.search);
        params.delete('msg');
        params.delete('smsg');
        window.history.replaceState(null, '', `${window.location.pathname}?${params}`);
      } else if (data.outcome === 'unauthorised') {
        setDeleteError('unauthorised');
        setPhase('signed-out');
      } else if (data.outcome === 'forbidden') {
        setDeleteError('forbidden');
      } else if (data.outcome === 'not-configured') {
        setDeleteError('not-configured');
      } else {
        setDeleteError(storageOutcome(data.outcome) ?? 'trash');
      }
    } catch {
      setDeleteError('network');
    } finally {
      setDeletingId(null);
      setDeleting(false);
    }
  }

  async function restoreThread(id: string, source: 'inbox' | 'sent') {
    setDeletingId(id);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/mail/trash?id=${encodeURIComponent(id)}&restore=1`, { method: 'PUT' });
      if (res.ok) {
        setThreads((ts) => ts.map((x) => x.id === id ? { ...x, trashedAt: undefined } : x));
        setSentItems((ts) => ts.map((x) => x.id === id ? { ...x, trashedAt: undefined } : x));
        setOpenThread(openThread?.id === id ? null : openThread);
        setOpenSent(openSent?.id === id ? null : openSent);
        setOpenId(null);
        setOpenSentId(null);
        void loadTrash();
      } else {
        const data = (await res.json().catch(() => ({}))) as { outcome?: string };
        setDeleteError(storageOutcome(data.outcome) ?? (data.outcome === 'forbidden' ? 'forbidden' : 'restore'));
      }
    } catch {
      setDeleteError('network');
    } finally {
      setDeletingId(null);
    }
  }

  async function permanentDelete(id: string, source: 'inbox' | 'sent') {
    if (!window.confirm(t.deletePermanentlyConfirm)) return;
    setDeletingId(id);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/mail/message?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (res.ok) {
        setThreads((ts) => ts.filter((x) => x.id !== id));
        setSentItems((ts) => ts.filter((x) => x.id !== id));
        setOpenThread(null);
        setOpenSent(null);
        setOpenId(null);
        setOpenSentId(null);
      } else {
        const data = (await res.json().catch(() => ({}))) as { outcome?: string };
        setDeleteError(storageOutcome(data.outcome) ?? (data.outcome === 'forbidden' ? 'forbidden' : 'trash'));
      }
    } catch {
      setDeleteError('network');
    } finally {
      setDeletingId(null);
    }
  }

  async function sendReply(e: React.FormEvent) {
    e.preventDefault();
    if (!openThread || replySending || !reply.trim()) return;
    setReplySending(true);
    setReplyError(null);
    setReplyNotice(null);
    try {
      const res = await fetch('/api/mail/reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: openThread.id, body: reply }),
      });
      const data = (await res.json().catch(() => ({}))) as { outcome?: string; threadFiled?: boolean; sentFiled?: boolean };
      if (res.ok && (data.outcome === 'sent' || data.outcome === 'sent-not-filed')) {
        setReply('');
        const threadFiled = data.outcome === 'sent' || data.threadFiled === true;
        if (threadFiled) {
          const entry = { by: email, at: new Date().toISOString(), body: reply };
          setOpenThread((thread) => thread?.id === openThread.id ? { ...thread, replies: [...thread.replies, entry] } : thread);
          setThreads((ts) =>
            ts.map((x) => x.id === openThread.id ? { ...x, replies: [...x.replies, entry] } : x),
          );
        }
        if (data.outcome === 'sent-not-filed') {
          const copy = threadFiled ? 'sentNotInSent' : data.sentFiled ? 'sentNotInThread' : 'sentNotInEither';
          setReplyNotice({ id: openThread.id, copy });
        }
      } else if (data.outcome === 'unauthorised') {
        setReplyError('unauthorised');
        setPhase('signed-out');
      } else if (data.outcome === 'not-configured') {
        setReplyError('not-configured');
      } else if (data.outcome === 'send-error') {
        setReplyError('send-error');
      } else if (data.outcome === 'not-allowed') {
        setReplyError('not-allowed');
      } else {
        setReplyError(storageOutcome(data.outcome) ?? 'invalid');
      }
    } catch {
      setReplyError('network');
    } finally {
      setReplySending(false);
    }
  }

  async function send(e: React.FormEvent) {
    e.preventDefault();
    if (!allowedSenders.includes(from)) return;
    setSending(true);
    setError(null);
    setSent(false);
    const recipients = to.split(',').map((s) => s.trim()).filter(Boolean);
    try {
      const res = await fetch('/api/mail/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to: recipients, subject, body }),
      });
      const data = (await res.json().catch(() => ({}))) as { outcome?: string };
      if (res.ok && (data.outcome === 'sent' || data.outcome === 'sent-not-filed')) {
        setSent(data.outcome);
      } else if (data.outcome === 'unauthorised') {
        setError('unauthorised');
        setPhase('signed-out');
      } else if (data.outcome === 'not-configured') {
        setError('not-configured');
      } else if (data.outcome === 'send-error') {
        setError('send-error');
      } else if (data.outcome === 'not-allowed') {
        setError('not-allowed');
      } else {
        setError('invalid');
      }
    } catch {
      setError('network');
    } finally {
      setSending(false);
    }
  }

  const errorText: Record<SendOutcome, string> = {
    invalid: t.errValidation,
    unauthorised: t.errUnauthorised,
    forbidden: t.errForbidden,
    'not-allowed': t.errNotAllowed,
    'not-configured': t.errNotConfigured,
    'send-error': t.errSend,
    'mail-conflict': t.errMailConflict,
    'mailbox-limit': t.errMailboxLimit,
    trash: t.errTrash,
    restore: t.errRestore,
    network: t.errNetwork,
  };

  /**
   * Unanswered threads are the "new" ones — the reply count is the state,
   * see ThreadSections. The members shell shows this on its Board mail tab.
   */
  const unread = threads.filter(isUnread).length;
  useEffect(() => {
    if (phase === 'ready' && !threadsLoading && !threadsError) onUnread?.(unread);
  }, [phase, threadsLoading, threadsError, unread, onUnread]);

  return (
    <div>
          {phase === 'loading' && (
            <div aria-hidden="true" className="grid gap-3">
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-16 rounded-card border border-subtle bg-cream-card" />
              ))}
            </div>
          )}

          {phase === 'signed-out' && (
            <div>
              {error && (
                <p className="mb-5 rounded-card border border-subtle bg-cream-card px-4 py-3 text-[14.5px] text-slate">
                  {errorText[error]}
                </p>
              )}
              <a
                href="/auth/login"
                className="inline-flex items-center gap-2 rounded-pill bg-navy px-6 py-3 text-[14px] font-bold text-white transition-colors hover:bg-ink"
              >
                {t.signIn}
              </a>
              <p className="mt-4 text-[13.5px] text-slate">{t.signInHint}</p>
            </div>
          )}

          {phase === 'ready' && (
            <div>
              <div role="tablist" aria-label={t.inboxTabs} className="mb-6 flex flex-wrap gap-2">
                {(['inbox', 'sent', 'trash', 'write'] as View[]).map((v) => (
                  <button
                    key={v}
                    type="button"
                    role="tab"
                    aria-selected={view === v}
                    onClick={() => {
                      showView(v);
                      if (v === 'inbox') void loadInbox();
                      else if (v === 'sent') void loadSent();
                      else if (v === 'trash') void loadTrash();
                    }}
                    className={`inline-flex min-h-11 items-center rounded-pill px-5 text-[14px] font-bold transition-colors ${
                      view === v ? 'bg-navy text-white' : 'border-[1.5px] border-navy text-navy hover:bg-navy hover:text-white'
                    }`}
                  >
                    {v === 'inbox' ? t.tabInbox : v === 'sent' ? t.tabSent : v === 'trash' ? t.tabTrash : t.tabWrite}
                    {v === 'inbox' && unread > 0 && (
                      <span className="ml-2 rounded-pill bg-orange px-[7px] py-0.5 text-[11px] font-bold text-ink">
                        {unread}
                        <span className="sr-only"> {t.unreadSuffix}</span>
                      </span>
                    )}
                  </button>
                ))}
              </div>

              {deleteError && view !== 'write' && (
                <p role="alert" className="mb-3 rounded-card border border-subtle bg-cream-card px-4 py-3 text-[14.5px] text-slate">
                  {errorText[deleteError]}
                </p>
              )}

              {view === 'inbox' && (
                <div>
                  {threadsLoading && (
                    <div aria-hidden="true" className="grid gap-3">
                      {[0, 1, 2].map((i) => (
                        <div key={i} className="h-16 rounded-card border border-subtle bg-cream-card" />
                      ))}
                    </div>
                  )}
                  {threadsError && (
                    <div>
                      <p role="alert" className="mb-4 rounded-card border border-subtle bg-cream-card px-4 py-3 text-[14.5px] text-slate">
                        {errorText[threadsError]}
                      </p>
                      <button
                        type="button"
                        onClick={loadInbox}
                        className="rounded-pill border-[1.5px] border-navy px-5 py-2.5 text-[13.5px] font-bold text-navy transition-colors hover:bg-navy hover:text-white"
                      >
                        {t.retry}
                      </button>
                    </div>
                  )}
                  {!threadsLoading && !threadsError && threads.length === 0 && (
                    <div className="rounded-card-lg border border-subtle bg-cream-card p-6 text-center sm:p-7">
                      <h2 className="mb-2 font-serif text-xl text-ink">{t.emptyHeading}</h2>
                      <p className="text-[14.5px] text-slate">{t.emptyBody}</p>
                    </div>
                  )}
                  {!threadsLoading && !threadsError && threads.length > 0 && !openId && (
                    <ThreadSections
                      threads={threads}
                      topicLabel={topicLabel}
                      fmtDate={fmtDate}
                      openMessage={openMessage}
                      t={t}
                    />
                  )}
                  {openId && (
                    <div>
                      <button
                        type="button"
                        onClick={() => {
                          setOpenThread(null);
                          showView('inbox');
                          void loadInbox();
                        }}
                        className="mb-4 font-bold text-navy underline"
                      >
                        {t.backToInbox}
                      </button>
                      {openError && (
                        <p role="alert" className="rounded-card border border-subtle bg-cream-card px-4 py-3 text-[14.5px] text-slate">
                          {errorText[openError]}
                        </p>
                      )}
                      {!openThread && !openError && (
                        <div aria-hidden="true" className="grid gap-3">
                          <div className="h-32 rounded-card border border-subtle bg-cream-card" />
                        </div>
                      )}
                      {openThread && (
                        <article>
                          <h2 className="mb-1 font-serif text-xl text-ink">
                            {openThread.name}
                          </h2>
                          <p className="mb-1 text-[13px] font-bold text-navy">{topicLabel(openThread.topic)}</p>
                          {openThread.subject && <p className="mb-2 text-[15px] font-semibold text-ink">{openThread.subject}</p>}
                          <p className="tabular-nums mb-4 text-[13px] text-slate">{fmtDate(openThread.submittedAt)}</p>
                          <p className="mb-2 text-[13px] font-bold text-navy">{t.theirMessage}</p>
                          <p className="mb-6 whitespace-pre-wrap break-words text-[15px] leading-relaxed">{displayEmailText(openThread.message)}</p>
                          {openThread.replies.length > 0 && (
                            <div className="mb-6">
                              <p className="mb-2">
                                <span className="inline-block rounded-pill bg-orange px-3 py-1 text-[12.5px] font-bold text-ink">
                                  {t.earlierReplies}
                                </span>
                              </p>
                              <ul className="grid gap-2.5">
                                {openThread.replies.map((r, i) => (
                                  <li
                                    key={i}
                                    className={`rounded-card border p-4 ${r.inbound ? 'border-orange/60 bg-white' : 'border-subtle bg-cream-card'}`}
                                  >
                                    <p className="tabular-nums mb-1.5 text-[13px] font-bold text-navy">
                                      {r.inbound ? `${t.theirAnswer} · ` : ''}
                                      {r.by} · {fmtDate(r.at)}
                                    </p>
                                    {r.body && (
                                      <p className="whitespace-pre-wrap break-words text-[14.5px] leading-relaxed text-ink">{displayEmailText(r.body)}</p>
                                    )}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                          {openThread.email ? (
                            allowedSenders.includes(openThread.replyAs) ? (
                            <form onSubmit={sendReply} className="grid gap-3">
                              {replyNotice?.id === openThread.id && (
                                <p role="status" className="rounded-card border border-subtle bg-cream-card px-4 py-3 text-[14.5px] text-slate">
                                  {t[replyNotice.copy]}
                                </p>
                              )}
                              {replyError && (
                                <p className="rounded-card border border-subtle bg-cream-card px-4 py-3 text-[14.5px] text-slate">
                                  {errorText[replyError]}
                                </p>
                              )}
                              <label className="grid gap-1.5">
                                <span className="text-[13px] font-bold text-navy">{t.replyLabel}</span>
                                <textarea
                                  value={reply}
                                  onChange={(e) => setReply(e.target.value)}
                                  disabled={replySending}
                                  rows={6}
                                  maxLength={10000}
                                  placeholder={t.replyPlaceholder}
                                  className={inputClass}
                                />
                              </label>
                              <button
                                type="submit"
                                disabled={replySending || reply.trim().length === 0}
                                className="inline-flex items-center justify-center gap-2 rounded-pill bg-navy px-6 py-3 text-[14px] font-bold text-white transition-colors hover:bg-ink disabled:opacity-60"
                              >
                                {replySending ? t.replySending : t.replySubmit}
                              </button>
                            </form>
                            ) : (
                              <p className="rounded-card border border-subtle bg-cream-card px-4 py-3 text-[14.5px] text-slate">
                                {t.errNotAllowed}
                              </p>
                            )
                          ) : (
                            <p className="rounded-card border border-subtle bg-cream-card px-4 py-3 text-[14.5px] text-slate">
                              {t.noEmailBody}
                            </p>
                          )}
                          {isAdmin && (
                            <div className="mt-8 border-t border-subtle pt-4">
                              {openThread?.trashedAt ? (
                                <div className="flex gap-2">
                                  <button
                                    type="button"
                                    onClick={() => restoreThread(openThread.id, 'inbox')}
                                    disabled={deletingId === openThread.id}
                                    className="rounded-pill border-[1.5px] border-navy px-5 py-2 text-[13px] font-bold text-navy transition-colors hover:bg-navy hover:text-white disabled:opacity-60"
                                  >
                                    {deletingId === openThread.id ? t.restoring : t.restoreLabel}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => permanentDelete(openThread.id, 'inbox')}
                                    disabled={deletingId === openThread.id}
                                    className="rounded-pill border-[1.5px] border-orange px-5 py-2 text-[13px] font-bold text-orange transition-colors hover:bg-orange hover:text-white disabled:opacity-60"
                                  >
                                    {deletingId === openThread.id ? t.deletingPermanently : t.deletePermanently}
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={deleteThread}
                                  disabled={deletingId === openThread.id}
                                  className="rounded-pill border-[1.5px] border-slate px-5 py-2 text-[13px] font-bold text-slate transition-colors hover:border-ink hover:text-ink disabled:opacity-60"
                                >
                                  {deletingId === openThread.id ? t.trashing : deleteArmed && armedId === openThread.id ? t.trashConfirm : t.trashLabel}
                                </button>
                              )}
                            </div>
                          )}
                        </article>
                      )}
                    </div>
                  )}
                </div>
              )}

              {view === 'sent' && (
                <div>
                  {sentLoading && (
                    <div aria-hidden="true" className="grid gap-3">
                      {[0, 1, 2].map((i) => (
                        <div key={i} className="h-16 rounded-card border border-subtle bg-cream-card" />
                      ))}
                    </div>
                  )}
                  {sentError && (
                    <div>
                      <p role="alert" className="mb-4 rounded-card border border-subtle bg-cream-card px-4 py-3 text-[14.5px] text-slate">
                        {errorText[sentError]}
                      </p>
                      <button
                        type="button"
                        onClick={loadSent}
                        className="rounded-pill border-[1.5px] border-navy px-5 py-2.5 text-[13.5px] font-bold text-navy transition-colors hover:bg-navy hover:text-white"
                      >
                        {t.retry}
                      </button>
                    </div>
                  )}
                  {!sentLoading && !sentError && sentItems.length === 0 && !openSentId && (
                    <div className="rounded-card-lg border border-subtle bg-cream-card p-6 text-center sm:p-7">
                      <h2 className="mb-2 font-serif text-xl text-ink">{t.tabSent}</h2>
                      <p className="text-[14.5px] text-slate">{t.sentEmpty}</p>
                    </div>
                  )}
                  {!sentLoading && !sentError && sentItems.length > 0 && !openSentId && (
                    <table className="w-full border-collapse text-left">
                      <thead>
                        <tr className="border-b border-subtle text-[13px] text-slate">
                          <th scope="col" className="py-2 pr-3 font-bold">{t.colTo}</th>
                          <th scope="col" className="py-2 pr-3 font-bold">{t.colSubject}</th>
                          <th scope="col" className="py-2 font-bold">{t.colDate}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sentItems.map((x) => (
                          <tr key={`${x.id}:${x.at}`} className="border-b border-subtle">
                            <td className="py-3 pr-3">
                              <button
                                type="button"
                                onClick={() => openSentMessage(x.id)}
                                className="text-left font-bold text-navy underline"
                              >
                                {x.to.join(', ')}
                              </button>
                              <span className="block text-[13px] text-slate">{x.from}</span>
                            </td>
                            <td className="py-3 pr-3 text-[14px]">{x.subject}</td>
                            <td className="tabular-nums py-3 text-[14px] text-slate">{fmtDate(x.at)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                  {openSentId && (
                    <div>
                      <button
                        type="button"
                        onClick={() => {
                          setOpenSent(null);
                          setSentThread(null);
                          showView('sent');
                          void loadSent();
                        }}
                        className="mb-4 font-bold text-navy underline"
                      >
                        {t.sentBack}
                      </button>
                      {openSentError && (
                        <p role="alert" className="rounded-card border border-subtle bg-cream-card px-4 py-3 text-[14.5px] text-slate">
                          {errorText[openSentError]}
                        </p>
                      )}
                      {!openSent && !openSentError && (
                        <div aria-hidden="true" className="grid gap-3">
                          <div className="h-32 rounded-card border border-subtle bg-cream-card" />
                        </div>
                      )}
                      {openSent && (
                        <article>
                          <h2 className="mb-1 font-serif text-xl text-ink">
                            {openSent.subject}
                          </h2>
                          <p className="mb-1 text-[13px] font-bold text-navy">
                            {t.sentFrom} {openSent.from}
                          </p>
                          <p className="mb-1 text-[13px] font-bold text-navy">
                            {t.sentTo} {openSent.to.join(', ')}
                          </p>
                          <p className="tabular-nums mb-4 text-[13px] text-slate">{fmtDate(openSent.at)}</p>
                          {sentThread && (
                            <div className="mb-6 rounded-card border border-subtle bg-cream-card p-4">
                              <p className="mb-1 text-[13px] font-bold text-navy">{t.sentOriginal}</p>
                              <p className="mb-1 font-serif text-[16px] text-ink">{sentThread.name}</p>
                              <p className="whitespace-pre-wrap break-words text-[14.5px] leading-relaxed text-slate">{displayEmailText(sentThread.message)}</p>
                            </div>
                          )}
                          <p className="whitespace-pre-wrap break-words text-[15px] leading-relaxed">{displayEmailText(openSent.body)}</p>
                          {isAdmin && (
                            <div className="mt-8 border-t border-subtle pt-4">
                              {openSent.trashedAt ? (
                                <div className="flex gap-2">
                                  <button
                                    type="button"
                                    onClick={() => restoreThread(openSent.id, 'sent')}
                                    disabled={deletingId === openSent.id}
                                    className="rounded-pill border-[1.5px] border-navy px-5 py-2 text-[13px] font-bold text-navy transition-colors hover:bg-navy hover:text-white disabled:opacity-60"
                                  >
                                    {deletingId === openSent.id ? t.restoring : t.restoreLabel}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => permanentDelete(openSent.id, 'sent')}
                                    disabled={deletingId === openSent.id}
                                    className="rounded-pill border-[1.5px] border-orange px-5 py-2 text-[13px] font-bold text-orange transition-colors hover:bg-orange hover:text-white disabled:opacity-60"
                                  >
                                    {deletingId === openSent.id ? t.deletingPermanently : t.deletePermanently}
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={deleteThread}
                                  disabled={deletingId === openSent.id}
                                  className="rounded-pill border-[1.5px] border-slate px-5 py-2 text-[13px] font-bold text-slate transition-colors hover:border-ink hover:text-ink disabled:opacity-60"
                                >
                                  {deletingId === openSent.id ? t.trashing : deleteArmed && armedId === openSent.id ? t.trashConfirm : t.trashLabel}
                                </button>
                              )}
                            </div>
                          )}
                        </article>
                      )}
                    </div>
                  )}
                </div>
              )}

              {view === 'trash' && (
                <div>
                  {trashLoading && (
                    <div aria-hidden="true" className="grid gap-3">
                      {[0, 1, 2].map((i) => (
                        <div key={i} className="h-16 rounded-card border border-subtle bg-cream-card" />
                      ))}
                    </div>
                  )}
                  {trashError && (
                    <div>
                      <p role="alert" className="mb-4 rounded-card border border-subtle bg-cream-card px-4 py-3 text-[14.5px] text-slate">
                        {errorText[trashError]}
                      </p>
                      <button
                        type="button"
                        onClick={loadTrash}
                        className="rounded-pill border-[1.5px] border-navy px-5 py-2.5 text-[13.5px] font-bold text-navy transition-colors hover:bg-navy hover:text-white"
                      >
                        {t.retry}
                      </button>
                    </div>
                  )}
                  {!trashLoading && !trashError && trashItems.length === 0 && (
                    <div className="rounded-card-lg border border-subtle bg-cream-card p-6 text-center sm:p-7">
                      <h2 className="mb-2 font-serif text-xl text-ink">{t.tabTrash}</h2>
                      <p className="text-[14.5px] text-slate">{t.trashEmpty}</p>
                    </div>
                  )}
                  {!trashLoading && !trashError && trashItems.length > 0 && (
                    <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
                      {trashItems.map((x) => (
                        <li key={`${x.source}:${x.id}:${x.date}`} className="flex h-full min-w-0 flex-col rounded-card-lg border border-subtle bg-cream-card p-5">
                          <div className="flex min-w-0 items-start justify-between gap-3">
                            <p className="min-w-0 break-words font-bold text-ink">{x.from}</p>
                            <span className="shrink-0 rounded-pill bg-tan px-3 py-1 text-[11px] font-bold uppercase text-slate">
                              {x.source === 'inbox' ? t.trashInbox : t.trashSent}
                            </span>
                          </div>
                          <dl className="mt-4 grid min-w-0 gap-3 text-[13.5px]">
                            <div className="min-w-0">
                              <dt className="font-bold text-slate">{t.colTo}</dt>
                              <dd className="break-all text-ink">{x.contact || '—'}</dd>
                            </div>
                            <div className="min-w-0">
                              <dt className="font-bold text-slate">{t.colSubject}</dt>
                              <dd className="break-words text-ink">{x.subject}</dd>
                            </div>
                            <div>
                              <dt className="font-bold text-slate">{t.colDate}</dt>
                              <dd className="tabular-nums text-slate">{fmtDate(x.date)}</dd>
                            </div>
                          </dl>
                          <div className="mt-auto grid gap-2 pt-5">
                            <button
                              type="button"
                              onClick={() => restoreThread(x.id, x.source)}
                              disabled={deletingId === x.id}
                              className="w-full rounded-pill border-[1.5px] border-navy px-4 py-2.5 text-[13px] font-bold text-navy transition-colors hover:bg-navy hover:text-white disabled:opacity-60"
                            >
                              {deletingId === x.id ? t.restoring : t.restoreLabel}
                            </button>
                            <button
                              type="button"
                              onClick={() => permanentDelete(x.id, x.source)}
                              disabled={deletingId === x.id}
                              className="w-full rounded-pill border-[1.5px] border-orange px-4 py-2.5 text-[13px] font-bold text-orange transition-colors hover:bg-orange hover:text-white disabled:opacity-60"
                            >
                              {t.deletePermanently}
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {view === 'write' && (
                <div>
                  {sent ? (
                    <div className="rounded-card-lg border border-subtle bg-cream-card p-6 text-center sm:p-7">
                      <h2 className="mb-2 font-serif text-xl text-ink">{t.successHeading}</h2>
                      <p role="status" className="mb-5 text-[14.5px] text-slate">
                        {sent === 'sent-not-filed' ? t.sentNotInSent : t.successBody}
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          setTo('');
                          setSubject('');
                          setBody('');
                          setSent(false);
                        }}
                        className="inline-flex items-center gap-2 rounded-pill border-[1.5px] border-navy px-5 py-2.5 text-[13.5px] font-bold text-navy transition-colors hover:bg-navy hover:text-white"
                      >
                        {t.sendAnother}
                      </button>
                    </div>
                  ) : (
                    <form onSubmit={send} className="grid gap-4">
                      {error && (
                        <p className="rounded-card border border-subtle bg-cream-card px-4 py-3 text-[14.5px] text-slate">
                          {errorText[error]}
                        </p>
                      )}
                      <label className="grid gap-1.5">
                        <span className="text-[13px] font-bold text-navy">{t.fromLabel}</span>
                        <select value={from} onChange={(e) => setFrom(e.target.value)} className={inputClass}>
                          <option value="" disabled>{t.fromLabel}</option>
                          {allowedSenders.map((a) => (
                            <option key={a} value={a}>
                              {a}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="grid gap-1.5">
                        <span className="text-[13px] font-bold text-navy">{t.toLabel}</span>
                        <input
                          type="text"
                          value={to}
                          onChange={(e) => setTo(e.target.value)}
                          placeholder={t.toPlaceholder}
                          className={inputClass}
                        />
                        <span className="text-[13px] text-slate">{t.toHint}</span>
                      </label>
                      <label className="grid gap-1.5">
                        <span className="text-[13px] font-bold text-navy">{t.subjectLabel}</span>
                        <input
                          type="text"
                          value={subject}
                          onChange={(e) => setSubject(e.target.value)}
                          placeholder={t.subjectPlaceholder}
                          maxLength={150}
                          className={inputClass}
                        />
                      </label>
                      <label className="grid gap-1.5">
                        <span className="text-[13px] font-bold text-navy">{t.bodyLabel}</span>
                        <textarea
                          value={body}
                          onChange={(e) => setBody(e.target.value)}
                          placeholder={t.bodyPlaceholder}
                          rows={8}
                          maxLength={10000}
                          className={inputClass}
                        />
                      </label>
                      <button
                        type="submit"
                        disabled={sending || !from}
                        className="inline-flex items-center justify-center gap-2 rounded-pill bg-navy px-6 py-3 text-[14px] font-bold text-white transition-colors hover:bg-ink disabled:opacity-60"
                      >
                        {sending ? t.submitting : t.submit}
                      </button>
                    </form>
                  )}
                </div>
              )}
            </div>
          )}
    </div>
  );
}
