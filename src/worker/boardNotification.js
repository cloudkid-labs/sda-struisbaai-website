import { renderBeigeBoardNotification } from '@cloudkid-labs/sda-church-site-core/board-notification';

export const BOARD_MAIL_LOGIN_GUIDE = [
  { label: 'Step 1: Open the menu on mobile', path: '/images/login/board-mail-sign-in-1-open-menu.png' },
  { label: 'Step 2: Select Sign in (Teken in)', path: '/images/login/board-mail-sign-in-2-select-sign-in.png' },
  { label: 'Step 3: Select Continue with Google', path: '/images/login/board-mail-sign-in-3-continue-with-google.png' },
];

/** Build a hosted-image notification without changing delivery or consent handling. */
export async function buildBoardNotification(site, enquiry) {
  const boardSite = { ...site, screenshots: site.screenshots ?? BOARD_MAIL_LOGIN_GUIDE };
  return renderBeigeBoardNotification(boardSite, enquiry);
}
