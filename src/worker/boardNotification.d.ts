import type {
  BoardNotificationEnquiry,
  BoardNotificationScreenshot,
  BoardNotificationSite,
} from '@cloudkid-labs/sda-church-site-core/board-notification';

export const BOARD_MAIL_LOGIN_GUIDE: readonly BoardNotificationScreenshot[];
export function buildBoardNotification(
  site: BoardNotificationSite,
  enquiry: BoardNotificationEnquiry,
): Promise<{ subject: string; text: string; html: string }>;
