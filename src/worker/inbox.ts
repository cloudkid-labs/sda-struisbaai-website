/// <reference types="@cloudflare/workers-types" />

import { isBoardMailMutationOrigin, canPermanentlyDeleteBoardMail } from '@cloudkid-labs/sda-church-site-core/board-mail';
import { verifySession, canManageBoardMail, isAdmin, isAdminOnlyEmail, isSuperAdmin, allowedFrom, senders, type AuthEnv } from './auth';
import { sendViaBrevoWithId, storeSent, type MailSendEnv, type SentItem } from './mailSend';
import { BOARD_MAIL_ADDRESS } from '../lib/mailSettings';
import { isUnread, isWebsiteThread } from '../lib/mailUnread';
import { mailHtml, LOGO_REMOTE_URL } from './signature';

export type InboxEnv = AuthEnv &
  MailSendEnv & {
    SUBMISSIONS?: R2Bucket;
  };

/**
 * One message after the enquiry: the board's reply (`by` a board address,
 * `messageId` as Brevo sent it) or the visitor's emailed answer (`inbound`,
 * `by` their address, `messageId` from its header).
 */
export type SubmissionReply = { by: string; at: string; body?: string; messageId?: string; inbound?: boolean };
export type Submission = {
  id: string;
  submittedAt: string;
  topic: string;
  name: string;
  email: string | null;
  phone: string | null;
  lang: string;
  message: string;
  subject?: string;
  replyFrom?: string;
  replies: SubmissionReply[];
  trashedAt?: string;
  /** First opened by anyone on the board — the inbox is shared, so is this. */
  readAt?: string;
  readBy?: string;
};

/** The subject every reply on a thread carries, so the visitor's mail app threads it. */
const TOPIC_SUBJECT: Record<string, string> = {
  connect: 'Jou boodskap aan Struisbaai SDA',
  'bible-study': 'Bybelstudie-versoek',
};

/**
 * The address a thread is answered from: its own, when that is one the
 * Worker can send as, else the board's role address. A stored address that
 * is not a configured sender would otherwise block every reply, an
 * administrator's included.
 */
function replyAddressFor(env: InboxEnv, item: Pick<Submission, 'replyFrom'>): string {
  const own = item.replyFrom?.trim().toLowerCase();
  if (own && senders(env).has(own)) return own;
  return BOARD_MAIL_ADDRESS;
}

/**
 * Read, change, write back — only if nothing wrote the thread in between, so
 * a reply and the visitor's answer landing together both keep. Retries on a
 * race; null when the thread is gone or `change` declines (returns false).
 */
async function updateThread(
  bucket: R2Bucket,
  key: string,
  change: (item: Submission) => boolean,
  attempts = 3,
): Promise<Submission | null> {
  for (let i = 0; i < attempts; i++) {
    const obj = await bucket.get(key);
    if (!obj) return null;
    const item = (await obj.json()) as Submission;
    if (!change(item)) return null;
    if (await bucket.put(key, JSON.stringify(item), { onlyIf: { etagMatches: obj.etag } })) return item;
  }
  console.error(`inbox: thread write lost a race ${attempts} times key=${key}`);
  return null;
}

const MAX_BODY_BYTES = 16 * 1024;
const MAX_LIST = 100;
const MAX_REPLY_CHARS = 10_000;
// Workers Free allows 1,000 internal subrequests; leave room for CMS, forwarding and writes.
const MAX_SCAN_OPS = 950;
const mailPrefixes = ['submissions/', 'sent/'] as const;
type MailPrefix = typeof mailPrefixes[number];

function json(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isAdminOnlySubmission(env: InboxEnv, sessionEmail: string, item: Submission): boolean {
  return !isSuperAdmin(env, sessionEmail) &&
    (isAdminOnlyEmail(env, item.replyFrom ?? '') || isAdminOnlyEmail(env, item.email ?? ''));
}

function isAdminOnlySentItem(env: InboxEnv, sessionEmail: string, item: SentItem): boolean {
  return !isSuperAdmin(env, sessionEmail) &&
    (isAdminOnlyEmail(env, item.from) || (item.to ?? []).some((address) => isAdminOnlyEmail(env, address)));
}

/**
 * Each member sees only the mail of addresses they may send as
 * (BOARD_SEND_AS): a thread when they may answer it, from its reply address.
 * Admins see everything but the SuperAdmin-only identities' mail.
 */
function canSeeThread(env: InboxEnv, sessionEmail: string, item: Submission): boolean {
  if (isAdminOnlySubmission(env, sessionEmail, item)) return false;
  if (isAdmin(env, sessionEmail)) return true;
  return allowedFrom(env, sessionEmail).includes(replyAddressFor(env, item));
}

/** A Sent item when they may send as its From. Admins see everything. */
function canSeeSent(env: InboxEnv, sessionEmail: string, item: SentItem): boolean {
  if (isAdminOnlySentItem(env, sessionEmail, item)) return false;
  if (isAdmin(env, sessionEmail)) return true;
  return allowedFrom(env, sessionEmail).includes((item.from ?? '').trim().toLowerCase());
}

const optionalText = (value: unknown) => value == null || typeof value === 'string';

function websiteThread(item: Submission | null): item is Submission {
  return Boolean(item && isWebsiteThread(item) &&
    typeof item.name === 'string' && typeof item.message === 'string' && typeof item.submittedAt === 'string' &&
    optionalText(item.replyFrom) && optionalText(item.email) && optionalText(item.phone) && optionalText(item.subject) &&
    (item.replies == null || (Array.isArray(item.replies) && item.replies.every((r) =>
      r && typeof r.by === 'string' && typeof r.at === 'string' && optionalText(r.body) && optionalText(r.messageId)))));
}

function validSent(item: SentItem | null): item is SentItem {
  return Boolean(item && typeof item.from === 'string' &&
    typeof item.subject === 'string' && typeof item.body === 'string' && typeof item.at === 'string' &&
    optionalText(item.threadId) &&
    Array.isArray(item.to) && item.to.every((address) => typeof address === 'string'));
}

function mailId(key: string): string | undefined {
  const id = /\/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z-([^/]+)\.json$/.exec(key)?.[1];
  return id && id === id.trim() && !id.includes('..') ? id : undefined;
}

const matchesMailId = (id: unknown, key: string) => typeof id === 'string' && id === mailId(key);

const missingMail = () => json({ ok: false, outcome: 'invalid', errors: ['id'] }, 404);
const mailConflict = () => json({ ok: false, outcome: 'mail-conflict' }, 409);
const mailboxLimit = () => json({ ok: false, outcome: 'mailbox-limit' }, 503);

async function* mailKeys(bucket: R2Bucket, prefix: MailPrefix, budget: { left: number }) {
  let cursor: string | undefined;
  do {
    if (budget.left-- <= 0) {
      yield null;
      return;
    }
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    for (const { key } of page.objects) yield key;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

async function* mailMatches(bucket: R2Bucket, id: string, budget: { left: number }) {
  for (const prefix of mailPrefixes) {
    for await (const key of mailKeys(bucket, prefix, budget)) {
      if (key === null || mailId(key) === id) yield { prefix, key };
      if (key === null) return;
    }
  }
}

/** Reserve one body read per key before fetching any summaries. */
async function newestMailKeys(bucket: R2Bucket, prefix: MailPrefix): Promise<string[] | null> {
  const budget = { left: MAX_SCAN_OPS };
  const keys: string[] = [];
  for await (const key of mailKeys(bucket, prefix, budget)) {
    if (key === null || keys.length >= budget.left) return null;
    keys.push(key);
  }
  return keys.length <= budget.left ? keys.reverse() : null;
}

type MailRecord = { key: string; etag: string } & (
  { prefix: 'submissions/'; item: Submission } | { prefix: 'sent/'; item: SentItem }
);

/** IDs are shared across the two boxes; never pick one of several matches. */
async function resolveMail(bucket: R2Bucket, env: InboxEnv, email: string, id: string): Promise<MailRecord | Response> {
  // Finish the key scan before checking visibility so hidden IDs don't change its outcome.
  const budget = { left: MAX_SCAN_OPS - 2 };
  const matches: { prefix: MailPrefix; key: string }[] = [];
  for await (const { prefix, key } of mailMatches(bucket, id, budget)) {
    if (key === null) return mailboxLimit();
    if (matches.length < 2) matches.push({ prefix, key });
  }
  let found: MailRecord | undefined;
  for (const { prefix, key } of matches) {
    const obj = await bucket.get(key);
    if (!obj) return missingMail();
    const item = await obj.json<Submission | SentItem | null>().catch(() => null);
    if (item?.id !== id) return missingMail();
    const base = { key, etag: obj.etag };
    let match: MailRecord;
    if (prefix === 'submissions/') {
      const thread = item as Submission;
      if (!websiteThread(thread) || !canSeeThread(env, email, thread)) return missingMail();
      match = { ...base, prefix, item: { ...thread, replies: thread.replies ?? [] } };
    } else {
      const sent = item as SentItem;
      if (!validSent(sent) || !canSeeSent(env, email, sent)) return missingMail();
      match = { ...base, prefix, item: sent };
    }
    // Report a conflict only when the caller can see both records.
    if (found) return mailConflict();
    found = match;
  }
  return found ?? missingMail();
}

/**
 * Lists newest visible submissions first, only after checking the scan fits.
 * shortcut: reserve a body read per key, index visibility before high volume.
 */
export async function handleInboxList(request: Request, env: InboxEnv): Promise<Response> {
  const session = await verifySession(request, env);
  if (!session.ok) {
    return json(
      { ok: false, outcome: session.outcome },
      session.outcome === 'not-configured' ? 503 : 401,
    );
  }
  if (!env.SUBMISSIONS) return json({ ok: false, outcome: 'not-configured' }, 503);

  const trashedOnly = new URL(request.url).searchParams.get('trashed') === '1';
  const items: Omit<Submission, 'message'>[] = [];
  const keys = await newestMailKeys(env.SUBMISSIONS, 'submissions/');
  if (!keys) return mailboxLimit();
  for (const key of keys) {
    const obj = await env.SUBMISSIONS.get(key);
    if (!obj) continue;
    try {
      const s = (await obj.json()) as Submission;
      // Board mail is the website's enquiries; other mail is delivered to the
      // church's mailboxes and never listed here.
      if (!websiteThread(s) || !matchesMailId(s.id, key) || trashedOnly !== Boolean(s.trashedAt)) continue;
      if (!canSeeThread(env, session.email, s)) continue;
      const { message: _omitted, ...summary } = s;
      items.push({ ...summary, replies: s.replies ?? [] });
      if (items.length === MAX_LIST) break;
    } catch {
      // A stray object is skipped, never fatal — the log says which key.
      console.error(`inbox: unreadable object skipped key=${key}`);
    }
  }
  console.log(`inbox: list count=${items.length} trashed=${trashedOnly} by=${session.email}`);
  return json({ ok: true, items }, 200);
}

/**
 * PUT /api/mail/trash?id=&source= - stamps trashedAt, or clears it with
 * `&restore=1`. Mailbox-scoped. The original record stays in R2.
 */
export async function handleInboxTrash(request: Request, env: InboxEnv): Promise<Response> {
  const session = await verifySession(request, env);
  if (!session.ok) {
    return json(
      { ok: false, outcome: session.outcome },
      session.outcome === 'not-configured' ? 503 : 401,
    );
  }
  if (!env.SUBMISSIONS) return json({ ok: false, outcome: 'not-configured' }, 503);
  if (!canManageBoardMail(env, session.email) || !isBoardMailMutationOrigin(request)) {
    return json({ ok: false, outcome: 'forbidden' }, 403);
  }
  if (request.method !== 'PUT') {
    return json({ ok: false, outcome: 'invalid', errors: ['method'] }, 405);
  }
  const params = new URL(request.url).searchParams;
  const id = str(params.get('id'));
  const source = params.get('source');
  const restore = params.get('restore') === '1';
  if (!id || id.includes('/') || id.includes('..')) {
    return json({ ok: false, outcome: 'invalid', errors: ['id'] }, 400);
  }
  if (source !== 'inbox' && source !== 'sent') {
    return json({ ok: false, outcome: 'invalid', errors: ['source'] }, 400);
  }
  const record = await resolveMail(env.SUBMISSIONS, env, session.email, id);
  if (record instanceof Response) return record;
  if (record.prefix !== (source === 'inbox' ? 'submissions/' : 'sent/')) return missingMail();
  const { key, etag, item } = record;
  item.trashedAt = restore ? undefined : new Date().toISOString();
  if (!await env.SUBMISSIONS.put(key, JSON.stringify(item), { onlyIf: { etagMatches: etag } })) {
    return mailConflict();
  }
  console.log(`inbox: ${restore ? 'restored' : 'trashed'} key=${key} by=${session.email}`);
  return json({ ok: true }, 200);
}

/** Permanently delete only a resolved, authorised item already in Trash. */
export async function handleInboxDelete(request: Request, env: InboxEnv): Promise<Response> {
  if (request.method !== 'DELETE') return json({ ok: false, outcome: 'invalid', errors: ['method'] }, 405);
  const session = await verifySession(request, env);
  if (!session.ok) return json({ ok: false, outcome: session.outcome }, session.outcome === 'not-configured' ? 503 : 401);
  if (!env.SUBMISSIONS) return json({ ok: false, outcome: 'not-configured' }, 503);
  if (!canManageBoardMail(env, session.email) || !isBoardMailMutationOrigin(request)) return json({ ok: false, outcome: 'forbidden' }, 403);
  const params = new URL(request.url).searchParams;
  const id = str(params.get('id'));
  const source = params.get('source');
  if (!id || id.includes('/') || id.includes('..')) return json({ ok: false, outcome: 'invalid', errors: ['id'] }, 400);
  if (source !== 'inbox' && source !== 'sent') return json({ ok: false, outcome: 'invalid', errors: ['source'] }, 400);
  const record = await resolveMail(env.SUBMISSIONS, env, session.email, id);
  if (record instanceof Response) return record;
  if (record.prefix !== (source === 'inbox' ? 'submissions/' : 'sent/')) return missingMail();
  if (!canPermanentlyDeleteBoardMail(record.item, true)) return mailConflict();
  await env.SUBMISSIONS.delete(record.key);
  return json({ ok: true }, 200);
}

/** GET /api/mail/message?id= — one full thread, message included. */
export async function handleInboxMessage(request: Request, env: InboxEnv): Promise<Response> {
  if (request.method !== 'GET') {
    return Response.json({ ok: false, outcome: 'invalid', errors: ['method'] }, {
      status: 405, headers: { Allow: 'GET, DELETE', 'Cache-Control': 'no-store' },
    });
  }
  const session = await verifySession(request, env);
  if (!session.ok) {
    return json(
      { ok: false, outcome: session.outcome },
      session.outcome === 'not-configured' ? 503 : 401,
    );
  }
  if (!env.SUBMISSIONS) return json({ ok: false, outcome: 'not-configured' }, 503);

  const id = str(new URL(request.url).searchParams.get('id'));
  if (!id || id.includes('/') || id.includes('..')) {
    return json({ ok: false, outcome: 'invalid', errors: ['id'] }, 400);
  }
  const record = await resolveMail(env.SUBMISSIONS, env, session.email, id);
  if (record instanceof Response) return record;
  if (record.prefix !== 'submissions/') return missingMail();
  const { key, etag, item } = record;
  if (isUnread(item)) {
    // Opening it is reading it — again after each emailed answer. Only if
    // nothing wrote the thread since this read (a reply landing now must never
    // be overwritten); a lost stamp leaves it unread, never fails the open.
    const stamped: Submission = { ...item, readAt: new Date().toISOString(), readBy: session.email };
    try {
      if (await env.SUBMISSIONS.put(key, JSON.stringify(stamped), { onlyIf: { etagMatches: etag } })) {
        Object.assign(item, { readAt: stamped.readAt, readBy: stamped.readBy });
      }
    } catch {
      console.error(`inbox: read stamp FAILED key=${key}`);
    }
  }
  console.log(`inbox: read by=${session.email}`);
  return json({ ok: true, item: { ...item, replyAs: replyAddressFor(env, item) } }, 200);
}

/**
 * GET /api/mail/sent — the Sent box. Without `id`, newest-first summaries
 * (bodies omitted); with `?id=`, the full stored item. Session-gated like the
 * inbox; the list is capped at the newest visible records, like the inbox.
 */
export async function handleInboxSent(request: Request, env: InboxEnv): Promise<Response> {
  const session = await verifySession(request, env);
  if (!session.ok) {
    return json(
      { ok: false, outcome: session.outcome },
      session.outcome === 'not-configured' ? 503 : 401,
    );
  }
  if (!env.SUBMISSIONS) return json({ ok: false, outcome: 'not-configured' }, 503);

  const id = str(new URL(request.url).searchParams.get('id'));
  const trashedOnly = new URL(request.url).searchParams.get('trashed') === '1';
  if (id) {
    if (id.includes('/') || id.includes('..')) {
      return json({ ok: false, outcome: 'invalid', errors: ['id'] }, 400);
    }
    const record = await resolveMail(env.SUBMISSIONS, env, session.email, id);
    if (record instanceof Response) return record;
    if (record.prefix !== 'sent/' || trashedOnly !== Boolean(record.item.trashedAt)) return missingMail();
    return json({ ok: true, item: record.item }, 200);
  }
  const items: Omit<SentItem, 'body'>[] = [];
  const keys = await newestMailKeys(env.SUBMISSIONS, 'sent/');
  if (!keys) return mailboxLimit();
  for (const key of keys) {
    const obj = await env.SUBMISSIONS.get(key);
    if (!obj) continue;
    try {
      const s = (await obj.json()) as SentItem;
      if (!validSent(s) || !matchesMailId(s.id, key) || trashedOnly !== Boolean(s.trashedAt) ||
        !canSeeSent(env, session.email, s)) continue;
      const { body: _omitted, ...summary } = s;
      items.push(summary);
    } catch {
      console.error(`inbox: unreadable sent object skipped key=${key}`);
    }
  }
  return json({ ok: true, items }, 200);
}

/**
 * POST /api/mail/reply { id, body } — answers the visitor by email from the
 * topic's role address and appends the reply to the stored thread.
 */
export async function handleInboxReply(request: Request, env: InboxEnv): Promise<Response> {
  if (request.method !== 'POST') {
    return json({ ok: false, outcome: 'invalid', errors: ['method'] }, 405);
  }
  const declaredLength = Number(request.headers.get('content-length') ?? '0');
  if (declaredLength > MAX_BODY_BYTES) {
    return json({ ok: false, outcome: 'invalid', errors: ['body'] }, 413);
  }
  let raw: ArrayBuffer;
  try {
    raw = await request.arrayBuffer();
  } catch {
    return json({ ok: false, outcome: 'invalid', errors: ['body'] }, 400);
  }
  if (raw.byteLength > MAX_BODY_BYTES) {
    return json({ ok: false, outcome: 'invalid', errors: ['body'] }, 413);
  }
  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(raw));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ ok: false, outcome: 'invalid', errors: ['body'] }, 400);
  }

  const session = await verifySession(request, env);
  if (!session.ok) {
    return json(
      { ok: false, outcome: session.outcome },
      session.outcome === 'not-configured' ? 503 : 401,
    );
  }
  if (!env.SUBMISSIONS || !env.BREVO_API_KEY || !env.MAIL_SEND_FROM) {
    return json({ ok: false, outcome: 'not-configured' }, 503);
  }

  const contentType = request.headers.get('content-type') ?? '';
  const origin = request.headers.get('origin') ?? '';
  if (!contentType.includes('application/json') || origin !== new URL(request.url).origin) {
    return json({ ok: false, outcome: 'invalid', errors: ['origin'] }, 403);
  }

  const id = str(body.id);
  const text = str(body.body);
  if (!id || id.includes('/') || id.includes('..') || !text || text.length > MAX_REPLY_CHARS) {
    return json({ ok: false, outcome: 'invalid', errors: !text ? ['body'] : ['id'] }, 400);
  }

  const record = await resolveMail(env.SUBMISSIONS, env, session.email, id);
  if (record instanceof Response) return record;
  if (record.prefix !== 'submissions/') return missingMail();
  const { key, item } = record;
  if (!item.email) {
    return json({ ok: false, outcome: 'invalid', errors: ['to'] }, 400);
  }

  const from = replyAddressFor(env, item);
  if (!senders(env).has(from)) return json({ ok: false, outcome: 'not-configured' }, 503);
  if (!allowedFrom(env, session.email).includes(from)) {
    return json({ ok: false, outcome: 'not-allowed', errors: ['from'] }, 403);
  }

  const subject = `Re: ${TOPIC_SUBJECT[item.topic] ?? TOPIC_SUBJECT.connect}`;
  const { ok, messageId } = await sendViaBrevoWithId(
    env,
    from,
    [item.email],
    subject,
    text,
    mailHtml(text, from, LOGO_REMOTE_URL),
  );
  if (!ok) {
    console.log(`inbox: reply send-error to submission by=${session.email}`);
    return json({ ok: false, outcome: 'send-error' }, 502);
  }

  const sentReply: SubmissionReply = { by: session.email, at: new Date().toISOString(), body: text, ...(messageId ? { messageId } : {}) };
  // Delivery succeeded. Neither filing attempt may turn it into a send failure.
  const kept = await updateThread(env.SUBMISSIONS, key, (t) => {
    if (!websiteThread(t) || t.id !== item.id) return false;
    t.replies = [...(t.replies ?? []), sentReply];
    return true;
  }).catch(() => null);
  if (!kept) console.error(`inbox: reply sent but not filed key=${key}`);
  const sentFiled = await storeSent(env, {
    by: session.email,
    from,
    to: [item.email],
    subject,
    body: text,
    kind: 'reply',
    threadId: item.id,
  });
  console.log(`inbox: reply sent by=${session.email}`);
  if (!kept || !sentFiled) return json({ ok: true, outcome: 'sent-not-filed', threadFiled: Boolean(kept), sentFiled }, 200);
  return json({ ok: true, outcome: 'sent' }, 200);
}

// ---- The visitor's emailed answers ------------------------------------------

export type InboundAnswer = {
  sender: string;
  subject: string;
  text: string;
  /** Its own Message-ID, and the ids it answers (In-Reply-To, References). */
  messageId?: string;
  inReplyTo?: string;
  references?: string;
};

const MESSAGE_ID = /<[^<>\s]+>/g;
const ids = (...headers: (string | undefined)[]) =>
  new Set(headers.flatMap((h) => (h ?? '').match(MESSAGE_ID) ?? []).map((id) => id.toLowerCase()));
const bare = (id: string) => id.trim().toLowerCase().replace(/^<|>$/g, '');

/**
 * A reply quotes what it answers; keep only what the visitor wrote. Cut at
 * the first quote header or quoted line — and keep the whole text when that
 * would leave nothing.
 */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const cut = lines.findIndex(
    (l, i) =>
      /^\s*>/.test(l) ||
      /^-{2,}\s*(original message|oorspronklike boodskap)\s*-{2,}/i.test(l.trim()) ||
      /^(on|op)\s.+(wrote|geskryf|het geskryf):\s*$/i.test(l.trim()) ||
      // "On … wrote:" folded over two lines by the sender's mail app.
      (/^(on|op)\s/i.test(l.trim()) && /(wrote|geskryf):\s*$/i.test(lines[i + 1]?.trim() ?? '')),
  );
  const kept = (cut < 0 ? lines : lines.slice(0, cut)).join('\n').trim();
  return kept || text.trim();
}

/**
 * Files an emailed answer under the website thread it answers, as an inbound
 * message; the thread turns unread and back under New. Matched by the
 * Message-ID of a reply we sent (In-Reply-To / References); failing that, by
 * the visitor's address on a thread we answered, under our current or legacy reply subject.
 * Returns the thread id, or null when it answers none — such mail is only
 * delivered to the church's mailbox, never shown in Board mail.
 */
export async function fileInboundAnswer(bucket: R2Bucket, answer: InboundAnswer): Promise<string | null> {
  const sender = answer.sender.trim().toLowerCase();
  const answers = ids(answer.inReplyTo, answer.references);
  const subject = answer.subject.toLowerCase();
  let byId: { key: string; id: string } | null = null;
  let bySender: { key: string; id: string; at: string } | null = null;
  const budget = { left: MAX_SCAN_OPS };
  for await (const key of mailKeys(bucket, 'submissions/', budget)) {
    if (key === null || budget.left-- <= 0) throw new Error('Board Mail scan limit reached');
    const obj = await bucket.get(key);
    if (!obj) continue;
    let item: Submission;
    try {
      item = (await obj.json()) as Submission;
    } catch {
      continue;
    }
    if (!websiteThread(item) || !matchesMailId(item.id, key) || item.trashedAt) continue;
    const ours = (item.replies ?? []).filter((r) => !r.inbound);
    if (ours.some((r) => r.messageId && answers.has(`<${bare(r.messageId)}>`))) {
      byId = { key, id: item.id };
      break;
    }
    const base = (TOPIC_SUBJECT[item.topic] ?? '').toLowerCase();
    const matchesSubject = (base && subject.includes(base)) ||
      (item.topic === 'connect' && subject.includes('jou boodskap aan tygerberg sda'));
    const last = ours[ours.length - 1];
    if (last && item.email?.toLowerCase() === sender && matchesSubject && (!bySender || last.at > bySender.at)) {
      bySender = { key, id: item.id, at: last.at };
    }
  }
  const hit = byId ?? bySender;
  if (!hit) return null;
  for await (const { key } of mailMatches(bucket, hit.id, budget)) {
    if (key === null) throw new Error('Board Mail scan limit reached');
    if (key !== hit.key) return null;
  }
  const messageId = answer.messageId ? `<${bare(answer.messageId)}>` : undefined;
  const entry: SubmissionReply = {
    by: sender,
    at: new Date().toISOString(),
    body: stripQuoted(answer.text),
    inbound: true,
    ...(messageId ? { messageId } : {}),
  };
  const kept = await updateThread(bucket, hit.key, (t) => {
    if (!websiteThread(t) || t.id !== hit.id || t.trashedAt) return false;
    // The same mail delivered twice is filed once.
    if (messageId && (t.replies ?? []).some((r) => r.inbound && r.messageId === messageId)) return false;
    t.replies = [...(t.replies ?? []), entry];
    return true;
  });
  return kept ? hit.id : null;
}
