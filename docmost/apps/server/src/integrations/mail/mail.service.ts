import { Inject, Injectable } from '@nestjs/common';
import { MAIL_DRIVER_TOKEN } from './mail.constants';
import { MailDriver } from './drivers/interfaces/mail-driver.interface';
import { MailMessage } from './interfaces/mail.message';
import { EnvironmentService } from '../environment/environment.service';
import { InjectQueue } from '@nestjs/bullmq';
import { QueueName, QueueJob } from '../queue/constants';
import { Queue } from 'bullmq';
import { render } from '@react-email/render';
import { WorkspaceConfigService } from '../../core/workspace/services/workspace-config.service';
import { createMailDriver } from './providers/mail.provider';
import { MailConfig, MailOption } from './interfaces';
import SMTPTransport from 'nodemailer/lib/smtp-transport';

@Injectable()
export class MailService {
  constructor(
    @Inject(MAIL_DRIVER_TOKEN) private mailDriver: MailDriver,
    private readonly environmentService: EnvironmentService,
    @InjectQueue(QueueName.EMAIL_QUEUE) private emailQueue: Queue,
    private readonly workspaceConfigService: WorkspaceConfigService,
  ) {}

  async sendEmail(message: MailMessage): Promise<void> {
    if (message.template) {
      // in case this method is used directly. we do not send the tsx template from queue
      message.html = await render(message.template, {
        pretty: true,
      });
      message.text = await render(message.template, { plainText: true });
    }

    const workspaceConfig = message.workspaceId
      ? await this.workspaceConfigService.resolveValues(message.workspaceId, [
          'MAIL_DRIVER',
          'MAIL_FROM_ADDRESS',
          'MAIL_FROM_NAME',
          'SMTP_HOST',
          'SMTP_PORT',
          'SMTP_SECURE',
          'SMTP_IGNORETLS',
          'SMTP_USERNAME',
          'SMTP_PASSWORD',
        ])
      : undefined;
    let from =
      workspaceConfig?.MAIL_FROM_ADDRESS ??
      this.environmentService.getMailFromAddress();
    if (message.from) {
      from = message.from;
    }

    const fromName =
      workspaceConfig?.MAIL_FROM_NAME ??
      this.environmentService.getMailFromName();
    const sender = `${fromName} <${from}>`;
    const {
      workspaceId: _workspaceId,
      from: _from,
      ...deliveryMessage
    } = message;
    const driver = workspaceConfig
      ? this.createWorkspaceMailDriver(workspaceConfig)
      : this.mailDriver;
    await driver.sendMail({ ...deliveryMessage, from: sender });
  }

  async sendToQueue(message: MailMessage): Promise<void> {
    if (message.template) {
      // transform the React object because it gets lost when sent via the queue
      message.html = await render(message.template, {
        pretty: true,
      });
      message.text = await render(message.template, {
        plainText: true,
      });
      delete message.template;
    }
    await this.emailQueue.add(QueueJob.SEND_EMAIL, message);
  }

  private createWorkspaceMailDriver(
    values: Record<string, string | undefined>,
  ) {
    const driver = (values.MAIL_DRIVER ?? 'log').toLowerCase() as MailOption;
    let mail: MailConfig;
    if (driver === MailOption.SMTP) {
      if (!values.SMTP_HOST || !values.SMTP_PORT) {
        throw new Error('SMTP workspace configuration is incomplete');
      }
      const auth =
        values.SMTP_USERNAME && values.SMTP_PASSWORD
          ? { user: values.SMTP_USERNAME, pass: values.SMTP_PASSWORD }
          : undefined;
      mail = {
        driver,
        config: {
          host: values.SMTP_HOST,
          port: Number(values.SMTP_PORT),
          secure: values.SMTP_SECURE === 'true',
          ignoreTLS: values.SMTP_IGNORETLS === 'true',
          auth,
          connectionTimeout: 30_000,
        } as SMTPTransport.Options,
      };
    } else {
      mail = { driver: MailOption.Log, config: {} };
    }
    return createMailDriver(mail);
  }
}
