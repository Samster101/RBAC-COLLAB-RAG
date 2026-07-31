import { buildFromHeader, buildRawMessage } from './gmail-message';

function decodeRawMessage(raw: string): string {
  const base64 = raw.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(base64, 'base64').toString('utf8');
}

describe('GmailDriver message building', () => {
  it('uses the authenticated Gmail sender while preserving the display name', () => {
    expect(
      buildFromHeader('Docmost <configured@example.com>', 'auth@gmail.com'),
    ).toBe('Docmost <auth@gmail.com>');
  });

  it('removes newlines from sender headers', () => {
    expect(
      buildFromHeader('Docmost\r\nBcc: attacker@example.com', 'auth@gmail.com'),
    ).toBe('auth@gmail.com');
  });

  it('builds a Gmail-compatible reset email with text and HTML bodies', () => {
    const raw = buildRawMessage({
      from: 'Docmost <auth@gmail.com>',
      to: 'user@example.com',
      subject: 'Reset your password',
      text: 'Open the reset link',
      html: '<a href="https://example.com/password-reset?token=test">Reset</a>',
    });
    const message = decodeRawMessage(raw);

    expect(message).toContain('From: Docmost <auth@gmail.com>');
    expect(message).toContain('To: user@example.com');
    expect(message).toContain('Subject: Reset your password');
    expect(message).toContain(
      Buffer.from('Open the reset link').toString('base64'),
    );
    expect(message).toContain(
      Buffer.from(
        '<a href="https://example.com/password-reset?token=test">Reset</a>',
      ).toString('base64'),
    );
  });
});
