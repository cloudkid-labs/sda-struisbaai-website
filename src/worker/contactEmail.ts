/// <reference types="@cloudflare/workers-types" />

import type { ContactTopic } from './contact';
import { renderBoardNotification } from '@cloudkid-labs/sda-church-site-core/board-notification';

export type ContactEmailEnv = {
  BREVO_API_KEY?: string;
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
    { label: 'Step 1: Open the menu on mobile', path: '/images/login/board-mail-sign-in-1-open-menu.png' },
    { label: 'Step 2: Select Sign in (Teken in)', path: '/images/login/board-mail-sign-in-2-select-sign-in.png' },
    { label: 'Step 3: Select Continue with Google', path: '/images/login/board-mail-sign-in-3-continue-with-google.png' },
  ],
};

async function sendToBrevo(
  apiKey: string,
  from: string,
  to: string,
  message: ReturnType<typeof renderBoardNotification>,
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
        // Hosted images already appear in the HTML. Do not add duplicate
        // downloadable copies; both formats retain direct image links.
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
  const replyTo = fields.email ? { email: fields.email, name: headerSafe(fields.name, 80) } : undefined;

  console.log(`contact send: start recipients=${recipients.length} topic=${fields.topic}`);
  let notified = 0;
  for (const recipient of recipients) {
    if (await sendToBrevo(BREVO_API_KEY, CONTACT_EMAIL_FROM, recipient, message, replyTo)) notified++;
  }
  console.log(`contact send: notified=${notified} recipients=${recipients.length}`);
  return notified > 0;
}
