import { createHash, timingSafeEqual } from 'node:crypto';
import { REQUEST_ID_PATTERN } from './constants.js';

export type Fetch = typeof globalThis.fetch;

export function retryAfter(value: string | null, now = Date.now()): number {
  if (!value) return 0;
  if (/^\d+(?:\.\d+)?$/.test(value))
    return Math.min(Number(value) * 1000, Number.MAX_SAFE_INTEGER - now);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

export function upstreamRequestId(headers: Headers): string | null {
  const value = headers.get('x-request-id') ?? headers.get('request-id');
  return value && REQUEST_ID_PATTERN.test(value) ? value : null;
}

export function equalSecret(a: string, b: string): boolean {
  return timingSafeEqual(
    createHash('sha256').update(a).digest(),
    createHash('sha256').update(b).digest(),
  );
}
