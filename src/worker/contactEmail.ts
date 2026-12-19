/// <reference types="@cloudflare/workers-types" />

import type { ContactTopic } from './contact';
import { boardNotificationUrl, renderBoardNotification } from '@cloudkid-labs/sda-church-site-core/board-notification';

export type ContactEmailEnv = {
  BREVO_API_KEY?: string;
  ASSETS?: Fetcher;
  CONTACT_EMAIL_TO?: string;
  CONTACT_EMAIL_FROM?: string;
};

const TOPIC_LABELS: Record<ContactTopic, string> = {
  connect: 'Prayer request',
  'bible-study': 'Bible study',
};
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BREVO_TIMEOUT_MS = 10_000;

function headerSafe(value: string, max: number): string {
  const flattened = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flattened.length > max ? `${flattened.slice(0, max - 1)}…` : flattened;
}

const SITE = {
  name: 'Struisbaai SDA Church',
  origin: 'https://sdastruisbaai.co.za',
  address: 'Struisbaai Library Hall, Struisbaai',
  screenshots: [
    { label: 'Desktop: select Sign in', path: '/images/login/board-mail-login-desktop.png' },
    { label: 'Mobile, step 1: open the menu', path: '/images/login/board-mail-login-mobile-menu.png' },
    { label: 'Mobile, step 2: select Sign in', path: '/images/login/board-mail-login-mobile-sign-in.png' },
  ],
};

type GuideAttachment = { name: string; content: string };

async function loadGuides(assets: Fetcher | undefined): Promise<GuideAttachment[]> {
  if (!assets) return [];
  const results = await Promise.all(SITE.screenshots.map(async ({ path }) => {
    try {
      const response = await assets.fetch(new Request(boardNotificationUrl(SITE.origin, path)));
      if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'image/png') return null;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length === 0 || bytes.length > 2 * 1024 * 1024) return null;
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      const name = path.split('/').at(-1);
      return name ? { name, content: btoa(binary) } : null;
    } catch {
      return null;
    }
  }));
  return results.filter((file) => file !== null);
}

async function sendToBrevo(
  apiKey: string,
  from: string,
  to: string,
  message: ReturnType<typeof renderBoardNotification>,
  guides: GuideAttachment[],
  replyTo?: { email: string; name: string },
): Promise<boolean> {
  try {
    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sender: { email: from, name: SITE.name },
        to: [{ email: to }],
        ...(replyTo ? { replyTo } : {}),
        subject: message.subject,
        textContent: message.text,
        htmlContent: message.html,
        // Brevo v3 accepts a downloadable file, not a MIME Content-ID. The
        // HTML points to the hosted guide and both versions include a link.
        ...(guides.length ? { attachment: guides } : {}),
      }),
      signal: AbortSignal.timeout(BREVO_TIMEOUT_MS),
    });
    if (response.ok) return true;
    console.error(`contact send: FAILED status=${response.status}`);
  } catch (error) {
    const code = error instanceof Error ? error.name : 'unknown';
    console.error(`contact send: FAILED code=${code}`);
  }
  return false;
}

export async function sendContactEmail(
  env: ContactEmailEnv,
  fields: Record<string, string>,
  submittedAt: string,
  recordId?: string,
): Promise<boolean> {
  const { BREVO_API_KEY, CONTACT_EMAIL_TO, CONTACT_EMAIL_FROM } = env;
  const recipients = [...new Set(
    (CONTACT_EMAIL_TO ?? '').split(',').map((value) => value.trim()).filter((value) => value.length <= 254 && EMAIL_RE.test(value)),
  )];
  if (!BREVO_API_KEY || !CONTACT_EMAIL_FROM || recipients.length === 0) return false;

  const message = renderBoardNotification(
    { ...SITE, email: CONTACT_EMAIL_FROM },
    {
      name: fields.name, email: fields.email, phone: fields.phone, message: fields.message,
      topic: TOPIC_LABELS[fields.topic as ContactTopic] ?? 'Enquiry', submittedAt, recordId,
    },
    { showHostedImages: true },
  );
  const guides = await loadGuides(env.ASSETS);
  const replyTo = fields.email ? { email: fields.email, name: headerSafe(fields.name, 80) } : undefined;

  console.log(`contact send: start recipients=${recipients.length} topic=${fields.topic}`);
  let notified = 0;
  for (const recipient of recipients) {
    if (await sendToBrevo(BREVO_API_KEY, CONTACT_EMAIL_FROM, recipient, message, guides, replyTo)) notified++;
  }
  console.log(`contact send: notified=${notified} recipients=${recipients.length}`);
  return notified > 0;
}
