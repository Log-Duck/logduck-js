export const DEFAULT_BASE_URL = 'https://api.logduck.com';

/**
 * Replaced with the package version at build time (see tsup.config.ts).
 * `typeof` rather than a bare reference so running straight from source — in
 * the test suite, say — does not throw a ReferenceError.
 */
declare const __VERSION__: string;
export const VERSION = typeof __VERSION__ === 'string' ? __VERSION__ : '0.0.0-dev';

/**
 * 32 random hex characters: a hit's id, a visitor ID, and an Idempotency-Key, which the server
 * wants as 16-36 characters of `[A-Za-z0-9_-]`. Not `crypto.randomUUID`, which browsers offer on
 * https pages only.
 */
export function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Handles both forms the spec allows for `Retry-After`: delta-seconds and an
 * HTTP-date. Milliseconds, or undefined when the header is missing or
 * unparseable — each caller decides what that means.
 */
export function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;

  const seconds = Number(header);
  if (header.trim() !== '' && Number.isFinite(seconds)) return Math.max(0, seconds * 1000);

  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());

  return undefined;
}

/** Bytes as the server measures a body: UTF-8. */
export function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** An absolute https URL with a host; plain http only for a loopback host. */
export function isUsableBaseUrl(baseUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return false;
  }
  if (!url.hostname) return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
}
