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
