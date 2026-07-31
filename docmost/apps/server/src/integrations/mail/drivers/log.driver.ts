import { MailDriver } from './interfaces/mail-driver.interface';
import { Logger } from '@nestjs/common';
import { MailMessage } from '../interfaces/mail.message';
import { mailLogName } from '../mail.utils';

export class LogDriver implements MailDriver {
  private readonly logger = new Logger(mailLogName(LogDriver.name));

  async sendMail(message: MailMessage): Promise<void> {
    const error = new Error(
      `Email not sent to ${message.to}: mail delivery is not configured (MAIL_DRIVER=log)`,
    );
    this.logger.error(error.message);
    throw error;
  }
}
