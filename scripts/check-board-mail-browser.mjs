// node --import ./test/register.mjs scripts/check-board-mail-browser.mjs <path-to-playwright/index.mjs>
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { signSession } from '../src/worker/auth.ts';
import { handleInboxList, handleInboxMessage, handleInboxSent, handleInboxTrash, handleInboxDelete } from '../src/worker/inbox.ts';
import { r2Mock } from '../test/r2Mock.mjs';

assert.ok(process.argv[2], 'Pass the path to an existing Playwright installation (index.mjs).');
const { chromium } = await import(pathToFileURL(resolve(process.argv[2])).href);
const bundle = await build({
  stdin: {
    contents: `
      import { createRoot } from 'react-dom/client';
      import { LanguageProvider } from './src/context/LanguageContext';
      import { BoardMail } from './src/components/react/BoardMail';
      createRoot(document.querySelector('#app')).render(<LanguageProvider><BoardMail /></LanguageProvider>);
    `,
    loader: 'tsx',
    resolveDir: resolve(import.meta.dirname, '..'),
  },
  bundle: true, write: false, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
});

const origin = 'http://board-mail.test';
const sender = 'welkom@sdastruisbaai.co.za';
const admin = 'clerk@example.test';
const at = '2026-11-01T12:00:00.000Z';
const bucket = r2Mock();
const inboxKey = (id) => `submissions/2026/11/01/${at}-${id}.json`;
const sentKey = `sent/2026/11/01/${at}-out-b.json`;
for (const [id, name] of [['a', 'Visitor A'], ['b', 'Visitor B']]) {
  await bucket.put(inboxKey(id), JSON.stringify({
    id, name, topic: 'connect', submittedAt: at, readAt: at, email: `${id}@example.test`,
    message: `Enquiry ${id}`, replies: [],
  }));
}
await bucket.put(sentKey, JSON.stringify({
  id: 'out-b', at, by: admin, from: sender, to: ['sent-b@example.test'],
  subject: 'Sent message B', body: 'Sent text', kind: 'compose', threadId: null,
}));
const env = { SUBMISSIONS: bucket, SESSION_SECRET: 'fixture', BOARD_ALLOWED_EMAILS: admin, BOARD_SEND_AS: `${admin}=${sender}`, MAIL_SEND_FROM: sender };
const session = await signSession(admin, env.SESSION_SECRET);
const writes = [];
const put = bucket.put;
bucket.put = async (key, ...args) => {
  writes.push(key);
  return put(key, ...args);
};

const pending = Promise.withResolvers();
const replies = [];
const trashRequests = [];
const unexpected = [];
const browser = await chromium.launch(process.env.BOARD_MAIL_CHROMIUM ? { executablePath: process.env.BOARD_MAIL_CHROMIUM } : {});
try {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(5_000);
  page.on('pageerror', (error) => unexpected.push(error.message));
  await page.addInitScript(() => localStorage.setItem('struisbaai-lang', 'en'));
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) {
      unexpected.push(req.url());
      return route.abort();
    }
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<div id="app"></div><script src="/app.js"></script>' });
    if (url.pathname === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
    if (url.pathname === '/api/mail/session') return route.fulfill({ json: { email: admin, admin: false, canManageMail: true, allowedFrom: [sender] } });
    if (url.pathname === '/api/mail/reply') {
      replies.push(req.postDataJSON());
      await pending.promise;
      return route.fulfill({ json: { ok: true, outcome: 'sent-not-filed', sentFiled: true, threadFiled: false } });
    }
    const handler = {
      '/api/mail/inbox': handleInboxList, '/api/mail/message': req.method() === 'DELETE' ? handleInboxDelete : handleInboxMessage,
      '/api/mail/sent': handleInboxSent, '/api/mail/trash': handleInboxTrash,
    }[url.pathname];
    if (!handler) {
      unexpected.push(req.url());
      return route.abort();
    }
    if (handler === handleInboxTrash) trashRequests.push(url.search);
    const res = await handler(new Request(req.url(), {
      method: req.method(), headers: { Origin: req.headers()['origin'] ?? '', cookie: `__Host-kerkraad=${session}` },
    }), env);
    return route.fulfill({ status: res.status, json: await res.json() });
  });

  const button = (name) => page.getByRole('button', { name, exact: true });
  const tab = (name) => page.getByRole('tab', { name, exact: true });
  const open = async (name) => {
    await button(name).click();
    await page.getByRole('heading', { name, exact: true }).waitFor();
  };
  const draft = page.locator('textarea');
  await page.goto(origin);
  await open('Visitor A');
  await draft.fill('Private draft for A');
  await button('Back to the inbox').click();
  await open('Visitor B');
  assert.equal(await draft.inputValue(), '');
  assert.ok(await button('Send reply').isDisabled());
  assert.deepEqual(replies, []);

  await button('Back to the inbox').click();
  await open('Visitor A');
  await draft.fill('A pending reply');
  const replyRequest = page.waitForRequest('**/api/mail/reply');
  await button('Send reply').click();
  await replyRequest;
  await button('Back to the inbox').click();
  await open('Visitor B');
  assert.equal(await draft.inputValue(), '');
  await draft.fill('New draft for B');
  assert.ok(await button('Send reply').isDisabled());
  pending.resolve();
  await page.waitForFunction(() => document.querySelector('form button[type=submit]')?.disabled === false);
  assert.equal(await draft.inputValue(), 'New draft for B');
  assert.equal(await page.getByRole('status').count(), 0);
  assert.deepEqual(replies, [{ id: 'a', body: 'A pending reply' }]);

  await button('Back to the inbox').click();
  await open('Visitor A');
  assert.match(await page.getByRole('status').textContent(), /was sent.*do not send it again/i);
  await tab('Sent').click();
  await button('sent-b@example.test').click();
  await page.getByRole('heading', { name: 'Sent message B' }).waitFor();
  await page.locator('article').getByRole('button', { name: 'Trash', exact: true }).click();
  await button('Trash this message?').click();
  await button('Back to sent').waitFor({ state: 'hidden' });
  assert.deepEqual(trashRequests, ['?id=out-b&source=sent']);
  assert.deepEqual(writes, [sentKey]);
  assert.equal((await (await bucket.get(inboxKey('a'))).json()).trashedAt, undefined);
  assert.equal((await (await bucket.get(inboxKey('b'))).json()).trashedAt, undefined);
  assert.ok((await (await bucket.get(sentKey)).json()).trashedAt);
  await tab('Trash').click();
  await button('Restore').waitFor();
  assert.ok(await button('Delete permanently').isVisible());
  await button('Restore').click();
  await button('Restore').waitFor({ state: 'hidden' });
  assert.deepEqual(trashRequests, ['?id=out-b&source=sent', '?id=out-b&source=sent&restore=1']);
  assert.deepEqual(writes, [sentKey, sentKey]);
  assert.equal((await (await bucket.get(sentKey)).json()).trashedAt, undefined);
  // Restore worked; trash again, cancel the permanent delete, then confirm it.
  await tab('Sent').click();
  await button('sent-b@example.test').click();
  await page.locator('article').getByRole('button', { name: 'Trash', exact: true }).click();
  await button('Trash this message?').click();
  await tab('Trash').click();
  await button('Delete permanently').waitFor();
  page.once('dialog', (dialog) => dialog.dismiss());
  await button('Delete permanently').click();
  assert.ok(await bucket.get(sentKey));
  page.once('dialog', (dialog) => dialog.accept());
  await button('Delete permanently').click();
  await button('Delete permanently').waitFor({ state: 'hidden' });
  assert.equal(await bucket.get(sentKey), null);
  assert.ok(await bucket.get(inboxKey('a')));
  assert.ok(await bucket.get(inboxKey('b')));
  assert.deepEqual(unexpected, []);
  console.log('Board Mail browser checks passed: draft isolation, pending reply, Sent trash/restore, scoped permanent delete and immediate Trash refresh.');
} finally {
  pending.resolve();
  await browser.close();
}
