import { isPowerOfTwo, sampleKeeps } from './sampling.js';
import { DEFAULT_BASE_URL, isUsableBaseUrl, parseRetryAfter, randomId, utf8Length, VERSION } from './shared.js';
import type { LogDuckLogger } from './types.js';

/** The server accepts at most this many hits per request. */
const HITS_PER_REQUEST = 50;
/** Hits waiting in memory before the oldest are dropped. There is no storage in anonymous mode. */
const QUEUE_LIMIT = 200;
/** How long hits wait to be batched. */
const FLUSH_MS = 1000;
/** Largest rate the server accepts, and the largest a page could usefully sample at. */
const SAMPLE_RATE_MAX = 1024;
const DIMENSION_KEYS_MAX = 10;
const DIMENSION_VALUE_MAX = 256;
const DIMENSION_KEY = /^[a-z][a-z0-9_]{0,63}$/;
/** The server refuses a body larger than this with a 413, so batches are cut to fit. */
const BODY_BYTES_MAX = 64 * 1024;
/** The server's field limits (UTF-16 code units). A hit over any of them is discarded whole. */
const PATH_MAX = 2048;
const REFERRER_MAX = 2048;
const TITLE_MAX = 512;
const HOST_MAX = 253;
const DURATION_MAX_MS = 86_400_000;
/** Least wait after a 429, a 5xx or a network failure; doubled on each failure in a row. */
const RETRY_INITIAL_MS = 2_000;
const RETRY_MAX_MS = 5 * 60_000;
/** The wait after the third failure in a row, when the console is told. */
const RETRY_WARN_MS = 4 * RETRY_INITIAL_MS;
/** Longest delay a timer can hold; anything longer fires at once. */
const TIMER_MAX_MS = 2 ** 31 - 1;

/**
 * Copied from RESERVED_DIMENSION_KEYS in the LogDuck server's
 * functions/src/shared/schemas/hit.ts. The server refuses every hit that carries one of these,
 * and dimensions ride on every hit, so one such key would silence the whole site: it is dropped
 * here instead, with a warning.
 */
const RESERVED_DIMENSION_KEYS = new Set([
  'id', 'uid', 'sub', 'ip', 'email', 'mail', 'phone', 'name', 'username', 'address',
  'user', 'userid', 'user_id', 'visitor', 'visitorid', 'visitor_id', 'session', 'sessionid', 'session_id',
  'customer_id', 'customerid', 'member_id', 'memberid', 'account_id', 'accountid',
  'device_id', 'deviceid', 'install_id', 'installid', 'token', 'fingerprint',
]);

/** Configuration for {@link createUsage}. */
export interface UsageOptions {
  /** A **client** key (`ld_...`), created for this site in the dashboard with its origins listed. */
  key: string;
  /**
   * API base URL. Override only for a self-hosted deployment or in tests. Must be an absolute
   * `https` URL; plain `http` is accepted only for `localhost`, `127.0.0.1` and `[::1]`. With
   * anything else nothing is recorded, and a warning says so.
   */
  baseUrl?: string;
  /**
   * Record a `page.view` on creation and on every `history.pushState`, `replaceState` and
   * `popstate`, and a `page.leave` when the page is hidden. Default true. Turn it off for a
   * router the SDK cannot see and call {@link Usage.page} yourself.
   */
  autoTrack?: boolean;
  /**
   * Send one hit in N, N a power of two up to 1,024. Default 1 (everything). The environment
   * must allow it (its *max client sample rate* setting, off by default), or the server refuses
   * the hits: a public key plus a client-chosen rate would otherwise let anyone inflate counts.
   * Hits that are sent carry the rate and the dashboard weights them back up.
   */
  sampleRate?: number;
  /**
   * Attached to every hit: at most ten lowercase keys (`dealer`, `section`, `variant`) with
   * string values of at most 256 characters. Never an identifier — the server refuses keys
   * named like one.
   */
  dimensions?: Record<string, string>;
  /**
   * Your own ID for the signed-in user, when you know it as the tracker is created: every hit is
   * linked to it from the first page view on. For a sign-in that happens later, use
   * {@link Usage.identify}.
   */
  userId?: string;
  /** The hostname to report. Defaults to `location.hostname`. */
  host?: string;
  /**
   * Where the visitor ID lives once {@link Usage.consent} has been granted: a first-party cookie
   * on this domain (`.example.com` makes one visitor across subdomains) instead of local storage,
   * which is per origin. Only used after consent; nothing is written before it.
   */
  cookieDomain?: string;
  /** Where warnings go. Defaults to `console`. */
  logger?: LogDuckLogger;
  /** Injected for tests. Defaults to the global `fetch`. */
  fetch?: typeof globalThis.fetch;
}

export interface PageOptions {
  /** Path with its query string, e.g. `/pricing?utm_source=newsletter`. Defaults to the current location. */
  path?: string;
  /** Defaults to `document.referrer` on the first view, then to the previous page. */
  referrer?: string;
  /** Defaults to `document.title`. */
  title?: string;
}

/** The usage surface: how people move through the site. Hits are never events (no push, no webhooks). */
export interface Usage {
  /** Records a page view. Called for you when `autoTrack` is on. */
  page(options?: PageOptions): void;
  /** Records that the current page was a 404. */
  notFound(options?: PageOptions): void;
  /** Records a site search. Stored only if the environment has search terms switched on. */
  search(term: string, options?: PageOptions): void;
  /** Replaces the dimensions attached to every later hit. */
  setDimensions(dimensions: Record<string, string>): void;
  /**
   * Records that the visitor consented to being recognised across visits. Mints a random
   * visitor ID, stores it in a first-party cookie or local storage, and attaches it to every
   * later hit; `consent(false)` deletes it, takes it off the hits not yet sent, and stops. Ignored, with one warning, when the
   * browser sends the Global Privacy Control signal - that is a binding opt-out. The server
   * stores the ID only when the organization has switched identity collection on in the
   * dashboard and declared its basis; until then every identifier is stripped and counted.
   */
  consent(granted: boolean): void;
  /**
   * Links later hits to your own user ID from an authenticated session (and marks them logged
   * in). Needs no visitor ID: under a contract, legitimate-interest or public-task basis this
   * works without consent, because nothing is stored on the device. When the user is known as
   * the tracker is created, set {@link UsageOptions.userId} instead.
   */
  identify(userId: string): void;
  /**
   * Forgets the user ID, at sign-out: later hits are no longer linked to it. The visitor ID is
   * separate; `consent(false)` deletes that.
   */
  clearIdentity(): void;
  /** Sends whatever is queued now. */
  flush(): void;
  /**
   * Ends the current page (its `page.leave`, with time on page and scroll depth), detaches the
   * listeners and sends what is queued. Nothing is recorded after it; {@link createUsage} may
   * then create a new tracker.
   */
  stop(): void;
}

/** One hit on the wire: flat lowercase CloudEvents attributes, as the server's schema names them. */
interface Hit {
  id: string;
  type: 'page.view' | 'page.leave' | 'page.notfound' | 'site.search';
  time: string;
  path: string;
  host?: string;
  referrer?: string;
  title?: string;
  platform: 'web';
  sdkversion: string;
  durationms?: number;
  maxscrollpct?: number;
  term?: string;
  dimensions?: Record<string, string>;
  samplerate: number;
  visitorid?: string;
  userid?: string;
  loggedin?: boolean;
}

const VISITOR_KEY = 'logduck_vid';
const VISITOR_MAX_AGE_S = 13 * 30 * 24 * 60 * 60; // thirteen months, the French regulator's analytics ceiling

/**
 * Cuts `text` to at most `max` UTF-16 code units without splitting a surrogate pair: a lone
 * high surrogate left at the end is not well-formed text.
 */
function cut(value: unknown, max: number): string {
  // Untyped code passes `location` for a path.
  const text = String(value);
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** Trimmed and cut to the server's limit; undefined when nothing is left. */
function cleanUserId(id: unknown): string | undefined {
  // Untyped code passes a database key as a number.
  return ((typeof id === 'string' || typeof id === 'number') && cut(String(id).trim(), 128)) || undefined;
}

function gpcSignalled(): boolean {
  return (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl === true;
}

/**
 * The stored visitor ID, if consent was granted on an earlier visit; cookie first, then local
 * storage. The cookie expires by itself; local storage does not, so it holds the expiry beside
 * the ID, and an entry that has expired or cannot be read is removed.
 */
function readVisitorId(): string | undefined {
  try {
    const fromCookie = document.cookie.split(';').map((c) => c.trim()).find((c) => c.startsWith(`${VISITOR_KEY}=`));
    if (fromCookie) return fromCookie.slice(VISITOR_KEY.length + 1) || undefined;
    const stored = localStorage.getItem(VISITOR_KEY);
    if (!stored) return undefined;
    const entry = parseStoredVisitor(stored);
    if (entry && entry.expires > Date.now()) return entry.id;
    localStorage.removeItem(VISITOR_KEY);
    return undefined;
  } catch {
    return undefined;
  }
}

function parseStoredVisitor(stored: string): { id: string; expires: number } | undefined {
  try {
    const parsed = JSON.parse(stored) as { id?: unknown; expires?: unknown } | null;
    if (typeof parsed?.id === 'string' && parsed.id && typeof parsed.expires === 'number') {
      return { id: parsed.id, expires: parsed.expires };
    }
  } catch {
    // Not JSON.
  }
  return undefined;
}

function writeVisitorId(id: string, cookieDomain: string | undefined): void {
  try {
    if (cookieDomain) {
      const secure = location.protocol === 'https:' ? '; Secure' : '';
      document.cookie = `${VISITOR_KEY}=${id}; Max-Age=${VISITOR_MAX_AGE_S}; Domain=${cookieDomain}; Path=/; SameSite=Lax${secure}`;
    } else {
      localStorage.setItem(VISITOR_KEY, JSON.stringify({ id, expires: Date.now() + VISITOR_MAX_AGE_S * 1000 }));
    }
  } catch {
    // Storage refused: the visitor is recognised for this page only.
  }
}

function clearVisitorId(cookieDomain: string | undefined): void {
  try {
    document.cookie = `${VISITOR_KEY}=; Max-Age=0; Path=/; SameSite=Lax${cookieDomain ? `; Domain=${cookieDomain}` : ''}`;
    localStorage.removeItem(VISITOR_KEY);
  } catch {
    // Nothing to clear.
  }
}

/** Inert: every method a no-op. What a server-rendered page or a worker gets. */
function inert(): Usage {
  const nothing = (): void => {};
  return { page: nothing, notFound: nothing, search: nothing, setDimensions: nothing, consent: nothing, identify: nothing, clearIdentity: nothing, flush: nothing, stop: nothing };
}

/** The tracker running on this page, if any: two would each patch `history` and count every view twice. */
let active: Usage | undefined;

/**
 * Creates the usage tracker for this page.
 *
 * ```ts
 * import { createUsage } from 'logduck/usage';
 * const usage = createUsage({ key: 'ld_...' });   // page views start now
 * usage.search('duck');
 * ```
 *
 * Anonymous by design: nothing is stored on the device, no cookie, no fingerprint — so no
 * banner is needed for it. The session id lives for the page load and the queue in memory.
 * Without a `document` (server rendering) every method is a no-op.
 *
 * One tracker runs per page. Calling this again before {@link Usage.stop} (a React StrictMode
 * double effect, a hot reload) warns and returns the tracker already running, options and all.
 */
export function createUsage(options: UsageOptions): Usage {
  if (typeof document === 'undefined' || typeof window === 'undefined') return inert();

  const logger = options.logger ?? console;
  const warn = (message: string): void => logger.warn(`LogDuck usage: ${message}`);
  if (active) {
    warn('a tracker is already running on this page; returning it. Call stop() on it before creating another');
    return active;
  }
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  if (!isUsableBaseUrl(baseUrl)) {
    warn('baseUrl is not an absolute https URL (http only for localhost); nothing is recorded');
    return inert();
  }
  const url = `${baseUrl}/v1/usage`;
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);

  // Trimmed, as the events client does: a pasted newline would get every hit refused.
  const key = typeof options.key === 'string' ? options.key.trim() : '';
  if (!key) warn('no key configured - every request will be refused');

  let sampleRate = options.sampleRate ?? 1;
  if (!isPowerOfTwo(sampleRate) || sampleRate > SAMPLE_RATE_MAX) {
    warn(`sampleRate must be a power of two up to ${SAMPLE_RATE_MAX}; sending everything`);
    sampleRate = 1;
  }

  let dimensions = cleanDimensions(options.dimensions, warn);
  // No session id is sent: the server joins page loads into sessions itself, from a key that
  // rotates daily, so nothing is stored on or read from the device.
  // Identity (consented mode). Nothing is stored until consent(true); an ID stored on an
  // earlier visit is reused, unless GPC is now on - the signal wins over an old consent.
  let visitorId: string | undefined = gpcSignalled() ? undefined : readVisitorId();
  // False when the browser refused to store the ID: it then lives for this page only.
  let visitorStored = visitorId !== undefined;
  let userId = cleanUserId(options.userId);
  let warnedGpc = false;
  const queue: Hit[] = [];
  // Halves of a batch the server refused as too large, each sent on its own before the queue.
  const splits: Hit[][] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Set while a failed batch waits to be retried; nothing is sent by fetch until it fires.
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let backoffMs = 0;
  // The hits of the request under way; empty when there is none.
  let sending: Hit[] = [];
  let warnedOnce = false;
  let warnedOverflow = false;
  let warnedFailing = false;
  let stopped = false;

  // The page in progress, for page.leave.
  let currentPath: string | undefined;
  let currentHref: string | undefined;
  let currentReferrer: string | undefined;
  // The location (path and query) when the last view was recorded. Kept apart from currentPath,
  // which may be a path the caller reported, so a history call that leaves the URL as it was is
  // never taken for a navigation.
  let lastLocation: string | undefined;
  // A history change waiting to be looked at; see onNavigate.
  let navTimer: ReturnType<typeof setTimeout> | undefined;
  let viewStartedAt = Date.now();
  // The furthest pixel shown and the tallest the page has been, for scroll depth.
  let shownTo = 0;
  let pageHeight = 0;
  let leaveSent = false;

  function hostname(): string | undefined {
    return options.host ?? (location.hostname || undefined);
  }

  function enqueue(hit: Omit<Hit, 'id' | 'time' | 'platform' | 'sdkversion' | 'samplerate'>): void {
    if (stopped) return;
    const id = randomId();
    if (!sampleKeeps(id, sampleRate)) return;
    const full: Hit = { id, time: new Date().toISOString(), platform: 'web', sdkversion: VERSION, samplerate: sampleRate, ...hit };
    // Cut to the server's limits: over any of them the server discards the hit and still answers 204.
    full.path = cut(full.path, PATH_MAX);
    if (full.referrer !== undefined) full.referrer = cut(full.referrer, REFERRER_MAX);
    if (full.title !== undefined) full.title = cut(full.title, TITLE_MAX);
    if (full.host !== undefined) full.host = cut(full.host, HOST_MAX);
    if (full.durationms !== undefined) full.durationms = Math.min(DURATION_MAX_MS, full.durationms);
    if (dimensions && !full.dimensions) full.dimensions = dimensions;
    if (visitorId) full.visitorid = visitorId;
    if (userId) {
      full.userid = userId;
      full.loggedin = true;
    }
    queue.push(full);
    trimQueue();
    if (queue.length >= HITS_PER_REQUEST) flush('batch');
    else if (!timer) timer = setTimeout(() => flush('timer'), FLUSH_MS);
  }

  /**
   * Fetch with keepalive is the one path that can see the response, so it carries everything
   * except the hide flush. A batch that fails for a reason that may pass — a 5xx, a 429, the
   * network — goes back to the front of the queue and is retried after a backoff that doubles, or
   * after `Retry-After` when that is longer. A refusal (any other 4xx) is dropped, and the first of the session is
   * warned once, so a wrong key or an unlisted origin is visible in the console rather than
   * silently counted as nothing. One request is in flight at a time.
   *
   * When the page is hidden, everything queued goes by beacon, because a beacon is what
   * survives the page going away. It is best effort: a beacon cannot read its response, so what
   * the server refuses then is lost.
   */
  function flush(reason: 'batch' | 'timer' | 'hide' | 'manual'): void {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (reason === 'hide') {
      for (let batch = takeBatch(); batch; batch = takeBatch()) {
        if (!navigator.sendBeacon?.(url, batch.body)) {
          // Refused (too large or too many queued), or not there at all: leave it to fetch.
          splits.unshift(batch.hits);
          break;
        }
      }
    }
    pump();
  }

  /** The next batch: a split half first, else up to fifty hits whose body fits under the cap. */
  function takeBatch(): { hits: Hit[]; body: string } | undefined {
    const split = splits.shift();
    if (split) return { hits: split, body: bodyOf(split) };
    const hits: Hit[] = [];
    let bytes = utf8Length(bodyOf([]));
    while (queue.length > 0 && hits.length < HITS_PER_REQUEST) {
      const hitBytes = utf8Length(JSON.stringify(queue[0])) + (hits.length > 0 ? 1 : 0);
      if (bytes + hitBytes > BODY_BYTES_MAX) {
        if (hits.length > 0) break;
        queue.shift();
        warn('a hit larger than 64 KiB was dropped');
        continue;
      }
      hits.push(queue.shift()!);
      bytes += hitBytes;
    }
    return hits.length > 0 ? { hits, body: bodyOf(hits) } : undefined;
  }

  function bodyOf(hits: Hit[]): string {
    return JSON.stringify({ key, hits });
  }

  function pump(): void {
    if (sending.length > 0 || retryTimer) return;
    const batch = takeBatch();
    if (!batch) return;
    sending = batch.hits;
    fetchImpl(url, { method: 'POST', body: batch.body, keepalive: true, credentials: 'omit', redirect: 'manual', headers: { 'Content-Type': 'text/plain' } })
      .then(
        (response) => {
          if (response.ok) {
            backoffMs = 0;
          } else if (response.status === 413) {
            if (batch.hits.length > 1) {
              const half = Math.ceil(batch.hits.length / 2);
              splits.unshift(batch.hits.slice(0, half), batch.hits.slice(half));
            } else {
              warn('a hit was dropped: the server refused it as too large');
            }
          } else if (response.status === 429 || response.status >= 500) {
            retryLater(batch.hits, parseRetryAfter(response.headers.get('retry-after')));
          } else if (!warnedOnce) {
            warnedOnce = true;
            // A browser hides a redirect it was told not to follow behind status 0.
            warn(`the server answered ${response.status || 'with a redirect'}; hits from this page are not being recorded`);
          }
        },
        () => retryLater(batch.hits, undefined)
      )
      .finally(() => {
        sending = [];
        pump();
      });
  }

  /** Drops the oldest hits past the queue limit, warning the first time it happens. */
  function trimQueue(): void {
    if (queue.length <= QUEUE_LIMIT) return;
    queue.splice(0, queue.length - QUEUE_LIMIT);
    if (!warnedOverflow) {
      warnedOverflow = true;
      warn(`more than ${QUEUE_LIMIT} hits are waiting to be sent; the oldest are being dropped`);
    }
  }

  /**
   * Puts a batch back at the front of the queue and waits before sending again. `Retry-After` can
   * only lengthen the wait: a zero, or a date already past (a proxy's, or a fast client clock),
   * would otherwise resend at once and in a loop.
   */
  function retryLater(hits: Hit[], retryAfterMs: number | undefined): void {
    queue.unshift(...hits);
    trimQueue();
    backoffMs = backoffMs ? Math.min(backoffMs * 2, RETRY_MAX_MS) : RETRY_INITIAL_MS;
    if (backoffMs >= RETRY_WARN_MS && !warnedFailing) {
      warnedFailing = true;
      warn('hits could not be sent three times in a row; keeping them and trying again');
    }
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      pump();
    }, Math.min(Math.max(retryAfterMs ?? 0, backoffMs), TIMER_MAX_MS));
  }

  function locationPath(): string {
    return `${location.pathname}${location.search}`;
  }

  function pathOf(options?: PageOptions): string {
    return options?.path ?? locationPath();
  }

  function leave(): void {
    if (currentPath === undefined || leaveSent) return;
    leaveSent = true;
    enqueue({
      type: 'page.leave',
      path: currentPath,
      host: hostname(),
      durationms: Math.max(0, Date.now() - viewStartedAt),
      maxscrollpct: pageHeight ? Math.min(100, Math.round((shownTo / pageHeight) * 100)) : 0,
    });
  }

  /** `again`: the page already showing is recorded once more, so it did not refer to itself. */
  function view(type: 'page.view' | 'page.notfound', pageOptions?: PageOptions, again = false): void {
    const path = pathOf(pageOptions);
    const referrer = pageOptions?.referrer ?? (again ? currentReferrer : (currentHref ?? document.referrer));
    enqueue({ type, path, host: hostname(), referrer: referrer || undefined, title: pageOptions?.title ?? (document.title || undefined) });
    currentPath = path;
    lastLocation = locationPath();
    currentReferrer = referrer;
    // Without the query and the fragment, which can hold a login token.
    currentHref = location.origin + location.pathname;
    viewStartedAt = Date.now();
    // Not measured yet: the page may not have rendered, and would read as shown to the end.
    shownTo = 0;
    pageHeight = 0;
    leaveSent = false;
  }

  /** Run on every scroll and just before a page is left. */
  function measure(): void {
    shownTo = Math.max(shownTo, window.scrollY + window.innerHeight);
    pageHeight = Math.max(pageHeight, document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0);
  }

  /** Consent withdrawn: the ID goes from every hit not yet delivered too, a failed batch's included. */
  function forgetVisitor(): void {
    visitorId = undefined;
    for (const hit of [...queue, ...splits.flat(), ...sending]) delete hit.visitorid;
  }

  /** Follows what another tab granted or withdrew. */
  function syncVisitor(): void {
    if (visitorId && !visitorStored) return;
    const stored = gpcSignalled() ? undefined : readVisitorId();
    if (visitorId && !stored) forgetVisitor();
    visitorId = stored;
    visitorStored = stored !== undefined;
  }

  const onStorage = (event: StorageEvent): void => {
    if (event.key === VISITOR_KEY || event.key === null) syncVisitor();
  };
  const onHide = (): void => {
    if (document.visibilityState === 'hidden') {
      measure();
      leave();
      flush('hide');
    } else {
      // Back from the background: the dwell that follows is a new segment of the same page.
      viewStartedAt = Date.now();
      leaveSent = false;
      // A cookie announces no change, so it is read again here.
      syncVisitor();
    }
  };
  const onPageHide = (): void => {
    measure();
    leave();
    flush('hide');
  };
  // Routers (React Router, Next.js, Vue Router) set document.title after the history call, so
  // the view is recorded on the next task rather than inside it. Several history calls in one
  // task (a push then a replace) are one navigation.
  const onNavigate = (): void => {
    if (navTimer || stopped) return;
    measure(); // While the page being left is still the one shown.
    navTimer = setTimeout(() => {
      navTimer = undefined;
      if (stopped || locationPath() === lastLocation) return;
      leave();
      view('page.view');
    }, 0);
  };

  // Back or Forward can bring the page back as it was, without loading it.
  const onPageShow = (event: PageTransitionEvent): void => {
    if (event.persisted) view('page.view', undefined, true);
  };

  // Dwell and scroll belong to every integration: autoTrack only decides who notices a
  // navigation, not whether a page that is left reports how long it was read.
  const restore: (() => void)[] = [];
  window.addEventListener('scroll', measure, { passive: true });
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('storage', onStorage);
  restore.push(() => {
    window.removeEventListener('scroll', measure);
    document.removeEventListener('visibilitychange', onHide);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('storage', onStorage);
  });
  if (options.autoTrack ?? true) {
    const history = window.history;
    for (const method of ['pushState', 'replaceState'] as const) {
      const original = history[method];
      const patched = function patched(this: History, ...args: Parameters<History['pushState']>) {
        const result = original.apply(this, args);
        onNavigate();
        return result;
      } as History['pushState'];
      history[method] = patched;
      restore.push(() => {
        // Only if nothing has wrapped it since: putting the original back over someone else's
        // wrapper would silently remove theirs.
        if (history[method] === patched) history[method] = original;
      });
    }
    window.addEventListener('popstate', onNavigate);
    window.addEventListener('pageshow', onPageShow);
    restore.push(() => {
      window.removeEventListener('popstate', onNavigate);
      window.removeEventListener('pageshow', onPageShow);
    });
    view('page.view');
  }

  // A page reported by the caller ends the one in progress, as a noticed navigation does.
  const usage: Usage = {
    page: (pageOptions) => {
      measure();
      leave();
      view('page.view', pageOptions);
    },
    notFound: (pageOptions) => {
      measure();
      leave();
      view('page.notfound', pageOptions, locationPath() === lastLocation);
    },
    search: (term, pageOptions) => {
      const trimmed = typeof term === 'string' ? term.trim() : '';
      if (!trimmed) return;
      enqueue({ type: 'site.search', path: pathOf(pageOptions), host: hostname(), term: cut(trimmed, 100) });
    },
    setDimensions: (next) => {
      dimensions = cleanDimensions(next, warn);
    },
    consent: (granted) => {
      if (!granted) {
        forgetVisitor();
        clearVisitorId(options.cookieDomain);
        return;
      }
      if (gpcSignalled()) {
        if (!warnedGpc) warn('consent(true) ignored: the browser sends Global Privacy Control, which is a binding opt-out');
        warnedGpc = true;
        return;
      }
      visitorId ??= readVisitorId(); // Another tab may have asked first.
      if (!visitorId) {
        visitorId = randomId();
        writeVisitorId(visitorId, options.cookieDomain);
      }
      visitorStored = readVisitorId() === visitorId;
    },
    identify: (id) => {
      userId = cleanUserId(id);
    },
    clearIdentity: () => {
      userId = undefined;
    },
    flush: () => flush('manual'),
    stop: () => {
      if (stopped) return;
      for (const undo of restore) undo();
      if (navTimer) {
        clearTimeout(navTimer);
        navTimer = undefined;
      }
      // The page in progress ends here: its time on page and scroll depth are sent too.
      measure();
      leave();
      flush('manual');
      stopped = true;
      if (active === usage) active = undefined;
    },
  };
  active = usage;
  return usage;
}

function cleanDimensions(input: Record<string, string> | undefined, warn: (message: string) => void): Record<string, string> | undefined {
  if (!input) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!DIMENSION_KEY.test(key)) {
      warn(`dimension "${key}" dropped: keys are lowercase identifiers of at most 64 characters`);
      continue;
    }
    if (RESERVED_DIMENSION_KEYS.has(key)) {
      warn(`dimension "${key}" dropped: dimensions must not carry an identifier`);
      continue;
    }
    if (typeof value !== 'string') {
      warn(`dimension "${key}" dropped: values are strings`);
      continue;
    }
    if (Object.keys(out).length >= DIMENSION_KEYS_MAX) {
      warn(`dimension "${key}" dropped: at most ${DIMENSION_KEYS_MAX} dimensions`);
      continue;
    }
    out[key] = cut(value, DIMENSION_VALUE_MAX);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
