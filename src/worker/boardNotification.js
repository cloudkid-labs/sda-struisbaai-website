import { boardNotificationUrl, renderBoardNotification } from '@cloudkid-labs/sda-church-site-core/board-notification';

// Matches the SDA sites' Board Mail website tokens. Email clients need literal, inline colors.
const PALETTE = {
  paper: '#f6f2e9',
  surface: '#fffdf8',
  rule: '#e2d5bd',
  ink: '#17252e',
  secondary: '#3f4d55',
  accent: '#0b3d54',
};
const linkStyle = `color:${PALETTE.accent};font-weight:700;text-decoration:underline`;

function esc(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function lines(value) {
  return esc(value).replace(/\r\n?|\n/g, '<br>');
}

function renderBoardHtml(site, enquiry) {
  const login = esc(boardNotificationUrl(site.origin, site.loginPath ?? '/login'));
  const { paper, surface, rule, ink, secondary, accent } = PALETTE;
  const guide = (site.screenshots ?? []).map(({ path, label }) => {
    const url = esc(boardNotificationUrl(site.origin, path));
    const caption = esc(label);
    return `<p style="margin:0 0 8px"><a href="${url}" style="${linkStyle}">${caption}</a></p>
<img src="${url}" alt="${caption}" width="540" style="display:block;width:100%;max-width:540px;height:auto;margin:0 0 24px;border:0">`;
  }).join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>New Board Mail enquiry</title>
</head>
<body style="margin:0;padding:0;background-color:${paper};color:${ink};font:16px/1.55 Arial,sans-serif">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="${paper}" style="background-color:${paper}">
<tr><td align="center" style="padding:20px 12px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="${surface}" style="width:100%;max-width:600px;background-color:${surface};border:1px solid ${rule}">
<tr><td style="padding:24px 20px;font:16px/1.55 Arial,sans-serif;color:${ink}">
<p style="margin:0 0 6px;color:${accent};font-weight:700">${esc(site.name)} · Board Mail</p>
<p style="margin:0 0 14px;color:${secondary}">New website enquiry</p>
<h1 style="margin:0 0 8px;font:normal 31px/1.2 Georgia,serif;color:${ink};overflow-wrap:anywhere">${esc(enquiry.name)}</h1>
<p style="margin:0 0 15px"><strong style="color:${accent}">${esc(enquiry.topic)}</strong><br>
<span style="color:${secondary}">${esc(enquiry.submittedAt)}</span></p>
<p style="margin:0 0 20px;overflow-wrap:anywhere">Email: ${esc(enquiry.email || '(not provided)')}<br>
Phone: ${esc(enquiry.phone || '(not provided)')}</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="${paper}" style="background-color:${paper};border:1px solid ${rule}">
<tr><td bgcolor="${paper}" style="padding:17px 16px;background-color:${paper};color:${ink};font:16px/1.55 Arial,sans-serif">
<h2 style="margin:0 0 8px;color:${accent};font-size:19px;line-height:1.3">Their message</h2>
<p style="margin:0;white-space:pre-wrap;overflow-wrap:anywhere">${lines(enquiry.message || '(no message provided)')}</p>
</td></tr></table>
<p style="margin:20px 0 10px;color:${secondary};font-size:14px;overflow-wrap:anywhere">Consent given: yes${enquiry.recordId ? `<br>Consent record: ${esc(enquiry.recordId)}` : ''}</p>
<p style="margin:22px 0 7px"><a href="${login}" style="display:inline-block;padding:11px 16px;background-color:${accent};color:${paper};font-weight:700;text-decoration:underline">Sign in to Board Mail</a></p>
<p style="margin:0 0 20px;color:${secondary}">Use the Google account approved for Board Mail, then open your inbox.</p>
${guide ? `<h2 style="margin:0 0 12px;color:${accent};font-size:19px">Sign-in guide</h2>\n${guide}` : ''}
<p style="margin:24px 0 0;padding-top:14px;border-top:1px solid ${rule};color:${secondary};font-size:14px">${[
    site.name, site.email, site.address, new URL(site.origin).hostname,
  ].filter(Boolean).map(esc).join('<br>')}</p>
</td></tr></table>
</td></tr></table>
</body>
</html>`;
}

export const BOARD_MAIL_LOGIN_GUIDE = [
  { label: 'Step 1: Open the menu on mobile', path: '/images/login/board-mail-sign-in-1-open-menu.png' },
  { label: 'Step 2: Select Sign in (Teken in)', path: '/images/login/board-mail-sign-in-2-select-sign-in.png' },
  { label: 'Step 3: Select Continue with Google', path: '/images/login/board-mail-sign-in-3-continue-with-google.png' },
];

/** Build a hosted-image notification without changing delivery or consent handling. */
export async function buildBoardNotification(site, enquiry) {
  const boardSite = { ...site, screenshots: site.screenshots ?? BOARD_MAIL_LOGIN_GUIDE };
  const { subject, text } = renderBoardNotification(boardSite, enquiry);
  return { subject, text, html: renderBoardHtml(boardSite, enquiry) };
}
