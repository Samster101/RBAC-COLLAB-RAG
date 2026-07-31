export interface MailMessage {
  from?: string;
  to: string;
  subject: string;
  text?: string;
  html?: string;
  template?: any;
  notificationId?: string;
  /** Internal routing metadata; removed before delivery. */
  workspaceId?: string;
}
