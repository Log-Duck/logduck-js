/** An event to send to LogDuck. */
export interface LogDuckEvent {
  /**
   * What happened, e.g. `user.signup` (required, max 100 characters).
   *
   * Letters, digits, underscores and dots, starting with a letter. Anything
   * else, such as a hyphen, is refused before it is sent. The server
   * lowercases it.
   */
  type: string;
  /**
   * What the event happened to, e.g. an order id (max 500). The person who
   * acted goes in `userId`.
   */
  subject?: string;
  /**
   * Groups related events within a session (max 256).
   *
   * Sent as `sessionid`. A CloudEvents extension attribute name must be
   * lowercase alphanumeric, so the wire name differs from this one.
   */
  sessionId?: string;
  /**
   * Human-readable summary of the event (max 500 characters).
   *
   * This is what a push notification shows. Without it the notification body
   * falls back to listing the first few `data` keys, which reads like
   * `total: 4999, currency: NOK` rather than "Order placed on the Pro plan".
   */
  message?: string;
  /** When it happened. Defaults to server time if unset. */
  time?: Date | string;
  /** Arbitrary JSON payload, at most 57,344 bytes (56 KiB) as compact UTF-8 JSON. */
  data?: Record<string, unknown>;
  /** Shown alongside the event in the dashboard (max 10 characters). */
  emoji?: string;
  /**
   * The end user who acted, as your own id for them (max 128). Use an opaque
   * id rather than an email address. Overrides {@link LogDuckOptions.userId};
   * an empty string sends no user id at all.
   */
  userId?: string;
  /**
   * The end user's IPv4 or IPv6 address, for a server that sends events on
   * their behalf: without it, or one of the fields below, the event is placed
   * where the server is. LogDuck looks the location up and does not store the
   * address. Leave it out in a browser or an app, where LogDuck already sees
   * it. Ignored when a field below is set.
   */
  userIp?: string;
  /** ISO 3166-1 alpha-2 code, e.g. `NO`. Required with `userRegion` or `userCity`. */
  userCountry?: string;
  /** State, province or region, by name (max 100). */
  userRegion?: string;
  /** City, by name (max 100). */
  userCity?: string;
  /**
   * Decimal degrees, -90 to 90, together with `userLongitude`. Sent rounded to
   * 2 decimals, about 1 km.
   */
  userLatitude?: number;
  /** Decimal degrees, -180 to 180, together with `userLatitude`. Sent rounded to 2 decimals. */
  userLongitude?: number;
}

/** Per-call options for {@link LogDuckClient.send}. */
export interface SendOptions {
  /**
   * Cancels the send, including a retry's wait. The call then rejects with
   * the signal's reason (an `AbortError` by default) even when `throwOnError`
   * is off. A send already received by the server may still be recorded.
   */
  signal?: AbortSignal;
}

/** What the API returns for an accepted event. */
export interface LogDuckResponse {
  success: boolean;
  eventId: string;
  time: string;
}

/**
 * Anything with a `warn` method — `console` satisfies it, as does winston. A
 * failed send passes the {@link LogDuckError} as the second argument; pino and
 * bunyan expect the error first, so wrap them: `{ warn: (m, err) => log.warn({ err }, m) }`.
 */
export interface LogDuckLogger {
  warn(message: string, ...args: unknown[]): void;
}

/** Configuration for {@link LogDuckClient}. */
export interface LogDuckOptions {
  /**
   * Your LogDuck API key (required). Must start with `ld_`. Surrounding
   * whitespace is trimmed; a key that is then empty or holds anything but
   * printable ASCII is a configuration error, and every send fails locally.
   */
  apiKey: string;
  /**
   * Identifies the app or service sending events (required, max 200).
   * Set once at construction; it is attached to every event.
   */
  source: string;
  /**
   * The user id for events that set none of their own (max 128), for a page or
   * app with one signed-in user. Change it with {@link LogDuckClient.setUserId}.
   * Leave it unset on a server that handles several users, and set `userId` on
   * each event instead.
   */
  userId?: string;
  /**
   * When false (the default) errors are logged and `send` resolves to `null`.
   * When true they reject with a {@link LogDuckError}.
   *
   * The default is deliberate: a logging SDK that throws can take down the
   * code it was only meant to observe.
   */
  throwOnError?: boolean;
  /**
   * Retry once on transient failures — 5xx, network errors and rate limits.
   * Default true.
   */
  retryEnabled?: boolean;
  /**
   * Longest the client will wait before retrying a rate-limited (429)
   * request. Default 10 seconds.
   *
   * The server rate-limits per API key in fixed one-minute windows, so its
   * `Retry-After` can be as much as 60 seconds. The monthly event cap
   * (`EVENT_CAP_EXCEEDED`) is never retried, whatever this says. Blocking a caller that long
   * is rarely acceptable, so when `Retry-After` exceeds this cap the client
   * gives up immediately. The failure carries {@link LogDuckError.retryAfterMs}
   * so the application can queue the event instead of losing it.
   *
   * It also bounds the whole send: a send never blocks longer than
   * `timeoutMs + maxRetryDelayMs` (40 s by default), retries and their waits
   * included. A retry whose wait would not end inside that budget is not made.
   */
  maxRetryDelayMs?: number;
  /**
   * Timeout per attempt in milliseconds, covering connecting, the headers and
   * the response body. Default 30 seconds. A second attempt gets only what is
   * left of the `timeoutMs + maxRetryDelayMs` budget. `Infinity` (or any value
   * that is not a positive number a timer can hold) means no timeout, and then
   * no total budget either.
   */
  timeoutMs?: number;
  /**
   * API base URL. Override only for a self-hosted deployment or in tests.
   * Must be an absolute `https` URL; plain `http` is accepted only for
   * `localhost`, `127.0.0.1` and `[::1]`. Anything else is a configuration
   * error: every send fails locally, without a request.
   */
  baseUrl?: string;
  /** Where warnings go. Defaults to `console`. */
  logger?: LogDuckLogger;
  /** Injected for tests. Defaults to the global `fetch`. */
  fetch?: typeof globalThis.fetch;
}
