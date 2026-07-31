import { MailService } from './mail.service';
import { MailOption } from './interfaces';
import * as mailProvider from './providers/mail.provider';

describe('MailService workspace SMTP', () => {
  it('uses workspace SMTP settings and removes workspace routing metadata', async () => {
    const deploymentDriver = { sendMail: jest.fn() };
    const workspaceDriver = {
      sendMail: jest.fn().mockResolvedValue(undefined),
    };
    const environmentService = {
      getMailFromAddress: jest.fn().mockReturnValue('deployment@example.com'),
      getMailFromName: jest.fn().mockReturnValue('Deployment'),
    };
    const emailQueue = { add: jest.fn() };
    const workspaceConfigService = {
      resolveValues: jest.fn().mockResolvedValue({
        MAIL_DRIVER: 'smtp',
        MAIL_FROM_ADDRESS: 'workspace@example.com',
        MAIL_FROM_NAME: 'Workspace Mail',
        SMTP_HOST: 'smtp.gmail.com',
        SMTP_PORT: '465',
        SMTP_SECURE: 'true',
        SMTP_IGNORETLS: 'false',
        SMTP_USERNAME: 'workspace@example.com',
        SMTP_PASSWORD: 'app-password',
      }),
    };
    jest
      .spyOn(mailProvider, 'createMailDriver')
      .mockReturnValue(workspaceDriver);

    const service = new MailService(
      deploymentDriver as any,
      environmentService as any,
      emailQueue as any,
      workspaceConfigService as any,
    );

    await service.sendEmail({
      workspaceId: 'workspace-id',
      to: 'recipient@example.com',
      subject: 'Reset your password',
      text: 'Reset link',
    });

    expect(mailProvider.createMailDriver).toHaveBeenCalledWith({
      driver: MailOption.SMTP,
      config: expect.objectContaining({
        host: 'smtp.gmail.com',
        port: 465,
        secure: true,
        ignoreTLS: false,
        auth: {
          user: 'workspace@example.com',
          pass: 'app-password',
        },
      }),
    });
    expect(workspaceDriver.sendMail).toHaveBeenCalledWith({
      from: 'Workspace Mail <workspace@example.com>',
      to: 'recipient@example.com',
      subject: 'Reset your password',
      text: 'Reset link',
    });
    expect(deploymentDriver.sendMail).not.toHaveBeenCalled();
  });
});
