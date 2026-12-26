import { LogDuckError } from './errors.js';
import { parseRetryAfter, utf8Length } from './http.js';
import type {
  LogDuckEvent,
  LogDuckLogger,
  LogDuckOptions,
  LogDuckResponse,
  SendOptions,
} from './types.js';

const DEFAULT_BASE_URL = 'https://api.logduck.com';

/**
 * Replaced with the package version at build time (see tsup.config.ts).
 * `typeof` rather than a bare reference so running straight from source — in
 * the test suite, say — does not throw a ReferenceError.
 */
declare const __VERSION__: string;
const VERSION = typeof __VERSION__ === 'string' ? __VERSION__ : '0.0.0-dev';

/** Delay before retrying a 5xx or a network failure. */
const TRANSIENT_RETRY_MS = 1000;

/**
 * The server rate-limits in fixed one-minute windows, so a missing or
 * unparseable `Retry-After` cannot mean less than a full window. Assume the
 * maximum rather than retrying immediately and adding load to a server that
 * just asked us to back off.
 */
const RETRY_AFTER_FALLBACK_MS = 60_000;

/**
 * The most `data` may weigh, as compact JSON in UTF-8 bytes. The server's rule
 * (`MAX_EVENT_DATA_BYTES`); the whole request body is capped at 64 KiB.
 */
const DATA_BYTES_MAX = 56 * 1024;

/** The most the whole request body may weigh, in UTF-8 bytes: the server answers 413 above it. */
const BODY_BYTES_MAX = 64 * 1024;

/** Longest delay a timer can hold; anything longer fires at once (and Infinity is clamped to 1 ms). */
const TIMER_MAX_MS = 2 ** 31 - 1;

/** The server's code for the monthly event cap: a 429 that no retry clears before the cycle resets. */
const EVENT_CAP_EXCEEDED = 'EVENT_CAP_EXCEEDED';

const LIMITS = {
  type: 100,
  source: 200,
  subject: 500,
  sessionId: 256,
  message: 500,
  emoji: 10,
  userId: 128,
} as const;

/** The server's rule for a type, which it lowercases first. */
const TYPE_PATTERN = /^[A-Za-z][A-Za-z0-9_.]*$/;

const COUNTRY_PATTERN = /^[A-Za-z]{2}$/;

/** A name with none of these looks empty, so the server refuses it. */
const VISIBLE_CHARACTER = /[^\s\u200B-\u200D\u2060\uFEFF]/u;

const PLACE_NAME_MAX = 100;

/**
 * Sends events to LogDuck.
 *
 * ```ts
 * const logduck = new LogDuckClient({ apiKey: 'ld_...', source: 'checkout-api' });
 * await logduck.send({ type: 'order.placed', subject: 'order_9127' });
 * ```
 *
 * One instance per process is enough — it holds no connection state.
 */
export class LogDuckClient {
  private readonly apiKey: string;
  private readonly source: string;
  private userId: unknown;
  private readonly throwOnError: boolean;
  private readonly retryEnabled: boolean;
  private readonly maxRetryDelayMs: number;
  private readonly timeoutMs: number;
  private readonly baseUrl: string;
  private readonly baseUrlValid: boolean;
  private readonly apiKeyValid: boolean;
  private readonly logger: LogDuckLogger;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly userAgent: string;

  constructor(options: LogDuckOptions) {
    this.apiKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : '';
    // A control character (a pasted newline, a tab) cannot go in a header: fetch would throw
    // it as a network failure and retry it. It is a configuration error instead.
    this.apiKeyValid = this.apiKey !== '' && !/[\u0000-\u001f\u007f]/.test(this.apiKey);
    this.source = options.source ?? '';
    this.userId = options.userId;
    this.throwOnError = options.throwOnError ?? false;
    this.retryEnabled = options.retryEnabled ?? true;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? 10_000;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.baseUrlValid = isUsableBaseUrl(this.baseUrl);
    this.logger = options.logger ?? console;
    this.userAgent = `LogDuck-JS/${VERSION}`;

    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new LogDuckError(
        'No fetch implementation available. LogDuck needs Node 22+ or an explicit `fetch` option.'
      );
    }
    // Unbound `globalThis.fetch` throws "Illegal invocation" in browsers.
    this.fetchImpl = fetchImpl.bind(globalThis);

    if (!this.apiKey) this.warn('LogDuck API key is not configured - all requests will fail');
    else if (!this.apiKeyValid) this.warn('LogDuck API key is invalid - all requests will fail');
    if (!this.source) this.warn('LogDuck source is not configured - all requests will fail');
    if (!this.baseUrlValid) {
      this.warn('LogDuck baseUrl is not an absolute https URL (http only for localhost) - all requests will fail');
    }
  }

  /**
   * Sets the user id for later events that set none of their own: call it at
   * sign-in, and {@link clearUserId} at sign-out. Not for a server that handles
   * several users, where it would put one person's id on another's events.
   */
  setUserId(userId: string): void {
    this.userId = userId;
  }

  /** Forgets the default user id, at sign-out. */
  clearUserId(): void {
    this.userId = undefined;
  }

  /**
   * Checks the configuration without sending anything. Returns false and logs
   * a warning for each problem, so it is useful as a startup assertion.
   */
  validateConfiguration(): boolean {
    let valid = true;

    if (!this.apiKey) {
      this.warn('LogDuck validation failed: API key is not configured');
      valid = false;
    } else if (!this.apiKeyValid) {
      this.warn('LogDuck validation failed: API key is invalid');
      valid = false;
    } else if (!this.apiKey.startsWith('ld_')) {
      this.warn("LogDuck validation failed: API key must start with 'ld_'");
      valid = false;
    }

    if (!this.source) {
      this.warn('LogDuck validation failed: source is not configured');
      valid = false;
    } else if (this.source.length > LIMITS.source) {
      this.warn(`LogDuck validation failed: source exceeds ${LIMITS.source} characters`);
      valid = false;
    }

    const userIdProblem = textProblem('userId', this.userId, LIMITS.userId);
    if (userIdProblem) {
      this.warn(`LogDuck validation failed: default ${userIdProblem}`);
      valid = false;
    }

    if (!this.baseUrlValid) {
      this.warn('LogDuck validation failed: baseUrl is not an absolute https URL (http only for localhost)');
      valid = false;
    }

    return valid;
  }

  /**
   * Sends one event.
   *
   * Resolves to the created event, or to `null` when the send failed and
   * `throwOnError` is off (the default). Aborting `options.signal` rejects
   * with the signal's reason whatever `throwOnError` says: a cancellation is
   * the caller's own decision, not a failure to hide from it.
   */
  async send(event: LogDuckEvent, options: SendOptions = {}): Promise<LogDuckResponse | null> {
    const { signal } = options;
    throwIfAborted(signal);

    let body: string;
    try {
      const validationError = this.validateEvent(event);
      if (validationError) {
        return this.fail(new LogDuckError(validationError, { status: 400 }), validationError);
      }
      body = JSON.stringify({
        type: event.type,
        source: this.source,
        subject: event.subject,
        // The wire name is lowercase: a CloudEvents extension attribute name
        // must be lowercase alphanumeric, and the server discards anything it
        // does not recognise rather than erroring.
        sessionid: event.sessionId,
        message: event.message,
        time: event.time instanceof Date ? event.time.toISOString() : event.time,
        data: event.data,
        emoji: event.emoji,
        // Unset falls back to the default; empty is how an event says it has no user.
        userid: (event.userId ?? this.userId) || undefined,
        userip: event.userIp,
        usercountry: event.userCountry,
        userregion: event.userRegion,
        usercity: event.userCity,
        userlat: coordinate(event.userLatitude),
        userlon: coordinate(event.userLongitude),
      });
    } catch (cause) {
      // A circular or BigInt-holding `data`, or an invalid Date. With
      // throwOnError off nothing may escape as an exception.
      if (cause instanceof LogDuckError) throw cause;
      const message = `could not serialise the event: ${describe(cause)}`;
      return this.fail(new LogDuckError(message, { cause }), `LogDuck event failed: ${message}`);
    }

    const bodyBytes = utf8Length(body);
    if (bodyBytes > BODY_BYTES_MAX) {
      const message = `event is ${bodyBytes} bytes as JSON; the limit is ${BODY_BYTES_MAX}`;
      return this.fail(
        new LogDuckError(message, { status: 413, code: 'PAYLOAD_TOO_LARGE' }),
        `LogDuck event failed: ${message}`
      );
    }

    // One key for the whole call, reused across retries: that is what makes a
    // retry safe, since the server deduplicates on it.
    const idempotencyKey = randomKey();
    const maxAttempts = this.retryEnabled ? 2 : 1;

    // The whole send, retries and their waits included, fits in timeout + maxRetryDelay: each
    // attempt gets what is left of that, up to timeoutMs, and a retry is made only when its
    // wait ends before the budget does. No timeout means no budget.
    const attemptLimit = asLimit(this.timeoutMs);
    const budget = attemptLimit === undefined ? undefined : attemptLimit + Math.max(0, this.maxRetryDelayMs);
    const started = Date.now();
    const remaining = (): number | undefined => (budget === undefined ? undefined : budget - (Date.now() - started));
    const fits = (wait: number): boolean => budget === undefined || Date.now() - started + wait < budget;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let response: Response;
      let text: string;
      const canRetry = attempt < maxAttempts;

      try {
        const left = remaining();
        const limit = left === undefined ? attemptLimit : Math.min(attemptLimit!, Math.max(0, left));
        ({ response, text } = await this.post(body, idempotencyKey, signal, limit));
      } catch (cause) {
        throwIfAborted(signal);
        // Network failure or timeout.
        const message = describe(cause);
        if (canRetry && fits(TRANSIENT_RETRY_MS)) {
          this.warn(`LogDuck request failed (${message}), retrying...`);
          await sleep(TRANSIENT_RETRY_MS, signal);
          continue;
        }
        return this.fail(
          new LogDuckError(`${message} (after ${attempts(attempt)})`, { cause }),
          `LogDuck event failed after ${attempts(attempt)}: ${message}`
        );
      }

      if (response.ok) {
        try {
          const parsed: unknown = JSON.parse(text);
          if (typeof parsed !== 'object' || parsed === null) throw new Error('not a JSON object');
          return parsed as LogDuckResponse;
        } catch (cause) {
          return this.fail(
            new LogDuckError('Failed to parse response', {
              status: response.status,
              body: text,
              cause,
            }),
            'LogDuck event failed: could not parse response'
          );
        }
      }

      const serverError = parseErrorBody(text);
      // A browser hides a redirect it was told not to follow behind status 0.
      const redirected = response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400);
      const status = response.status || undefined;
      const code = serverError.code;
      const retryAfterHeader = response.headers.get('retry-after');

      // The monthly cap: nothing clears it before the billing cycle resets, so
      // it is never retried and never waited for. Retry-After, when the server
      // knows the reset, is passed through as a lower bound; there is no
      // fallback, since a guessed minute would only invite a pointless retry.
      if (status === 429 && code === EVENT_CAP_EXCEEDED) {
        const retryAfterMs = retryAfterHeader ? parseRetryAfter(retryAfterHeader) : undefined;
        const resetsAt = serverError.resetsAt;
        const message = `Monthly event cap reached for this project; resets at ${
          resetsAt ?? 'the start of the next billing cycle'
        }`;
        return this.fail(
          new LogDuckError(message, { status, code, body: text, retryAfterMs }),
          `LogDuck event dropped: ${message}`
        );
      }

      // 429 is the one 4xx worth retrying: the server tells us when its window
      // resets, and the unchanged Idempotency-Key makes the retry safe.
      if (status === 429) {
        const retryAfterMs = parseRetryAfter(retryAfterHeader) ?? RETRY_AFTER_FALLBACK_MS;

        if (canRetry && retryAfterMs <= this.maxRetryDelayMs && fits(retryAfterMs)) {
          this.warn(`LogDuck rate limited, retrying in ${Math.round(retryAfterMs / 1000)}s...`);
          await sleep(retryAfterMs, signal);
          continue;
        }

        // Out of attempts, or the wait is longer than a caller should be
        // blocked for. Surface retryAfterMs so the event can be queued.
        const seconds = Math.round(retryAfterMs / 1000);
        const message = `${stripPeriod(serverError.message ?? 'Rate limit exceeded')}. Retry after ${seconds}s.`;
        return this.fail(
          new LogDuckError(message, { status, code, body: text, retryAfterMs }),
          `LogDuck event dropped: rate limit exceeded, retry after ${seconds}s`
        );
      }

      // Any other 4xx is our fault and will fail again identically; a redirect, which is never
      // followed, will not change on a retry either. Only a 5xx is worth another attempt.
      if (status === undefined || status < 500) {
        const message = redirected
          ? 'Request was redirected; check baseUrl'
          : (serverError.message ?? clientErrorMessage(status));
        return this.fail(
          new LogDuckError(message, { status, code, body: text }),
          `LogDuck event failed: ${message}`
        );
      }

      if (canRetry && fits(TRANSIENT_RETRY_MS)) {
        this.warn(`LogDuck request failed with status ${status}, retrying...`);
        await sleep(TRANSIENT_RETRY_MS, signal);
        continue;
      }

      return this.fail(
        new LogDuckError(`Request failed with status ${status} after ${attempts(attempt)}`, {
          status,
          code,
          body: text,
        }),
        `LogDuck event failed after ${attempts(attempt)}`
      );
    }

    /* c8 ignore next -- unreachable: every path above returns or continues */
    return null;
  }

  /**
   * One attempt, limited to `limitMs` (undefined: no limit). The limit covers
   * connecting, the headers and reading the body: a server that sends headers
   * and then stalls must not hang the caller.
   */
  private async post(
    body: string,
    idempotencyKey: string,
    signal: AbortSignal | undefined,
    limitMs: number | undefined
  ): Promise<{ response: Response; text: string }> {
    const controller = new AbortController();
    const timer =
      limitMs === undefined
        ? undefined
        : setTimeout(() => controller.abort(new Error('request timed out')), limitMs);
    const forward = (): void => controller.abort(signal?.reason);
    signal?.addEventListener('abort', forward, { once: true });

    // A fetch that ignores its signal (an injected one, say) must not outlast the limit either.
    const aborted = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });

    const attempt = async (): Promise<{ response: Response; text: string }> => {
      const response = await this.fetchImpl(`${this.baseUrl}/v1/events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': this.apiKey,
          'Idempotency-Key': idempotencyKey,
          'User-Agent': this.userAgent,
        },
        // undefined-valued keys dropped out in JSON.stringify, which is what
        // the API expects for an omitted optional field.
        body,
        signal: controller.signal,
        // The API never redirects, and following one would hand X-API-Key to wherever it points.
        redirect: 'manual',
      });
      const text = await response.text();
      return { response, text };
    };

    try {
      return await Promise.race([attempt(), aborted]);
    } catch (cause) {
      // Report our own timeout as itself rather than as a generic AbortError.
      if (controller.signal.aborted && !signal?.aborted) throw controller.signal.reason;
      throw cause;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', forward);
    }
  }

  private validateEvent(event: LogDuckEvent): string | null {
    if (typeof event?.type !== 'string' || !event.type.trim()) return 'type is required';
    if (event.type.length > LIMITS.type) return `type exceeds ${LIMITS.type} characters`;
    if (!TYPE_PATTERN.test(event.type)) {
      return 'type may contain only letters, digits, underscores and dots, and must start with a letter';
    }
    if (!this.apiKey) return 'API key is not configured';
    if (!this.apiKeyValid) return 'API key is invalid';
    if (!this.source) return 'source is not configured';
    if (this.source.length > LIMITS.source) return `source exceeds ${LIMITS.source} characters`;
    if (!this.baseUrlValid) return 'baseUrl is not an absolute https URL (http only for localhost)';
    // Lengths are UTF-16 code units, as the server's own string length is.
    for (const field of ['subject', 'sessionId', 'message', 'emoji', 'userId'] as const) {
      const value: unknown = event[field];
      if (value === null) return `${field} must be a string`;
      const problem = textProblem(field, value, LIMITS[field]);
      if (problem) return problem;
    }
    if (event.userId === undefined) {
      const problem = textProblem('userId', this.userId, LIMITS.userId);
      if (problem) return `default ${problem}`;
    }
    const location = locationProblem(event);
    if (location) return location;
    if (event.data !== undefined) {
      const bytes = utf8Length(JSON.stringify(event.data) ?? '');
      if (bytes > DATA_BYTES_MAX) return `data exceeds ${DATA_BYTES_MAX} bytes as JSON (${bytes})`;
    }
    return null;
  }

  /** Throw or warn-and-return-null, depending on `throwOnError`. */
  private fail(error: LogDuckError, warning: string): null {
    if (this.throwOnError) throw error;
    this.warn(warning, error);
    return null;
  }

  private warn(message: string, error?: unknown): void {
    if (error) this.logger.warn(`[LogDuck] ${message}`, error);
    else this.logger.warn(`[LogDuck] ${message}`);
  }
}

/** Why an optional text field cannot be sent, or null. */
function textProblem(field: string, value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return `${field} must be a string`;
  return value.length > max ? `${field} exceeds ${max} characters` : null;
}

/** What is wrong with where the event says its user is, or null. The server's rules. */
function locationProblem(event: LogDuckEvent): string | null {
  // Typed as unknown: a JavaScript caller can pass anything.
  const { userIp, userCountry, userRegion, userCity, userLatitude, userLongitude }: Record<string, unknown> = { ...event };

  // The format is left to the server, since there is no parser for it here.
  if (userIp !== undefined) {
    if (typeof userIp !== 'string') return 'userIp must be a string';
    if (!userIp.trim()) return 'userIp must not be blank; leave it out instead';
  }
  if (userCountry !== undefined && (typeof userCountry !== 'string' || !COUNTRY_PATTERN.test(userCountry))) {
    return 'userCountry must be a two-letter ISO 3166-1 code, e.g. "NO"';
  }
  for (const [field, name] of [['userRegion', userRegion], ['userCity', userCity]] as const) {
    if (name === undefined) continue;
    if (typeof name !== 'string') return `${field} must be a string`;
    if (!VISIBLE_CHARACTER.test(name)) return `${field} must not be blank; leave it out instead`;
    if (name.trim().length > PLACE_NAME_MAX) return `${field} exceeds ${PLACE_NAME_MAX} characters`;
    if (userCountry === undefined) return `userCountry is required with ${field}`;
  }
  if ((userLatitude === undefined) !== (userLongitude === undefined)) {
    return 'userLatitude and userLongitude must be set together';
  }
  for (const [field, degrees, max] of [['userLatitude', userLatitude, 90], ['userLongitude', userLongitude, 180]] as const) {
    if (degrees === undefined) continue;
    // Written so that NaN fails too.
    if (typeof degrees !== 'number' || !(Math.abs(degrees) <= max)) return `${field} must be a number between -${max} and ${max}`;
  }
  return null;
}

/**
 * Two decimals, about 1 km: what the server keeps. Rounding here means an exact
 * position never leaves the caller. A string because CloudEvents has no decimal type.
 */
function coordinate(degrees: number | undefined): string | undefined {
  return degrees?.toFixed(2);
}

/**
 * The server requires 16-36 characters of `[A-Za-z0-9_-]`. A UUID is 36 with
 * hyphens, so it fits exactly.
 */
function randomKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  // Older browsers over plain HTTP, where crypto.randomUUID is not exposed.
  let key = '';
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) {
    key += alphabet.charAt(Math.floor(Math.random() * alphabet.length));
  }
  return key;
}

/**
 * The server's error body is `{ error: { code, message, details? } }`. Anything
 * else — an HTML page from a proxy, an empty body — yields nothing.
 */
function parseErrorBody(text: string): { code?: string; message?: string; resetsAt?: string } {
  try {
    const parsed: unknown = JSON.parse(text);
    const error = (parsed as { error?: unknown } | null)?.error;
    if (typeof error === 'string') return { message: error || undefined };
    if (!error || typeof error !== 'object') return {};
    const { code, message, details } = error as { code?: unknown; message?: unknown; details?: unknown };
    const resetsAt = (details as { resetsAt?: unknown } | null | undefined)?.resetsAt;
    return {
      code: typeof code === 'string' ? code : undefined,
      message: typeof message === 'string' && message ? message : undefined,
      resetsAt: typeof resetsAt === 'string' ? resetsAt : undefined,
    };
  } catch {
    return {};
  }
}

function clientErrorMessage(status: number | undefined): string {
  switch (status) {
    case 400:
      return 'Validation error';
    case 401:
      return 'API key missing, invalid, expired or revoked';
    case 403:
      return 'Refused: the project or environment is archived, or this key does not allow this origin';
    case 413:
      return 'Payload too large';
    default:
      return `Request failed with status ${status}`;
  }
}

function attempts(count: number): string {
  return count === 1 ? '1 attempt' : `${count} attempts`;
}

/** A usable timer length, or undefined for none: infinite, non-positive, or too long for a timer. */
function asLimit(ms: number): number | undefined {
  return Number.isFinite(ms) && ms > 0 && ms <= TIMER_MAX_MS ? ms : undefined;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** An absolute https URL with a host; plain http only for a loopback host. */
function isUsableBaseUrl(baseUrl: string): boolean {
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

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function stripPeriod(text: string): string {
  return text.replace(/\.+$/, '');
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal);
}

/** Resolves after `ms`, or rejects with the abort reason as soon as `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
