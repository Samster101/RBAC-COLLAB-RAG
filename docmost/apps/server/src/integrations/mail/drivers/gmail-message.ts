import type { MailMessage } from '../interfaces/mail.message';

export function buildRawMessage(message: MailMessage): string {
  const boundary = `docmost_${Date.now()}`;
  const from = message.from ?? '';

  const headers = [
    `From: ${from}`,
    `To: ${message.to}`,
    `Subject: ${encodeSubject(message.subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ].join('\r\n');

  const parts: string[] = [];

  if (message.text) {
    parts.push(
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(message.text, 'utf-8').toString('base64'),
    );
  }

  if (message.html) {
    parts.push(
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(message.html, 'utf-8').toString('base64'),
    );
  }

  parts.push(`--${boundary}--`);

  const raw = `${headers}\r\n\r\n${parts.join('\r\n')}`;
  return Buffer.from(raw)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function buildFromHeader(
  requestedFrom: string | undefined,
  senderEmail: string,
): string {
  const safeSenderEmail = sanitizeHeader(senderEmail).trim();
  const displayName = requestedFrom?.match(/^\s*(.*?)\s*<[^>]+>\s*$/)?.[1];

  if (!displayName) {
    return safeSenderEmail;
  }

  const safeDisplayName = sanitizeHeader(displayName).trim();
  return safeDisplayName
    ? `${encodeHeader(safeDisplayName)} <${safeSenderEmail}>`
    : safeSenderEmail;
}

function sanitizeHeader(value: string): string {
  return value.replace(/[\r\n]+/g, ' ');
}

// RFC 2047 encoded-word encoding for non-ASCII subjects.
function encodeSubject(subject: string): string {
  return encodeHeader(sanitizeHeader(subject));
}

function encodeHeader(value: string): string {
  if (/^[\x20-\x7E]*$/.test(value)) {
    return value;
  }
  return `=?UTF-8?B?${Buffer.from(value, 'utf-8').toString('base64')}?=`;
}
