import { LogDriver } from './log.driver';

describe('LogDriver', () => {
  it('fails instead of reporting an undelivered email as successful', async () => {
    const driver = new LogDriver();

    await expect(
      driver.sendMail({
        to: 'recipient@example.com',
        subject: 'Invitation',
        text: 'Sensitive email contents',
      }),
    ).rejects.toThrow(
      'Email not sent to recipient@example.com: mail delivery is not configured (MAIL_DRIVER=log)',
    );
  });
});
