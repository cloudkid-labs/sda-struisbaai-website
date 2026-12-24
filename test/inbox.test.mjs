import { strict as assert } from 'node:assert';
import { test, describe, beforeEach, afterEach } from 'node:test';
import { handleInboxList, handleInboxMessage, handleInboxReply, handleInboxDelete, handleInboxTrash, handleInboxSent, fileInboundAnswer, stripQuoted } from '../src/worker/inbox.ts';
import { isUnread, awaitingAnswer } from '../src/lib/mailUnread.ts';
import { signSession } from '../src/worker/auth.ts';
import { boardCopy } from '../src/data/boardCopy.ts';

/*
 * /api/mail/inbox, /message and /reply: session-gated reads and replies over
 * the SUBMISSIONS bucket. Fixture style follows test/contact.test.mjs.
 */

const SECRET = 'test-session-secret';
const BOARD_FROM = 'welkom@sdastruisbaai.co.za';
const OTHER_FROM = 'tesourier@sdastruisbaai.co.za';

function r2(seed = {}, pageSize = 1000) {
  const store = new Map(Object.entries(seed));
  const ops = [];
  // Each write gets a new etag, so conditional puts behave as R2's do.
  const etags = new Map([...store.keys()].map((k, i) => [k, `s${i}`]));
  let seq = 0;
  return {
    store,
    ops,
    bucket: {
      async put(key, value, opts = {}) {
        ops.push(['put', key, opts.onlyIf]);
        if (opts.onlyIf?.etagMatches && etags.get(key) !== opts.onlyIf.etagMatches) return null;
        if (opts.onlyIf?.etagDoesNotMatch === '*' && store.has(key)) return null;
        store.set(key, typeof value === 'string' ? value : String(value));
        etags.set(key, `e${++seq}`);
        return { key };
      },
      async get(key) {
        ops.push(['get', key]);
        const value = store.get(key);
        if (value === undefined) return null;
        return { etag: etags.get(key), async json() { return JSON.parse(value); } };
      },
      async delete(key) {
        ops.push(['delete', key]);
        store.delete(key);
      },
      async list({ prefix = '', limit = 1000, cursor } = {}) {
        ops.push(['list', prefix, cursor]);
        const remaining = [...store.keys()].filter((k) => k.startsWith(prefix) && (!cursor || k > cursor)).sort();
        const page = remaining.slice(0, Math.min(limit, pageSize));
        const objects = page.map((key) => ({ key }));
        return page.length < remaining.length
          ? { objects, truncated: true, cursor: page.at(-1) }
          : { objects, truncated: false };
      },
    },
  };
}

const item = (over = {}) => ({
  id: 'abc-1',
  submittedAt: '2026-10-25T10:00:00.000Z',
  topic: 'connect',
  name: 'Jan',
  email: 'jan@example.co.za',
  phone: null,
  lang: 'af',
  message: 'Hallo',
  replies: [],
  ...over,
});

const key = 'submissions/2026/10/25/2026-10-25T10:00:00.000Z-abc-1.json';

function mailSeed(prefix, count, record) {
  return Object.fromEntries(Array.from({ length: count }, (_, n) => {
    const id = `mail-${n}`;
    const at = new Date(Date.UTC(2026, 9, 25, 12, 0, n)).toISOString();
    return [`${prefix}/2026/10/25/${at}-${id}.json`, JSON.stringify(record(id, at, n))];
  }));
}

const env = (bucket, over = {}) => ({
  SESSION_SECRET: SECRET,
  BOARD_ALLOWED_EMAILS: 'boss@example.co.za,pa@example.co.za',
  BOARD_ADMIN_EMAILS: 'boss@example.co.za',
  BREVO_API_KEY: 'test-brevo-key',
  MAIL_SEND_FROM: `${BOARD_FROM},${OTHER_FROM},klerk@sdastruisbaai.co.za,kerk@sdastruisbaai.co.za`,
  SUBMISSIONS: bucket,
  ...over,
});

const get = (path, session) =>
  new Request(`https://x${path}`, {
    headers: { Origin: 'https://x', ...(session ? { cookie: `__Host-kerkraad=${session}` } : {}) },
  });

const post = (payload, session) =>
  new Request('https://x/api/mail/reply', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://x',
      ...(session ? { cookie: `__Host-kerkraad=${session}` } : {}),
    },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });

const realFetch = globalThis.fetch;
const realLog = console.log;
const realError = console.error;
let brevoCalls;

function mockBrevo({ ok = true } = {}) {
  brevoCalls = [];
  globalThis.fetch = async (url, init) => {
    brevoCalls.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify(ok ? { messageId: `<m${brevoCalls.length}@smtp-relay.mailin.fr>` } : {}), { status: ok ? 201 : 500 });
  };
}

beforeEach(() => {
  console.log = () => {};
  console.error = () => {};
});

afterEach(() => {
  console.log = realLog;
  console.error = realError;
  globalThis.fetch = realFetch;
});

describe('handleInboxList', () => {
  test('401 without a session, 503 without the bucket', async () => {
    assert.equal((await handleInboxList(get('/api/mail/inbox'), env(r2().bucket))).status, 401);
    const session = await signSession('boss@example.co.za', SECRET);
    const noBucket = await handleInboxList(get('/api/mail/inbox', session), env(undefined));
    assert.equal(noBucket.status, 503);
  });

  test('newest first, message omitted from summaries', async () => {
    const { bucket } = r2({
      'submissions/2026/10/24/2026-10-24T10:00:00.000Z-old.json': JSON.stringify(item({ id: 'old', submittedAt: '2026-10-24T10:00:00.000Z' })),
      [key]: JSON.stringify(item()),
    });
    const session = await signSession('boss@example.co.za', SECRET);
    const res = await handleInboxList(get('/api/mail/inbox', session), env(bucket));
    assert.equal(res.status, 200);
    const { items } = await res.json();
    assert.deepEqual(items.map((i) => i.id), ['abc-1', 'old']);
    assert.ok(!('message' in items[0]));
    assert.match(res.headers.get('cache-control') ?? '', /no-store/i);
  });

  test('returns the latest 100 visible threads even when R2 returns short pages', async () => {
    const { bucket, ops } = r2(mailSeed('submissions', 104, (id, submittedAt, n) => item({
      id, submittedAt,
      ...(n === 101 ? { replyFrom: OTHER_FROM } : {}),
      ...(n === 102 ? { trashedAt: submittedAt } : {}),
      ...(n === 103 ? { topic: 'email' } : {}),
    })), 100);
    const session = await signSession('pa@example.co.za', SECRET);
    const e = env(bucket, { BOARD_SEND_AS: `pa@example.co.za=${BOARD_FROM}` });
    const { items } = await (await handleInboxList(get('/api/mail/inbox', session), e)).json();
    assert.deepEqual(items.map((i) => i.id), Array.from({ length: 100 }, (_, n) => `mail-${100 - n}`));
    assert.deepEqual(ops.slice(0, 3).map(([op, key, cursor]) => [op, key.split('/').at(-1), cursor?.split('/').at(-1)]), [
      ['list', '', undefined],
      ['list', '', '2026-10-25T12:01:39.000Z-mail-99.json'],
      ['get', '2026-10-25T12:01:43.000Z-mail-103.json', undefined],
    ]);
    const trashed = await handleInboxList(get('/api/mail/inbox?trashed=1', session), e);
    assert.deepEqual((await trashed.json()).items.map((i) => i.id), ['mail-102']);
    assert.equal((await handleInboxMessage(get('/api/mail/message?id=mail-100', session), e)).status, 200);
    assert.equal((await handleInboxMessage(get('/api/mail/message?id=mail-101', session), e)).status, 404);
    mockBrevo();
    assert.equal((await handleInboxReply(post({ id: 'mail-100', body: 'Dankie' }, session), e)).status, 200);
    assert.equal((await handleInboxReply(post({ id: 'mail-101', body: 'Dankie' }, session), e)).status, 404);
    assert.equal(brevoCalls.length, 1);
  });
});

describe('handleInboxMessage', () => {
  test('404 on unknown id, 400 on path traversal', async () => {
    const session = await signSession('boss@example.co.za', SECRET);
    const e = env(r2().bucket);
    assert.equal((await handleInboxMessage(get('/api/mail/message?id=nope', session), e)).status, 404);
    assert.equal((await handleInboxMessage(get('/api/mail/message?id=../x', session), e)).status, 400);
  });

  test('returns the full thread', async () => {
    const { bucket } = r2({ [key]: JSON.stringify(item()) });
    const session = await signSession('boss@example.co.za', SECRET);
    const res = await handleInboxMessage(get('/api/mail/message?id=abc-1', session), env(bucket));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).item.message, 'Hallo');
  });

  test('legacy missing and null replies render as empty arrays in list and detail', async () => {
    const session = await signSession('boss@example.co.za', SECRET);
    for (const replies of [undefined, null]) {
      const { bucket } = r2({ [key]: JSON.stringify(item({ replies })) });
      const e = env(bucket);
      const list = await handleInboxList(get('/api/mail/inbox', session), e);
      assert.deepEqual((await list.json()).items[0].replies, []);
      const detail = await handleInboxMessage(get('/api/mail/message?id=abc-1', session), e);
      assert.equal(detail.status, 200);
      assert.deepEqual((await detail.json()).item.replies, []);
    }
  });

  test('invalid website render fields are skipped without hiding valid threads', async () => {
    const session = await signSession('boss@example.co.za', SECRET);
    const invalid = [
      { name: {} },
      { message: [] },
      { subject: {} },
      { replies: [{ by: 'pa@example.co.za', at: '2026-10-25T12:00:00.000Z', body: {} }] },
    ];
    const { bucket } = r2({
      [key]: JSON.stringify(item()),
      ...mailSeed('submissions', invalid.length, (id, submittedAt, n) => item({ id, submittedAt, ...invalid[n] })),
    }, 2);
    const e = env(bucket);
    const list = await handleInboxList(get('/api/mail/inbox', session), e);
    assert.deepEqual((await list.json()).items.map((item) => item.id), ['abc-1']);
    for (let n = 0; n < invalid.length; n++) {
      const res = await handleInboxMessage(get(`/api/mail/message?id=mail-${n}`, session), e);
      assert.equal(res.status, 404);
    }
  });

  test('unknown filenames and missing, non-string, or mismatched IDs never become Inbox rows or replies', async () => {
    const reply = { by: BOARD_FROM, at: '2026-10-27T12:00:00.000Z' };
    const badKey = 'submissions/unknown.json';
    const { bucket, ops } = r2({
      [key]: JSON.stringify(item({ replies: [{ ...reply, at: '2026-10-26T12:00:00.000Z' }] })),
      [badKey]: JSON.stringify(item({ id: undefined, replies: [reply] })),
      ...mailSeed('submissions', 3, (id, submittedAt, n) => item({
        id: [undefined, 5, 'wrong'][n], submittedAt, replies: [reply],
      })),
    });
    const session = await signSession('boss@example.co.za', SECRET);
    const list = await handleInboxList(get('/api/mail/inbox', session), env(bucket));
    assert.deepEqual((await list.json()).items.map((item) => item.id), ['abc-1']);
    assert.equal(await fileInboundAnswer(bucket, {
      sender: 'jan@example.co.za', subject: 'Re: Jou boodskap aan Struisbaai SDA', text: 'Dankie',
    }), 'abc-1');
    assert.deepEqual(ops.filter(([op]) => op === 'put').map(([, key]) => key), [key]);
  });
});

describe('handleInboxReply', () => {
  test('rejects non-POST, and 401 without a session', async () => {
    const e = env(r2().bucket);
    assert.equal((await handleInboxReply(new Request('https://x/api/mail/reply'), e)).status, 405);
    assert.equal((await handleInboxReply(post({ id: 'abc-1', body: 'Hi' }), e)).status, 401);
  });

  test('sends from the role address and appends the reply to the thread', async () => {
    mockBrevo();
    const { bucket, store } = r2({ [key]: JSON.stringify(item()) });
    const session = await signSession('boss@example.co.za', SECRET);
    const res = await handleInboxReply(post({ id: 'abc-1', body: 'Dankie vir jou boodskap.' }, session), env(bucket));
    assert.equal(res.status, 200);
    const sent = brevoCalls[0].body;
    assert.equal(sent.sender.email, BOARD_FROM);
    assert.equal(sent.replyTo.email, BOARD_FROM);
    assert.deepEqual(sent.to, [{ email: 'jan@example.co.za' }]);
    assert.ok(!('bcc' in sent));
    assert.doesNotMatch(JSON.stringify(sent), /tygerberg/i);
    assert.ok(sent.htmlContent.includes('Dankie vir jou boodskap.'));
    assert.ok(sent.htmlContent.includes(`mailto:${BOARD_FROM}`));
    assert.ok(sent.htmlContent.includes('src="https://sdastruisbaai.co.za/oauth-logo.png"'));
    assert.ok(!('attachment' in sent));
    const updated = JSON.parse(store.get(key));
    assert.equal(updated.replies.length, 1);
    assert.equal(updated.replies[0].by, 'boss@example.co.za');
  });

  test('Brevo failure becomes send-error without touching the thread', async () => {
    mockBrevo({ ok: false });
    const { bucket, store } = r2({ [key]: JSON.stringify(item()) });
    const session = await signSession('boss@example.co.za', SECRET);
    const res = await handleInboxReply(post({ id: 'abc-1', body: 'Hi' }, session), env(bucket));
    assert.equal(res.status, 502);
    assert.equal(JSON.parse(store.get(key)).replies.length, 0);
  });

  test('R2 failure after acceptance reports sent and attempts the Sent copy once', async () => {
    const session = await signSession('boss@example.co.za', SECRET);
    for (const [failure, sentFailure] of [
      ['get', false], ['put', false], ['conflict', false], [null, true], ['put', true],
    ]) {
      mockBrevo();
      const { bucket, store } = r2({ [key]: JSON.stringify(item()) });
      const { get: read, put } = bucket;
      const copies = [];
      bucket.get = async (recordKey) => {
        if (brevoCalls.length && failure === 'get') throw new Error('thread read failed');
        return read(recordKey);
      };
      bucket.put = async (recordKey, value, options) => {
        if (recordKey === key && failure === 'put') throw new Error('thread write failed');
        if (recordKey === key && failure === 'conflict') return null;
        if (recordKey.startsWith('sent/')) {
          copies.push(JSON.parse(value));
          if (sentFailure) throw new Error('sent write failed');
        }
        return put(recordKey, value, options);
      };
      const res = await handleInboxReply(post({ id: 'abc-1', body: 'Dankie' }, session), env(bucket));
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        ok: true, outcome: 'sent-not-filed', threadFiled: failure === null, sentFiled: !sentFailure,
      });
      assert.equal(brevoCalls.length, 1);
      assert.deepEqual(brevoCalls[0].body.to, [{ email: 'jan@example.co.za' }]);
      assert.ok(!('bcc' in brevoCalls[0].body));
      assert.equal(copies.length, 1);
      assert.equal(copies[0].threadId, 'abc-1');
      assert.deepEqual(copies[0].to, ['jan@example.co.za']);
      assert.equal(JSON.parse(store.get(key)).replies.length, failure === null ? 1 : 0);
    }
  });

  test('filing notices in both languages say the mail was sent and not to send it again', () => {
    for (const name of ['sentNotInThread', 'sentNotInSent', 'sentNotInEither']) {
      assert.match(boardCopy.en[name], /was sent.*do not send it again/i);
      assert.match(boardCopy.af[name], /is gestuur.*moenie dit weer stuur nie/i);
    }
  });

  test('unknown send status asks both languages to check before resending', () => {
    assert.match(boardCopy.en.errSend, /unknown.*check.*before resending/i);
    assert.match(boardCopy.af.errSend, /onseker.*bevestig.*voordat.*weer stuur/i);
  });

  test('400 when the visitor left no email address', async () => {
    mockBrevo();
    const { bucket } = r2({ [key]: JSON.stringify(item({ email: null })) });
    const session = await signSession('boss@example.co.za', SECRET);
    const res = await handleInboxReply(post({ id: 'abc-1', body: 'Hi' }, session), env(bucket));
    assert.equal(res.status, 400);
    assert.equal(brevoCalls.length, 0);
  });

  test('a fenced sender cannot see, so cannot reply to, a thread outside their addresses — 404', async () => {
    mockBrevo();
    const { bucket } = r2({ [key]: JSON.stringify(item()) });
    const session = await signSession('boss@example.co.za', SECRET);
    const res = await handleInboxReply(
      post({ id: 'abc-1', body: 'Hi' }, session),
      env(bucket, { BOARD_ADMIN_EMAILS: '', BOARD_SEND_AS: `boss@example.co.za=${OTHER_FROM}` }),
    );
    assert.equal(res.status, 404);
    assert.equal(brevoCalls.length, 0);
  });

  test('without the board sender configured a default reply fails closed', async () => {
    mockBrevo();
    const { bucket } = r2({ [key]: JSON.stringify(item()) });
    const session = await signSession('boss@example.co.za', SECRET);
    const res = await handleInboxReply(post({ id: 'abc-1', body: 'Hi' }, session), env(bucket, { MAIL_SEND_FROM: OTHER_FROM }));
    assert.equal(res.status, 503);
    assert.equal((await res.json()).outcome, 'not-configured');
    assert.equal(brevoCalls.length, 0);
  });

  test('a configured thread sender is kept when the member is authorised to use it', async () => {
    mockBrevo();
    const { bucket } = r2({ [key]: JSON.stringify(item({ replyFrom: ` ${OTHER_FROM.toUpperCase()} ` })) });
    const session = await signSession('pa@example.co.za', SECRET);
    const e = env(bucket, { BOARD_SEND_AS: `pa@example.co.za=${OTHER_FROM}` });
    const opened = (await (await handleInboxMessage(get('/api/mail/message?id=abc-1', session), e)).json()).item;
    assert.equal(opened.replyAs, OTHER_FROM);
    const res = await handleInboxReply(post({ id: 'abc-1', body: 'Hi' }, session), e);
    assert.equal(res.status, 200);
    assert.equal(brevoCalls[0].body.sender.email, OTHER_FROM);
    assert.equal(brevoCalls[0].body.replyTo.email, OTHER_FROM);
  });
});

describe('handleInboxTrash', () => {
  const trash = (id, session, source = 'inbox', restore = false) =>
    new Request(`https://x/api/mail/trash?id=${id}&source=${source}${restore ? '&restore=1' : ''}`, {
      method: 'PUT',
      headers: { Origin: 'https://x', ...(session ? { cookie: `__Host-kerkraad=${session}` } : {}) },
    });
  const sentKey = 'sent/2026/10/27/2026-10-27T10:00:00.000Z-abc123.json';
  const sentItem = (over = {}) => ({
    id: 'abc123',
    at: '2026-10-27T10:00:00.000Z',
    by: 'boss@example.co.za',
    from: BOARD_FROM,
    to: ['friend@example.co.za'],
    subject: 'Sondag se diens',
    body: 'Hallo daar',
    kind: 'compose',
    threadId: null,
    ...over,
  });

  test('401 without a session, 403 when no mailbox sender is authorised', async () => {
    const { bucket } = r2({ [key]: JSON.stringify(item()) });
    const session = await signSession('boss@example.co.za', SECRET);
    assert.equal((await handleInboxTrash(trash('abc-1'), env(bucket))).status, 401);
    const pa = await signSession('pa@example.co.za', SECRET);
    const res = await handleInboxTrash(trash('abc-1', pa), env(bucket, { BOARD_SEND_AS: 'pa@example.co.za=' }));
    assert.equal(res.status, 403);
    assert.equal((await res.json()).outcome, 'forbidden');
  });

  test('trash soft-deletes the thread; list with ?trashed=1 shows it, normal list does not', async () => {
    const { bucket, store } = r2({ [key]: JSON.stringify(item()) });
    const session = await signSession('boss@example.co.za', SECRET);
    assert.equal((await handleInboxTrash(trash('abc-1', session), env(bucket))).status, 200);
    const saved = JSON.parse(store.get(key));
    assert.ok(saved.trashedAt);

    const normal = await handleInboxList(get('/api/mail/inbox?trashed=0', session), env(bucket));
    assert.equal((await normal.json()).items.length, 0);
    const onlyTrashed = await handleInboxList(get('/api/mail/inbox?trashed=1', session), env(bucket));
    assert.equal((await onlyTrashed.json()).items.length, 1);
  });

  test('404 on unknown id', async () => {
    const { bucket } = r2({ [key]: JSON.stringify(item()) });
    const session = await signSession('boss@example.co.za', SECRET);
    assert.equal((await handleInboxTrash(trash('nope', session), env(bucket))).status, 404);
  });

  test('trash and restore target only the selected ID and source', async () => {
    const { bucket, store, ops } = r2({ [key]: JSON.stringify(item()), [sentKey]: JSON.stringify(sentItem()) });
    const session = await signSession('boss@example.co.za', SECRET);
    const e = env(bucket);
    assert.equal((await handleInboxTrash(trash('abc-1', session, ''), e)).status, 400);
    assert.deepEqual(ops, []);
    assert.equal((await handleInboxTrash(trash('abc-1', session, 'sent'), e)).status, 404);
    assert.equal((await handleInboxTrash(trash('abc123', session, 'sent'), e)).status, 200);
    assert.equal(JSON.parse(store.get(key)).trashedAt, undefined);
    assert.ok(JSON.parse(store.get(sentKey)).trashedAt);
    assert.equal((await handleInboxTrash(trash('abc123', session, 'sent', true), e)).status, 200);
    assert.equal(JSON.parse(store.get(sentKey)).trashedAt, undefined);
    assert.deepEqual(ops.filter(([op]) => op === 'put' || op === 'delete').map(([op, key]) => [op, key]), [
      ['put', sentKey], ['put', sentKey],
    ]);
  });

  test('restore clears trashedAt and the thread leaves the trash list', async () => {
    const { bucket, store } = r2({ [key]: JSON.stringify(item({ trashedAt: '2026-10-26T10:00:00.000Z' })) });
    const session = await signSession('boss@example.co.za', SECRET);
    const res = await handleInboxTrash(trash('abc-1', session, 'inbox', true), env(bucket));
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(store.get(key)).trashedAt, undefined);
    const onlyTrashed = await handleInboxList(get('/api/mail/inbox?trashed=1', session), env(bucket));
    assert.equal((await onlyTrashed.json()).items.length, 0);
  });

  test('ordinary admins cannot trash or restore private mail', async () => {
    const archive = 'archive@example.co.za';
    const admin = await signSession('boss@example.co.za', SECRET);
    const superAdmin = 'super@example.co.za';
    for (const restore of [false, true]) {
      const trashedAt = restore ? '2026-10-26T10:00:00.000Z' : undefined;
      const { bucket, ops } = r2({
        [key]: JSON.stringify(item({ trashedAt, email: archive })),
        [sentKey]: JSON.stringify(sentItem({ trashedAt, to: [archive] })),
      });
      const e = env(bucket, { BOARD_ADMIN_EMAILS: `boss@example.co.za,${superAdmin}`,
        BOARD_SUPER_ADMIN_EMAILS: superAdmin, BOARD_ADMIN_ONLY_EMAILS: archive });
      const absent = await handleInboxTrash(trash('absent', admin, 'inbox', restore), e);
      assert.equal(absent.status, 404);
      const expected = await absent.json();
      for (const [id, source] of [['abc-1', 'inbox'], ['abc123', 'sent']]) {
        const res = await handleInboxTrash(trash(id, admin, source, restore), e);
        assert.equal(res.status, 404);
        assert.deepEqual(await res.json(), expected);
      }
      assert.ok(ops.every(([op]) => op === 'list' || op === 'get'));
      for (const [id, source] of [['abc-1', 'inbox'], ['abc123', 'sent']]) {
        assert.equal((await handleInboxTrash(trash(id, await signSession(superAdmin, SECRET), source, restore), e)).status, 200);
      }
    }
  });

  test('ambiguous IDs across prefixes and later pages never select a record', async () => {
    const session = await signSession('boss@example.co.za', SECRET);
    const archive = 'archive@example.co.za';
    const hiddenAdmin = await signSession('pa@example.co.za', SECRET);
    const sentDup = sentKey.replace('-abc123.json', '-abc-1.json');
    const inboxDup = key.replace('10:00:00.000Z', '11:00:00.000Z');
    for (const [duplicate, record] of [[sentDup, sentItem({ id: 'abc-1' })], [inboxDup, item()]]) {
      const { bucket, ops } = r2({ [key]: JSON.stringify(item()), [duplicate]: JSON.stringify(record) }, 1);
      const e = env(bucket);
      mockBrevo();
      const requests = [
        [handleInboxTrash, trash('abc-1', session)],
        [handleInboxTrash, trash('abc-1', session, 'inbox', true)],
        [handleInboxMessage, get('/api/mail/message?id=abc-1', session)],
        [handleInboxReply, post({ id: 'abc-1', body: 'hi' }, session)],
      ];
      if (duplicate === sentDup) requests.push([handleInboxSent, get('/api/mail/sent?id=abc-1', session)]);
      for (const [handler, req] of requests) {
        const res = await handler(req, e);
        assert.equal(res.status, 409);
        assert.deepEqual(await res.json(), { ok: false, outcome: 'mail-conflict' });
      }
      assert.equal(brevoCalls.length, 0);
      assert.ok(ops.every(([op]) => op === 'list' || op === 'get'));
    }
    const { bucket, ops } = r2({
      [key]: JSON.stringify(item()),
      [sentDup]: JSON.stringify(sentItem({ id: 'abc-1', to: [archive] })),
    });
    const e = env(bucket, { BOARD_ADMIN_EMAILS: 'boss@example.co.za,pa@example.co.za',
      BOARD_SUPER_ADMIN_EMAILS: 'boss@example.co.za', BOARD_ADMIN_ONLY_EMAILS: archive });
    for (const [handler, req] of [
      [handleInboxTrash, trash('abc-1', hiddenAdmin)],
      [handleInboxMessage, get('/api/mail/message?id=abc-1', hiddenAdmin)],
      [handleInboxTrash, trash('1', hiddenAdmin)],
    ]) {
      const res = await handler(req, e);
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { ok: false, outcome: 'invalid', errors: ['id'] });
    }
    assert.ok(ops.every(([op]) => op === 'list' || op === 'get'));
  });

  test('trash does not clobber an in-flight thread update', async () => {
    const { bucket, store } = r2({ [key]: JSON.stringify(item()) });
    const put = bucket.put;
    const updated = item({ replies: [{ by: BOARD_FROM, at: '2026-10-26T10:00:00.000Z', body: 'An answer' }] });
    bucket.put = async (...args) => {
      await put(key, JSON.stringify(updated));
      return put(...args);
    };
    const session = await signSession('boss@example.co.za', SECRET);
    const res = await handleInboxTrash(trash('abc-1', session), env(bucket));
    assert.equal(res.status, 409);
    assert.deepEqual(JSON.parse(store.get(key)), updated);
  });

  test('an incomplete ID scan does not inspect or mutate even its first match', async () => {
    const archive = 'archive@example.co.za';
    const { bucket, ops } = r2({
      [key]: JSON.stringify(item({ email: archive })),
      ...mailSeed('sent', 948, (id, at) => sentItem({ id, at })),
    }, 1);
    const session = await signSession('boss@example.co.za', SECRET);
    const e = env(bucket, { BOARD_SUPER_ADMIN_EMAILS: 'super@example.co.za', BOARD_ADMIN_ONLY_EMAILS: archive });
    for (const id of ['abc-1', 'missing']) {
      ops.length = 0;
      const res = await handleInboxTrash(trash(id, session), e);
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), { ok: false, outcome: 'mailbox-limit' });
      assert.equal(ops.length, 948);
      assert.ok(ops.every(([op]) => op === 'list'));
    }
  });
});

describe('handleInboxSent', () => {
  const sentKey = 'sent/2026/10/27/2026-10-27T10:00:00.000Z-abc123.json';
  const sentItem = (over = {}) => ({
    id: 'abc123',
    at: '2026-10-27T10:00:00.000Z',
    by: 'boss@example.co.za',
    from: BOARD_FROM,
    to: ['friend@example.co.za'],
    subject: 'Sondag se diens',
    body: 'Hallo daar',
    kind: 'compose',
    threadId: null,
    ...over,
  });

  test('401 without a session, 503 without the bucket', async () => {
    assert.equal((await handleInboxSent(get('/api/mail/sent'), env(undefined))).status, 401);
    const session = await signSession('boss@example.co.za', SECRET);
    assert.equal((await handleInboxSent(get('/api/mail/sent', session), env(undefined))).status, 503);
  });

  test('lists newest first with bodies omitted, reads one fully', async () => {
    mockBrevo();
    const { bucket } = r2({ [sentKey]: JSON.stringify(sentItem()) });
    const session = await signSession('boss@example.co.za', SECRET);
    const list = await handleInboxSent(get('/api/mail/sent', session), env(bucket));
    assert.equal(list.status, 200);
    const items = (await list.json()).items;
    assert.equal(items.length, 1);
    assert.equal(items[0].subject, 'Sondag se diens');
    assert.ok(!('body' in items[0]));
    const one = await handleInboxSent(get('/api/mail/sent?id=abc123', session), env(bucket));
    assert.equal((await one.json()).item.body, 'Hallo daar');
  });

  test('malformed Sent text fields and thread IDs are not returned to the UI', async () => {
    const session = await signSession('boss@example.co.za', SECRET);
    const { bucket } = r2({
      [sentKey]: JSON.stringify(sentItem()),
      'sent/unknown.json': JSON.stringify(sentItem({ id: undefined })),
      ...mailSeed('sent', 4, (id, at, n) => sentItem({
        id, at, ...[{ subject: { invalid: true } }, { body: [] }, { at: {} }, { threadId: [] }][n],
      })),
    }, 2);
    const e = env(bucket);
    const list = await handleInboxSent(get('/api/mail/sent', session), e);
    assert.deepEqual((await list.json()).items.map((item) => item.id), ['abc123']);
    for (let n = 0; n < 4; n++) {
      const res = await handleInboxSent(get(`/api/mail/sent?id=mail-${n}`, session), e);
      assert.equal(res.status, 404);
    }
  });

  test('oversized Sent fails explicitly within the budget; later-page ID actions still work', async () => {
    const archive = 'archive@example.co.za';
    const { bucket, ops } = r2(mailSeed('sent', 1003, (id, at, n) => sentItem({
      id, at, from: n === 1001 ? OTHER_FROM : BOARD_FROM,
      ...(n === 1002 ? { to: [archive] } : {}),
    })));
    const session = await signSession('pa@example.co.za', SECRET);
    const e = env(bucket, { BOARD_SEND_AS: `pa@example.co.za=${BOARD_FROM}`, BOARD_ADMIN_ONLY_EMAILS: archive });
    const list = await handleInboxSent(get('/api/mail/sent', session), e);
    assert.equal(list.status, 503);
    assert.deepEqual(await list.json(), { ok: false, outcome: 'mailbox-limit' });
    assert.deepEqual(ops, [['list', 'sent/', undefined]]);
    assert.equal((await handleInboxSent(get('/api/mail/sent?id=mail-1000', session), e)).status, 200);
    assert.equal((await handleInboxSent(get('/api/mail/sent?id=mail-1001', session), e)).status, 404);
    assert.equal((await handleInboxSent(get('/api/mail/sent?id=mail-1002', session), e)).status, 404);

    const admin = await signSession('boss@example.co.za', SECRET);
    const change = (path, method) => new Request(get(path, admin), { method, headers: { Origin: 'https://x', cookie: `__Host-kerkraad=${admin}` } });
    assert.equal((await handleInboxTrash(change('/api/mail/trash?id=mail-1000&source=sent', 'PUT'), e)).status, 200);
    assert.equal((await handleInboxSent(get('/api/mail/sent?id=mail-1000', session), e)).status, 404);
    assert.equal((await handleInboxSent(get('/api/mail/sent?id=mail-1000&trashed=1', session), e)).status, 200);
    assert.equal((await handleInboxTrash(change('/api/mail/trash?id=mail-1000&source=sent&restore=1', 'PUT'), e)).status, 200);
    assert.equal((await handleInboxSent(get('/api/mail/sent?id=mail-1000&trashed=1', session), e)).status, 404);
  });

  test('Sent counts both cursor pages against its body-read budget', async () => {
    const session = await signSession('boss@example.co.za', SECRET);
    for (const count of [948, 949]) {
      const { bucket, ops } = r2(mailSeed('sent', count, (id, at) => sentItem({ id, at })), 500);
      const res = await handleInboxSent(get('/api/mail/sent', session), env(bucket));
      assert.equal(ops.filter(([op]) => op === 'list').length, 2);
      if (count === 948) {
        assert.equal(res.status, 200);
        const { items } = await res.json();
        assert.equal(items.length, count);
        assert.equal(items[0].id, 'mail-947');
        assert.equal(items.at(-1).id, 'mail-0');
        assert.equal(ops.length, 950);
      } else {
        assert.equal(res.status, 503);
        assert.deepEqual(await res.json(), { ok: false, outcome: 'mailbox-limit' });
        assert.equal(ops.length, 2);
      }
    }
  });

  test('a reply files a sent record for the Sent box', async () => {
    mockBrevo();
    const { bucket, store, ops } = r2({ [key]: JSON.stringify(item()) });
    const session = await signSession('boss@example.co.za', SECRET);
    const res = await handleInboxReply(post({ id: 'abc-1', body: 'Dankie' }, session), env(bucket));
    assert.equal(res.status, 200);
    const sentKeys = [...store.keys()].filter((k) => k.startsWith('sent/'));
    assert.equal(sentKeys.length, 1);
    assert.deepEqual(ops.find(([op, key]) => op === 'put' && key === sentKeys[0])?.[2], { etagDoesNotMatch: '*' });
    const recorded = JSON.parse(store.get(sentKeys[0]));
    assert.equal(recorded.kind, 'reply');
    assert.equal(recorded.threadId, 'abc-1');
    assert.equal(recorded.body, 'Dankie');
    assert.equal(JSON.parse(store.get(key)).replies[0].body, 'Dankie');
  });
});

describe('Board mail shows website enquiries only', () => {
  const emailKey = 'submissions/2026/11/01/2026-11-01T18:07:00.000Z-mail-1.json';
  const emailItem = item({ id: 'mail-1', topic: 'email', submittedAt: '2026-11-01T18:07:00.000Z', replyFrom: 'sanet@example.co.za', subject: 'Laura verslag' });

  test('inbox, message and reply skip mail that is not from the website forms', async () => {
    const { bucket } = r2({ [key]: JSON.stringify(item()), [emailKey]: JSON.stringify(emailItem) });
    const session = await signSession('boss@example.co.za', SECRET);
    const { items } = await (await handleInboxList(get('/api/mail/inbox', session), env(bucket))).json();
    assert.deepEqual(items.map((i) => i.id), ['abc-1']);
    assert.equal((await handleInboxMessage(get('/api/mail/message?id=mail-1', session), env(bucket))).status, 404);
    mockBrevo();
    assert.equal((await handleInboxReply(post({ id: 'mail-1', body: 'x' }, session), env(bucket))).status, 404);
    assert.equal(brevoCalls.length, 0);
  });
});

describe('read state', () => {
  test('opening a thread marks it read for the whole board; the list then counts it read', async () => {
    const { bucket, store } = r2({ [key]: JSON.stringify(item()) });
    const session = await signSession('pa@example.co.za', SECRET);
    const before = (await (await handleInboxList(get('/api/mail/inbox', session), env(bucket))).json()).items;
    assert.equal(before.filter(isUnread).length, 1);
    const opened = (await (await handleInboxMessage(get('/api/mail/message?id=abc-1', session), env(bucket))).json()).item;
    assert.ok(opened.readAt);
    assert.equal(opened.readBy, 'pa@example.co.za');
    assert.equal(JSON.parse(store.get(key)).readBy, 'pa@example.co.za');
    const boss = await signSession('boss@example.co.za', SECRET);
    const after = (await (await handleInboxList(get('/api/mail/inbox', boss), env(bucket))).json()).items;
    assert.equal(after.filter(isUnread).length, 0);
  });

  test('a visitor answer after it was read makes it unread and New again', () => {
    const t = item({ readAt: '2026-10-26T09:00:00.000Z', replies: [{ by: 'boss@example.co.za', at: '2026-10-26T10:00:00.000Z' }] });
    assert.equal(isUnread(t), false);
    assert.equal(awaitingAnswer(t), false);
    t.replies.push({ by: 'jan@example.co.za', at: '2026-10-27T10:00:00.000Z', inbound: true });
    assert.equal(isUnread(t), true);
    assert.equal(awaitingAnswer(t), true);
    t.readAt = '2026-10-27T11:00:00.000Z';
    assert.equal(isUnread(t), false, 'opened after the answer');
    assert.equal(awaitingAnswer(t), true, 'still waiting for the board to answer');
  });
});

describe('admins can always reply', () => {
  test('a Bible study thread with a stale Tygerberg address is answered from Struisbaai', async () => {
    mockBrevo();
    const { bucket } = r2({ [key]: JSON.stringify(item({ topic: 'bible-study', replyFrom: 'welkom@sdatygerberg.co.za' })) });
    const session = await signSession('boss@example.co.za', SECRET);
    const opened = (await (await handleInboxMessage(get('/api/mail/message?id=abc-1', session), env(bucket))).json()).item;
    assert.equal(opened.replyAs, BOARD_FROM);
    const res = await handleInboxReply(post({ id: 'abc-1', body: 'Dankie.' }, session), env(bucket));
    assert.equal(res.status, 200);
    assert.equal(brevoCalls[0].body.sender.email, BOARD_FROM);
  });
});

describe('threads: the board replies, the visitor answers by email', () => {
  test('inbound reply matching checks later pages before falling back to the sender', async () => {
    const { bucket } = r2(mailSeed('submissions', 4, (id, submittedAt, n) => item({
      id, submittedAt,
      replies: n === 0 ? {} : n === 1 ? [null] : [{ by: BOARD_FROM, at: submittedAt, messageId: `<reply-${n}@example.co.za>` }],
    })), 1);
    const answer = { sender: 'jan@example.co.za', subject: 'Re: Jou boodskap aan Struisbaai SDA', text: 'Dankie' };
    assert.equal(await fileInboundAnswer(bucket, { ...answer, inReplyTo: '<reply-2@example.co.za>' }), 'mail-2');
    assert.equal(await fileInboundAnswer(bucket, answer), 'mail-3');
    assert.equal(await fileInboundAnswer(bucket, { ...answer, sender: 'other@example.co.za' }), null);
  });

  test('inbound reply budget exhaustion does not file a provisional sender match', async () => {
    const { bucket, ops } = r2(mailSeed('submissions', 1001, (id, submittedAt, n) => item({
      id, submittedAt,
      replies: n === 0 || n === 1000
        ? [{ by: BOARD_FROM, at: submittedAt, messageId: `<reply-${n}@example.co.za>` }]
        : [],
    })));
    await assert.rejects(fileInboundAnswer(bucket, {
      sender: 'jan@example.co.za', subject: 'Re: Jou boodskap aan Struisbaai SDA', text: 'Dankie',
      inReplyTo: '<reply-1000@example.co.za>',
    }), /scan limit reached/);
    assert.equal(ops.length, 950);
    assert.ok(ops.every(([op]) => op === 'list' || op === 'get'));
  });

  test('the reply keeps the Message-ID Brevo gave it; the answer is filed under the thread', async () => {
    mockBrevo();
    const { bucket, store } = r2({ [key]: JSON.stringify(item()) });
    const session = await signSession('boss@example.co.za', SECRET);
    await handleInboxReply(post({ id: 'abc-1', body: 'Welkom!' }, session), env(bucket));
    const sent = JSON.parse(store.get(key)).replies[0];
    assert.equal(sent.messageId, '<m1@smtp-relay.mailin.fr>');
    assert.equal(brevoCalls[0].body.subject, 'Re: Jou boodskap aan Struisbaai SDA');

    const id = await fileInboundAnswer(bucket, {
      sender: 'Jan@Example.co.za', subject: 'Re: Jou boodskap aan Struisbaai SDA', text: 'Baie dankie!',
      messageId: '<a1@example.co.za>', inReplyTo: '<m1@smtp-relay.mailin.fr>',
    });
    assert.equal(id, 'abc-1');
    const thread = JSON.parse(store.get(key));
    assert.deepEqual(thread.replies.map((r) => [r.by, Boolean(r.inbound)]), [['boss@example.co.za', false], ['jan@example.co.za', true]]);
    assert.equal(isUnread(thread), true);

    // The same mail delivered twice is filed once.
    await fileInboundAnswer(bucket, { sender: 'jan@example.co.za', subject: 'Re: x', text: 'Baie dankie!', messageId: '<a1@example.co.za>', inReplyTo: '<m1@smtp-relay.mailin.fr>' });
    assert.equal(JSON.parse(store.get(key)).replies.length, 2);

    // The board answers again, then sees it.
    await handleInboxReply(post({ id: 'abc-1', body: 'Sien jou Sabbat.' }, session), env(bucket));
    assert.equal(JSON.parse(store.get(key)).replies.length, 3);
    assert.equal(awaitingAnswer(JSON.parse(store.get(key))), false);
  });

  for (const church of ['Struisbaai', 'Tygerberg']) {
    test(`without threading headers, the ${church} subject matches only the answering visitor's Connect thread`, async () => {
      const answered = item({ replies: [{ by: 'boss@example.co.za', at: '2026-10-26T10:00:00.000Z' }] });
      const bibleKey = key.replace('abc-1', 'bible-1');
      const bible = item({ id: 'bible-1', topic: 'bible-study', replies: [{ by: 'boss@example.co.za', at: '2026-10-27T10:00:00.000Z' }] });
      const { bucket, store } = r2({ [key]: JSON.stringify(answered), [bibleKey]: JSON.stringify(bible) });
      const answer = { sender: 'jan@example.co.za', subject: `RE: Jou boodskap aan ${church} SDA`, text: 'Ja' };
      assert.equal(await fileInboundAnswer(bucket, { ...answer, sender: 'other@example.co.za' }), null);
      assert.equal(store.get(key), JSON.stringify(answered));
      assert.equal(await fileInboundAnswer(bucket, answer), 'abc-1');
      assert.deepEqual(JSON.parse(store.get(key)).replies.map((r) => r.by), ['boss@example.co.za', answer.sender]);
      assert.equal(store.get(bibleKey), JSON.stringify(bible));
    });
  }

  test('anything else is not filed: a thread we never answered, another sender, another subject', async () => {
    const { bucket, store } = r2({ [key]: JSON.stringify(item()) });
    assert.equal(await fileInboundAnswer(bucket, { sender: 'jan@example.co.za', subject: 'Re: Jou boodskap aan Struisbaai SDA', text: 'x' }), null);
    const answered = item({ replies: [{ by: 'boss@example.co.za', at: '2026-10-26T10:00:00.000Z' }] });
    store.set(key, JSON.stringify(answered));
    assert.equal(await fileInboundAnswer(bucket, { sender: 'other@example.co.za', subject: 'Re: Jou boodskap aan Struisbaai SDA', text: 'x' }), null);
    assert.equal(await fileInboundAnswer(bucket, { sender: 'jan@example.co.za', subject: 'Laura verslag', text: 'x' }), null);
  });

  test('stripQuoted keeps what the visitor wrote', () => {
    assert.equal(stripQuoted('Ja dankie\n\nOn Sun, 1 Nov 2026, Welkom wrote:\n> Hallo'), 'Ja dankie');
    assert.equal(stripQuoted('Ja\n\nOp So. 1 Nov. 2026 om 10:00 het Welkom geskryf:\n> Hallo'), 'Ja');
    assert.equal(stripQuoted('Ja\n-----Original Message-----\nFrom: x'), 'Ja');
    assert.equal(stripQuoted('> only a quote'), '> only a quote', 'never empties the message');
  });
});

describe('each member sees only the mail of addresses they may send as', () => {
  const sentKey = (id, from) => [`sent/2026/11/01/2026-11-01T10:00:00.000Z-${id}.json`, JSON.stringify({ id, at: '2026-11-01T10:00:00.000Z', by: 'x@example.co.za', from, to: ['v@example.co.za'], subject: 's', body: 'b', kind: 'compose', threadId: null })];
  const fenced = {
    BOARD_ADMIN_EMAILS: 'boss@example.co.za',
    BOARD_SEND_AS: `pa@example.co.za=${OTHER_FROM},${BOARD_FROM};kerk@example.co.za=kerk@sdastruisbaai.co.za`,
    BOARD_ALLOWED_EMAILS: 'boss@example.co.za,pa@example.co.za,kerk@example.co.za',
  };
  const seed = () =>
    r2({
      [key]: JSON.stringify(item()),
      ...Object.fromEntries([sentKey('s-welkom', BOARD_FROM), sentKey('s-klerk', 'klerk@sdastruisbaai.co.za'), sentKey('s-tes', OTHER_FROM)]),
    }).bucket;

  test('inbox: website enquiries (answered as welkom@) only for members who may send as welkom@', async () => {
    const bucket = seed();
    const list = async (email) => (await (await handleInboxList(get('/api/mail/inbox', await signSession(email, SECRET)), env(bucket, fenced))).json()).items.map((i) => i.id);
    assert.deepEqual(await list('pa@example.co.za'), ['abc-1']);
    assert.deepEqual(await list('kerk@example.co.za'), []);
    assert.deepEqual(await list('boss@example.co.za'), ['abc-1']);
    const read = await handleInboxMessage(get('/api/mail/message?id=abc-1', await signSession('kerk@example.co.za', SECRET)), env(bucket, fenced));
    assert.equal(read.status, 404);
  });

  test('sent: only items from addresses the member may send as; admins see all', async () => {
    const bucket = seed();
    const sent = async (email) => (await (await handleInboxSent(get('/api/mail/sent', await signSession(email, SECRET)), env(bucket, fenced))).json()).items.map((i) => i.id).sort();
    assert.deepEqual(await sent('pa@example.co.za'), ['s-tes', 's-welkom']);
    assert.deepEqual(await sent('kerk@example.co.za'), []);
    assert.deepEqual(await sent('boss@example.co.za'), ['s-klerk', 's-tes', 's-welkom']);
    const one = await handleInboxSent(get('/api/mail/sent?id=s-klerk', await signSession('pa@example.co.za', SECRET)), env(bucket, fenced));
    assert.equal(one.status, 404);
  });
});

describe('mailbox-scoped permanent deletion', () => {
  const trashedAt = '2026-10-26T10:00:00.000Z';
  const del = (session, origin = 'https://x') => new Request('https://x/api/mail/message?id=abc-1&source=inbox', {
    method: 'DELETE', headers: { Origin: origin, cookie: `__Host-kerkraad=${session}` },
  });
  test('sender can clear their own trashed thread but cannot delete an active thread', async () => {
    const session = await signSession('pa@example.co.za', SECRET);
    for (const trashed of [false, true]) {
      const { bucket, store } = r2({ [key]: JSON.stringify(item(trashed ? { trashedAt } : {})) });
      const e = env(bucket, { BOARD_SEND_AS: 'pa@example.co.za=welkom@sdastruisbaai.co.za' });
      assert.equal((await handleInboxDelete(del(session), e)).status, trashed ? 200 : 409);
      assert.equal(store.size, trashed ? 0 : 1);
    }
  });
  test('cross-origin, different mailbox and protected mail are not deleted', async () => {
    const session = await signSession('pa@example.co.za', SECRET);
    const { bucket, store } = r2({ [key]: JSON.stringify(item({ trashedAt })) });
    assert.equal((await handleInboxDelete(del(session, 'https://other.example.test'), env(bucket))).status, 403);
    assert.equal((await handleInboxDelete(del(session), env(bucket, { BOARD_SEND_AS: 'pa@example.co.za=kerk@sdastruisbaai.co.za' }))).status, 404);
    const protectedRecord = r2({ [key]: JSON.stringify(item({ trashedAt, email: 'archive@example.test' })) });
    assert.equal((await handleInboxDelete(del(session), env(protectedRecord.bucket, { BOARD_ADMIN_ONLY_EMAILS: 'archive@example.test' }))).status, 404);
    assert.equal(protectedRecord.store.size, 1);
    assert.equal(store.size, 1);
  });
});
