import type { ActiveRateLimitRetry } from './types.js';

type UpstreamError = { message?: unknown; codexErrorInfo?: unknown } | null | undefined;
const upstreamErrors = ['httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected', 'responseTooManyFailedAttempts'];

export function isRetryableUpstreamError(error: UpstreamError) {
  const info = error?.codexErrorInfo;
  const message = typeof error?.message === 'string' ? error.message : '';
  if (/content[_ ]filter/i.test(message)) return false;
  if (typeof info === 'string') {
    if (['rateLimitExceeded', 'serverOverloaded'].includes(info)) return true;
    if (!upstreamErrors.includes(info) && info !== 'other') return false;
  } else if (info && typeof info === 'object') {
    const fields = info as Record<string, { httpStatusCode?: number } | null>;
    const kind = upstreamErrors.find(key => Object.hasOwn(fields, key));
    if (!kind) return false;
    const status = fields[kind]?.httpStatusCode;
    if (status != null) return [408, 429, 500, 502, 503, 504].includes(status);
    return kind !== 'responseTooManyFailedAttempts';
  }
  return /\bstream disconnected before completion:|\bSOCKS5 socket ended before the expected\s+bytes arrived\b|\bHTTP\s+429\b|\b(?:unexpected status|last status:)\s+429\b/i.test(message);
}

export function rateLimitRetry(turnId: string, error: UpstreamError, now = Date.now()): ActiveRateLimitRetry | undefined {
  if (typeof error?.message !== 'string') return;
  const attempt = /^HTTP 429: retrying(?: in (\d+)s)? \(attempt (\d+)\/(\d+)\)$/.exec(error.message);
  const cooldown = /^HTTP 429: (?:cooldown (\d+)s|retrying after cooldown) \(cycle (\d+)\/(\d+)\)$/.exec(error.message);
  const match = attempt ?? cooldown;
  if (!match) return;
  const seconds = Number(match[1] ?? 0), count = Number(match[2]), max = Number(match[3]);
  if (![seconds, count, max].every(Number.isSafeInteger) || seconds > 2_147_483 || count < 1 || max < count) return;
  return { turnId, phase: attempt ? 'attempt' : 'cooldown', attempt: count, maxAttempts: max, ...(seconds && { retryAtMs: now + seconds * 1000 }) };
}
