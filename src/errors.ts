/**
 * Raised when a request fails and `throwOnError` is enabled, and attached to
 * the warning logged when it is not.
 */
export class LogDuckError extends Error {
  /** HTTP status, or undefined when the request never got a response. */
  readonly status?: number;
  /**
   * The server's error code from the response body, e.g. `VALIDATION_ERROR`,
   * `RATE_LIMIT_ERROR` or `EVENT_CAP_EXCEEDED`. Undefined when the body had
   * none, or there was no response.
   */
  readonly code?: string;
  /** Raw response body, when there was one. */
  readonly body?: string;
  /**
   * Set on a 429: how long the server asked us to wait, in milliseconds.
   *
   * On a rate limit it is always set (a missing header counts as a full
   * one-minute window), so the application can queue the event rather than
   * drop it — the client itself refuses to block for a full window. On
   * `EVENT_CAP_EXCEEDED` it is the time to the billing cycle's reset, a lower
   * bound, and undefined when the server did not say.
   */
  readonly retryAfterMs?: number;
  /** The underlying network or parse failure, when there was one. */
  readonly cause?: unknown;

  constructor(
    message: string,
    options: {
      status?: number;
      code?: string;
      body?: string;
      retryAfterMs?: number;
      cause?: unknown;
    } = {}
  ) {
    super(message);
    this.name = 'LogDuckError';
    this.status = options.status;
    this.code = options.code;
    this.body = options.body;
    this.retryAfterMs = options.retryAfterMs;
    this.cause = options.cause;

    // Without this, `instanceof LogDuckError` is false when the package is
    // consumed as CommonJS compiled down to ES5.
    Object.setPrototypeOf(this, LogDuckError.prototype);
  }
}
