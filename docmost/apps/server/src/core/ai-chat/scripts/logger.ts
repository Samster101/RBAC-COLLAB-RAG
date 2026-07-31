/**
 * Lightweight logger for RAG scripts.
 *
 * To change logging behavior, edit LOG_LEVEL below or set the LOG_LEVEL env var.
 *   LOG_LEVEL: 'debug' | 'info' | 'warn' | 'error'  (default: 'info')
 *
 * Usage:
 *   import { log } from './logger';
 *   log.info('page synced', { pageId, jobId, elapsed });
 */

// ── Edit here to change log verbosity ──────────────────────────────────────
type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const LOG_LEVEL = (process.env.LOG_LEVEL ?? 'info') as LogLevel;

// Set to false to disable millisecond precision in timestamps
const SHOW_MS = true;
// ───────────────────────────────────────────────────────────────────────────

const LEVELS: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

const LABELS: Record<LogLevel, string> = {
  debug: 'DEBUG',
  info:  'INFO ',
  warn:  'WARN ',
  error: 'ERROR',
};

function timestamp(): string {
  const d = new Date();
  const base = d.toISOString().replace('T', ' ').replace('Z', '');
  return SHOW_MS ? base : base.slice(0, 19);
}

function emit(level: LogLevel, msg: string, meta?: Record<string, unknown>): void {
  if (LEVELS[level] < LEVELS[LOG_LEVEL]) return;
  const line = meta
    ? `${timestamp()} [${LABELS[level]}] ${msg} ${JSON.stringify(meta)}`
    : `${timestamp()} [${LABELS[level]}] ${msg}`;
  level === 'error' ? console.error(line) : console.log(line);
}

export const log = {
  debug: (msg: string, meta?: Record<string, unknown>) => emit('debug', msg, meta),
  info:  (msg: string, meta?: Record<string, unknown>) => emit('info',  msg, meta),
  warn:  (msg: string, meta?: Record<string, unknown>) => emit('warn',  msg, meta),
  error: (msg: string, meta?: Record<string, unknown>) => emit('error', msg, meta),
};
