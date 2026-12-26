// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUsage, type Usage } from '../src/usage.js';
import { fnv1a32, sampleKeeps } from '../src/sampling.js';

const silent = { warn: vi.fn() };

/** No lone surrogate (String.prototype.isWellFormed, which the compile target predates). */
function wellFormed(text: string): boolean {
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
}

function ok(status = 204): Response {
  return new Response(null, { status });
}

interface Sent {
  key: string;
  hits: Record<string, unknown>[];
}

function sentBodies(fetchMock: ReturnType<typeof vi.fn>): Sent[] {
  return fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string) as Sent);
}

// jsdom under this vitest configuration exposes no localStorage (opaque origin); the SDK
// guards every access, and the tests need a stand-in to observe what it writes.
if (typeof localStorage === 'undefined') {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, String(value)),
      removeItem: (key: string) => void store.delete(key),
      clear: () => store.clear(),
      get length() {
        return store.size;
      },
    },
  });
}

describe('createUsage', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let beacon: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock = vi.fn().mockResolvedValue(ok());
    beacon = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
    silent.warn.mockClear();
    window.history.replaceState({}, '', '/pricing?utm_source=newsletter');
    document.title = 'Pricing';
    Object.defineProperty(document, 'referrer', { value: 'https://news.ycombinator.com/', configurable: true });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true, writable: true });
  });

  // One tracker runs per page, so every test's trackers are stopped before the next test.
  const created: Usage[] = [];

  afterEach(() => {
    for (const usage of created.splice(0)) usage.stop();
    vi.useRealTimers();
    localStorage.clear();
    document.cookie = 'logduck_vid=; Max-Age=0; Path=/';
  });

  const make = (extra: Record<string, unknown> = {}) => {
    const usage = createUsage({ key: 'ld_test', logger: silent, fetch: fetchMock as never, baseUrl: 'https://api.test', ...extra });
    created.push(usage);
    return usage;
  };

  it('records a page view on creation and posts it as a text/plain batch with the key in the body', async () => {
    const usage = make();
    await vi.advanceTimersByTimeAsync(1000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('https://api.test/v1/usage');
    expect(init.method).toBe('POST');
    expect(init.keepalive).toBe(true);
    expect(init.credentials).toBe('omit');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('text/plain');

    const [body] = sentBodies(fetchMock);
    expect(body!.key).toBe('ld_test');
    expect(body!.hits).toHaveLength(1);
    expect(body!.hits[0]).toMatchObject({
      type: 'page.view',
      path: '/pricing?utm_source=newsletter',
      host: 'localhost',
      referrer: 'https://news.ycombinator.com/',
      title: 'Pricing',
      platform: 'web',
      samplerate: 1,
    });
    expect(body!.hits[0]!.id).toMatch(/^[0-9a-f]{32}$/);
    expect(body!.hits[0]).not.toHaveProperty('sessionid');
    usage.stop();
  });

  it('stores nothing on the device, and sends nothing that links two page loads', async () => {
    const first = make({ autoTrack: false });
    first.page({ path: '/a' });
    await vi.advanceTimersByTimeAsync(1000);
    first.stop();
    const second = make({ autoTrack: false });
    second.page({ path: '/b' });
    await vi.advanceTimersByTimeAsync(1000);
    second.stop();
    const views = sentBodies(fetchMock).flatMap((body) => body.hits).filter((h) => h.type === 'page.view');
    expect(views).toHaveLength(2);
    for (const view of views) {
      for (const field of ['sessionid', 'visitorid', 'userid']) expect(view).not.toHaveProperty(field);
    }
    expect(sessionStorage.length).toBe(0);
    expect(localStorage.length).toBe(0);
  });

  it('batches hits that arrive within the flush interval, fifty per request', async () => {
    const usage = make({ autoTrack: false });
    for (let i = 0; i < 60; i++) usage.search(`q${i}`);
    await vi.advanceTimersByTimeAsync(1000);
    const bodies = sentBodies(fetchMock);
    expect(bodies.map((b) => b.hits.length)).toEqual([50, 10]);
  });

  it('without autoTrack, a reported page ends the previous one and hiding the tab ends the last: dwell and scroll are never lost', async () => {
    const usage = make({ autoTrack: false });
    usage.page({ path: '/a' });
    vi.advanceTimersByTime(3000);
    usage.page({ path: '/b' });
    await vi.advanceTimersByTimeAsync(1000);
    fetchMock.mockClear();

    vi.advanceTimersByTime(2000);
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true, writable: true });
    document.dispatchEvent(new Event('visibilitychange'));

    const [sent] = beacon.mock.calls.map((call) => JSON.parse(call[1] as string) as { hits: { type: string; path: string; durationms?: number }[] });
    expect(sent!.hits.map((h) => [h.type, h.path])).toEqual([['page.leave', '/b']]);
    expect(sent!.hits[0]!.durationms).toBe(3000);
    usage.stop();
  });

  it('follows pushState and popstate: a leave for the old page, a view for the new one with the old page as referrer', async () => {
    const usage = make();
    await vi.advanceTimersByTimeAsync(1000);
    fetchMock.mockClear();

    window.scrollTo(0, 0);
    vi.advanceTimersByTime(4000);
    window.history.pushState({}, '', '/docs');
    await vi.advanceTimersByTimeAsync(1000);

    const [body] = sentBodies(fetchMock);
    expect(body!.hits.map((h) => h.type)).toEqual(['page.leave', 'page.view']);
    expect(body!.hits[0]).toMatchObject({ path: '/pricing?utm_source=newsletter', durationms: 5000 });
    expect(body!.hits[1]).toMatchObject({ path: '/docs', referrer: 'http://localhost:3000/pricing' });

    // Same URL again is not a navigation.
    fetchMock.mockClear();
    window.history.replaceState({}, '', '/docs');
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).not.toHaveBeenCalled();
    usage.stop();
  });

  it('sends the leave through the beacon when the page is hidden, and only once', async () => {
    const usage = make();
    await vi.advanceTimersByTimeAsync(1000);
    fetchMock.mockClear();

    vi.advanceTimersByTime(2500);
    (document as { visibilityState: string }).visibilityState = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('pagehide'));

    expect(beacon).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    const body = JSON.parse(beacon.mock.calls[0]![1] as string) as Sent;
    expect(body.hits).toHaveLength(1);
    expect(body.hits[0]).toMatchObject({ type: 'page.leave', durationms: 3500, maxscrollpct: expect.any(Number) });
    usage.stop();
  });

  it('search and notFound carry the current page; search terms are capped at 100 characters', async () => {
    const usage = make({ autoTrack: false });
    usage.search('  ' + 'x'.repeat(150));
    usage.search('   ');
    usage.notFound();
    await vi.advanceTimersByTimeAsync(1000);
    const [body] = sentBodies(fetchMock);
    expect(body!.hits.map((h) => h.type)).toEqual(['site.search', 'page.notfound']);
    expect((body!.hits[0]!.term as string).length).toBe(100);
    expect(body!.hits[1]).toMatchObject({ path: '/pricing?utm_source=newsletter' });
  });

  it('attaches cleaned dimensions to every hit and drops bad keys with a warning', async () => {
    const usage = make({ autoTrack: false, dimensions: { dealer: 'oslo', Bad: 'x', long: 'y'.repeat(300) } });
    usage.page();
    await vi.advanceTimersByTimeAsync(1000);
    const [body] = sentBodies(fetchMock);
    expect(body!.hits[0]!.dimensions).toEqual({ dealer: 'oslo', long: 'y'.repeat(256) });
    expect(silent.warn).toHaveBeenCalledWith(expect.stringContaining('dimension "Bad" dropped'));
  });

  it('samples at a power-of-two rate using the same hash as the server, and stamps the rate', async () => {
    const usage = make({ autoTrack: false, sampleRate: 4 });
    for (let i = 0; i < 400; i++) usage.page({ path: `/p${i}` });
    await vi.advanceTimersByTimeAsync(1000);
    // 400 views and 399 leaves: a quarter of 799 kept, give or take the hash.
    const hits = sentBodies(fetchMock).flatMap((b) => b.hits);
    expect(hits.length).toBeGreaterThan(120);
    expect(hits.length).toBeLessThan(280);
    expect(hits.every((h) => h.samplerate === 4 && sampleKeeps(h.id as string, 4))).toBe(true);
  });

  it('refuses a rate that is not a power of two and sends everything', async () => {
    const usage = make({ autoTrack: false, sampleRate: 6 });
    usage.page();
    await vi.advanceTimersByTimeAsync(1000);
    expect(silent.warn).toHaveBeenCalledWith(expect.stringContaining('power of two'));
    expect(sentBodies(fetchMock)[0]!.hits[0]!.samplerate).toBe(1);
  });

  it('stores no visitor ID until consent, then mints one, keeps it across page loads, and deletes it on withdrawal', async () => {
    const first = make({ autoTrack: false });
    first.page({ path: '/a' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sentBodies(fetchMock)[0]!.hits[0]).not.toHaveProperty('visitorid');
    expect(localStorage.getItem('logduck_vid')).toBeNull();

    fetchMock.mockClear();
    first.consent(true);
    first.page({ path: '/b' });
    await vi.advanceTimersByTimeAsync(1000);
    const id = sentBodies(fetchMock)[0]!.hits[0]!.visitorid as string;
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.parse(localStorage.getItem('logduck_vid')!)).toMatchObject({ id });
    first.stop();

    // A later page load finds it without asking again.
    fetchMock.mockClear();
    const second = make({ autoTrack: false });
    second.page({ path: '/c' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sentBodies(fetchMock)[0]!.hits[0]!.visitorid).toBe(id);

    fetchMock.mockClear();
    second.consent(false);
    second.page({ path: '/d' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sentBodies(fetchMock)[0]!.hits[0]).not.toHaveProperty('visitorid');
    expect(localStorage.getItem('logduck_vid')).toBeNull();
    second.stop();
  });

  it('ignores consent under Global Privacy Control, with one warning, and drops an ID stored earlier', async () => {
    localStorage.setItem('logduck_vid', JSON.stringify({ id: 'f'.repeat(32), expires: Date.now() + 86_400_000 }));
    Object.defineProperty(navigator, 'globalPrivacyControl', { value: true, configurable: true });
    try {
      const usage = make({ autoTrack: false });
      usage.consent(true);
      usage.consent(true);
      usage.page({ path: '/a' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(sentBodies(fetchMock)[0]!.hits[0]).not.toHaveProperty('visitorid');
      expect(silent.warn.mock.calls.filter((c) => String(c[0]).includes('Global Privacy Control'))).toHaveLength(1);
      usage.stop();
    } finally {
      Object.defineProperty(navigator, 'globalPrivacyControl', { value: undefined, configurable: true });
      localStorage.removeItem('logduck_vid');
    }
  });

  it('links every hit to the userId option, the automatic first view included, until clearIdentity', async () => {
    const usage = make({ userId: '  user-42  ' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sentBodies(fetchMock)[0]!.hits[0]).toMatchObject({ type: 'page.view', userid: 'user-42', loggedin: true });

    fetchMock.mockClear();
    usage.clearIdentity();
    usage.search('ducks');
    await vi.advanceTimersByTimeAsync(1000);
    const later = sentBodies(fetchMock)[0]!.hits[0]!;
    expect(later).not.toHaveProperty('userid');
    expect(later).not.toHaveProperty('loggedin');
    usage.stop();
  });

  it('clearIdentity leaves the consented visitor ID alone', async () => {
    const usage = make({ autoTrack: false, userId: 'user-42' });
    usage.consent(true);
    usage.clearIdentity();
    usage.page({ path: '/' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sentBodies(fetchMock)[0]!.hits[0]).toHaveProperty('visitorid');
    expect(sentBodies(fetchMock)[0]!.hits[0]).not.toHaveProperty('userid');
    usage.consent(false);
    usage.stop();
  });

  it('identify attaches the user id and logged-in to later hits without any visitor ID, and an empty id clears it', async () => {
    const usage = make({ autoTrack: false });
    usage.identify('  user-42  ');
    usage.page({ path: '/account' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sentBodies(fetchMock)[0]!.hits[0]).toMatchObject({ userid: 'user-42', loggedin: true });
    expect(sentBodies(fetchMock)[0]!.hits[0]).not.toHaveProperty('visitorid');
    expect(localStorage.length).toBe(0);

    fetchMock.mockClear();
    usage.identify('');
    usage.page({ path: '/' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sentBodies(fetchMock)[0]!.hits[0]).not.toHaveProperty('userid');
    usage.stop();
  });

  it('writes the visitor ID as a cookie on the given domain instead of local storage', async () => {
    const usage = make({ autoTrack: false, cookieDomain: 'localhost' });
    usage.consent(true);
    expect(document.cookie).toMatch(/logduck_vid=[0-9a-f]{32}/);
    expect(localStorage.getItem('logduck_vid')).toBeNull();
    usage.consent(false);
    expect(document.cookie).not.toMatch(/logduck_vid=[0-9a-f]/);
    usage.stop();
  });

  it('warns once per session on the first non-204, so a wrong key or origin is visible', async () => {
    fetchMock.mockResolvedValue(ok(403));
    const usage = make({ autoTrack: false });
    usage.page();
    await vi.advanceTimersByTimeAsync(1000);
    usage.page();
    await vi.advanceTimersByTimeAsync(1000);
    const warnings = silent.warn.mock.calls.filter(([m]) => String(m).includes('answered 403'));
    expect(warnings).toHaveLength(1);
  });

  it('keeps a batch the server failed (5xx) and retries it after a backoff, the same hits in the same order', async () => {
    fetchMock.mockResolvedValueOnce(ok(503));
    const usage = make({ autoTrack: false });
    usage.page({ path: '/a' });
    usage.page({ path: '/b' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Nothing is sent while the batch waits, even when the next flush comes round.
    usage.page({ path: '/c' });
    await vi.advanceTimersByTimeAsync(1500);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(500);
    const [first, second] = sentBodies(fetchMock);
    expect(second!.hits.slice(0, 3).map((h) => h.id)).toEqual(first!.hits.map((h) => h.id));
    expect(second!.hits.map((h) => [h.type, h.path])).toEqual([
      ['page.view', '/a'],
      ['page.leave', '/a'],
      ['page.view', '/b'],
      ['page.leave', '/b'],
      ['page.view', '/c'],
    ]);
    expect(silent.warn).not.toHaveBeenCalled();
    usage.stop();
  });

  it('honours Retry-After on a 429', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '10' } }));
    const usage = make({ autoTrack: false });
    usage.page({ path: '/a' });
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(9_900);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sentBodies(fetchMock)[1]!.hits[0]).toMatchObject({ path: '/a' });
    usage.stop();
  });

  it.each([
    ['zero', 503, '0'],
    ['a past date', 503, 'Wed, 21 Oct 2015 07:28:00 GMT'],
    ['zero on a 429', 429, '0'],
  ])('never retries sooner than the backoff: Retry-After is %s', async (_name, status, header) => {
    fetchMock.mockImplementation(async () => new Response(null, { status, headers: { 'Retry-After': header } }));
    const usage = make({ autoTrack: false });
    usage.page({ path: '/a' });
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); // after 2 s
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1); // after 4 s more
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('caps a Retry-After longer than a timer can hold, instead of resending at once', async () => {
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    fetchMock.mockImplementation(async () => new Response(null, { status: 429, headers: { 'Retry-After': '2592000' } }));
    const usage = make({ autoTrack: false });
    usage.page({ path: '/a' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(timeout).toHaveBeenLastCalledWith(expect.any(Function), 2 ** 31 - 1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    timeout.mockRestore();
  });

  it('trims the key', async () => {
    const usage = make({ key: ' ld_test\n' });
    usage.flush();
    expect(sentBodies(fetchMock)[0]!.key).toBe('ld_test');
  });

  it('does not follow a redirect, and says so once', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 0, type: 'opaqueredirect', headers: new Headers() });
    make().flush();
    await vi.advanceTimersByTimeAsync(5000);
    expect((fetchMock.mock.calls[0]![1] as RequestInit).redirect).toBe('manual');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(silent.warn).toHaveBeenCalledWith(expect.stringContaining('with a redirect'));
  });

  it('keeps a batch through network failures, backing off further each time', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const usage = make({ autoTrack: false });
    usage.page({ path: '/a' });
    await vi.advanceTimersByTimeAsync(1000); // first attempt
    await vi.advanceTimersByTimeAsync(2000); // second, after 2 s
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1); // third, after 4 s
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sentBodies(fetchMock).map((b) => b.hits[0]!.path)).toEqual(['/a', '/a', '/a']);
    usage.stop();
  });

  it('still sends everything by beacon when the page is hidden during a backoff', async () => {
    fetchMock.mockResolvedValueOnce(ok(503));
    const usage = make({ autoTrack: false });
    usage.page({ path: '/a' });
    await vi.advanceTimersByTimeAsync(1000);
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true, writable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    const body = JSON.parse(beacon.mock.calls[0]![1] as string) as Sent;
    expect(body.hits.map((h) => h.type)).toEqual(['page.view', 'page.leave']);
    usage.stop();
  });

  it('splits a batch the server refuses as too large, and drops a single hit it refuses with a warning', async () => {
    fetchMock.mockResolvedValueOnce(ok(413));
    const usage = make({ autoTrack: false });
    usage.search('one');
    usage.search('two');
    usage.search('three');
    await vi.advanceTimersByTimeAsync(1000);
    const sizes = sentBodies(fetchMock).map((b) => b.hits.map((h) => h.term));
    expect(sizes).toEqual([['one', 'two', 'three'], ['one', 'two'], ['three']]);
    usage.stop();

    fetchMock.mockReset().mockResolvedValue(ok(413));
    silent.warn.mockClear();
    const single = make({ autoTrack: false });
    single.search('alone');
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(silent.warn).toHaveBeenCalledWith(expect.stringContaining('refused it as too large'));
    single.stop();
  });

  it('cuts batches so every body stays under 64 KiB, losing no hit', async () => {
    const big = { path: '/' + 'p'.repeat(3000), referrer: 'https://r.example/' + 'r'.repeat(3000), title: 't'.repeat(1000) };
    const dimensions = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`d${i}`, '\u20ac'.repeat(256)]));
    const usage = make({ autoTrack: false, dimensions });
    for (let i = 0; i < 40; i++) usage.notFound(big);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(0);
    const bodies = fetchMock.mock.calls.map(([, init]) => (init as RequestInit).body as string);
    expect(bodies.length).toBeGreaterThan(1);
    for (const body of bodies) expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(65_536);
    expect(sentBodies(fetchMock).flatMap((b) => b.hits).length).toBe(40 + 39);
    usage.stop();
  });

  it("cuts path, referrer and title to the server's limits and caps time on page at a day", async () => {
    const usage = make({ autoTrack: false });
    usage.page({ path: '/' + 'p'.repeat(3000), referrer: 'r'.repeat(3000), title: 't'.repeat(600) });
    vi.advanceTimersByTime(25 * 60 * 60 * 1000);
    usage.page({ path: '/next' });
    await vi.advanceTimersByTimeAsync(1000);
    const hits = sentBodies(fetchMock).flatMap((b) => b.hits);
    expect((hits[0]!.path as string).length).toBe(2048);
    expect((hits[0]!.referrer as string).length).toBe(2048);
    expect((hits[0]!.title as string).length).toBe(512);
    expect(hits[1]).toMatchObject({ type: 'page.leave', durationms: 86_400_000 });
    expect((hits[1]!.path as string).length).toBe(2048);
    usage.stop();
  });

  it('drops dimension keys the server reserves for identifiers, with a warning, and keeps the hit', async () => {
    const usage = make({ autoTrack: false, dimensions: { section: 'docs', email: 'a@b.c', user_id: '7' } });
    usage.page();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sentBodies(fetchMock)[0]!.hits[0]!.dimensions).toEqual({ section: 'docs' });
    expect(silent.warn).toHaveBeenCalledWith(expect.stringContaining('dimension "email" dropped'));
    expect(silent.warn).toHaveBeenCalledWith(expect.stringContaining('dimension "user_id" dropped'));
    usage.stop();
  });

  it('consent and identify are no-ops that do not throw', () => {
    const usage = make({ autoTrack: false });
    expect(() => usage.consent(true)).not.toThrow();
    expect(() => usage.identify('u1')).not.toThrow();
  });

  it('records an SPA view with the title the router sets after the history call', async () => {
    const usage = make();
    await vi.advanceTimersByTimeAsync(1000);
    fetchMock.mockClear();

    window.history.pushState({}, '', '/docs');
    document.title = 'Docs';
    await vi.advanceTimersByTimeAsync(1000);

    const hits = sentBodies(fetchMock).flatMap((b) => b.hits);
    expect(hits.filter((h) => h.type === 'page.view')).toEqual([expect.objectContaining({ path: '/docs', title: 'Docs' })]);
    usage.stop();
  });

  it('counts a push followed by a replace in the same task as one navigation', async () => {
    const usage = make();
    await vi.advanceTimersByTimeAsync(1000);
    fetchMock.mockClear();

    window.history.pushState({}, '', '/docs');
    window.history.replaceState({}, '', '/docs/intro');
    await vi.advanceTimersByTimeAsync(1000);

    const hits = sentBodies(fetchMock).flatMap((b) => b.hits);
    expect(hits.map((h) => [h.type, h.path])).toEqual([
      ['page.leave', '/pricing?utm_source=newsletter'],
      ['page.view', '/docs/intro'],
    ]);
    usage.stop();
  });

  it('takes no same-URL replaceState for a navigation after page() reported a custom path', async () => {
    const usage = make();
    await vi.advanceTimersByTimeAsync(1000);
    usage.page({ path: '/products/:id' });
    await vi.advanceTimersByTimeAsync(1000);
    fetchMock.mockClear();

    window.history.replaceState({ scroll: 1 }, '', '/pricing?utm_source=newsletter');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await vi.advanceTimersByTimeAsync(1000);

    expect(fetchMock).not.toHaveBeenCalled();
    usage.stop();
  });

  it("sends the current page's leave when stopped", async () => {
    const usage = make();
    await vi.advanceTimersByTimeAsync(1000);
    fetchMock.mockClear();
    vi.advanceTimersByTime(2000);

    usage.stop();
    await vi.advanceTimersByTimeAsync(0);

    const hits = sentBodies(fetchMock).flatMap((b) => b.hits);
    expect(hits).toEqual([expect.objectContaining({ type: 'page.leave', path: '/pricing?utm_source=newsletter', durationms: 3000 })]);
  });

  it('runs one tracker per page: a second createUsage warns and returns the first, and stop frees the slot', async () => {
    const first = make();
    const second = make();
    expect(second).toBe(first);
    expect(silent.warn).toHaveBeenCalledWith(expect.stringContaining('already running'));

    await vi.advanceTimersByTimeAsync(1000);
    fetchMock.mockClear();
    window.history.pushState({}, '', '/about');
    await vi.advanceTimersByTimeAsync(1000);
    const views = sentBodies(fetchMock).flatMap((b) => b.hits).filter((h) => h.type === 'page.view');
    expect(views.map((h) => h.path)).toEqual(['/about']);

    first.stop();
    const third = make();
    expect(third).not.toBe(first);
    third.stop();

    // Both stopped: history is ours no longer, and nothing is recorded.
    fetchMock.mockClear();
    window.history.pushState({}, '', '/after-stop');
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('leaves a history wrapper installed after it in place when stopped', () => {
    const usage = make({ autoTrack: true });
    const ours = window.history.pushState;
    const theirs = function (this: History, ...args: Parameters<History['pushState']>) {
      return ours.apply(this, args);
    };
    window.history.pushState = theirs;
    usage.stop();
    expect(window.history.pushState).toBe(theirs);
    window.history.pushState = History.prototype.pushState;
  });

  it('never cuts a value through a surrogate pair', async () => {
    const usage = make({ autoTrack: false, dimensions: { section: 'd'.repeat(255) + '\u{1F600}' } });
    usage.page({ path: '/' + 'a'.repeat(2046) + '\u{1F600}', title: 't'.repeat(511) + '\u{1F600}' });
    usage.search('s'.repeat(99) + '\u{1F600}');
    usage.identify('u'.repeat(127) + '\u{1F600}');
    usage.page({ path: '/next' });
    await vi.advanceTimersByTimeAsync(1000);

    const [view, search] = sentBodies(fetchMock).flatMap((b) => b.hits);
    for (const value of [view!.path, view!.title, (view!.dimensions as Record<string, string>).section, search!.term]) {
      expect(wellFormed(value as string)).toBe(true);
    }
    expect(view!.path).toBe('/' + 'a'.repeat(2046));
    const later = sentBodies(fetchMock).flatMap((b) => b.hits).at(-1)!;
    expect(wellFormed(later.userid as string)).toBe(true);
    usage.stop();
  });

  it('ignores search(undefined) from untyped code instead of throwing', () => {
    const usage = make({ autoTrack: false });
    expect(() => usage.search(undefined as unknown as string)).not.toThrow();
    usage.stop();
  });

  it('warns once when the queue overflows and the oldest hits are dropped', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const usage = make({ autoTrack: false });
    for (let i = 0; i < 60; i++) usage.search(`q${i}`); // 50 go out and fail; 10 wait
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 300; i++) usage.search(`r${i}`);
    const overflow = silent.warn.mock.calls.filter(([m]) => String(m).includes('oldest are being dropped'));
    expect(overflow).toHaveLength(1);
    usage.stop();
  });

  it('stores the visitor ID in local storage with a thirteen-month expiry, and drops it once expired', async () => {
    const start = Date.UTC(2026, 0, 1);
    vi.setSystemTime(start);
    const first = make({ autoTrack: false });
    first.consent(true);
    const stored = JSON.parse(localStorage.getItem('logduck_vid')!) as { id: string; expires: number };
    expect(stored.expires).toBe(start + 13 * 30 * 24 * 60 * 60 * 1000);
    first.stop();

    vi.setSystemTime(stored.expires - 1);
    const second = make({ autoTrack: false });
    second.page({ path: '/still' });
    second.stop();

    vi.setSystemTime(stored.expires);
    const third = make({ autoTrack: false });
    third.page({ path: '/expired' });
    expect(localStorage.getItem('logduck_vid')).toBeNull();
    third.consent(true);
    const renewed = JSON.parse(localStorage.getItem('logduck_vid')!) as { id: string };
    expect(renewed.id).not.toBe(stored.id);
    await vi.advanceTimersByTimeAsync(1000);

    const hits = sentBodies(fetchMock).flatMap((b) => b.hits);
    expect(hits.find((h) => h.path === '/still')!.visitorid).toBe(stored.id);
    expect(hits.find((h) => h.path === '/expired')).not.toHaveProperty('visitorid');
    third.stop();
  });

  /** Everything sent so far, by fetch and by beacon. */
  const allHits = (): Record<string, unknown>[] => [
    ...sentBodies(fetchMock).flatMap((body) => body.hits),
    ...beacon.mock.calls.flatMap(([, body]) => (JSON.parse(body as string) as Sent).hits),
  ];
  const layout = (scrollY: number, scrollHeight: number): void => {
    Object.defineProperty(window, 'innerHeight', { value: 500, configurable: true });
    Object.defineProperty(window, 'scrollY', { value: scrollY, configurable: true });
    Object.defineProperty(document.documentElement, 'scrollHeight', { value: scrollHeight, configurable: true });
  };
  const storageEvent = (): void => {
    window.dispatchEvent(new StorageEvent('storage', { key: 'logduck_vid' }));
  };

  it('sends no query or fragment as the next referrer, since they can hold a token', async () => {
    window.history.replaceState({}, '', '/callback?code=SECRET#access_token=SECRET');
    make();
    window.history.pushState({}, '', '/home');
    await vi.advanceTimersByTimeAsync(1000);
    const home = allHits().find((hit) => hit.path === '/home');
    expect(home!.referrer).toBe('http://localhost:3000/callback');
  });

  it('measures scroll depth against the rendered page, not the empty one it started as', async () => {
    layout(0, 500);
    const usage = make();
    layout(0, 2000); // Rendered after the view was recorded; never scrolled.
    window.history.pushState({}, '', '/two');
    await vi.advanceTimersByTimeAsync(0);
    layout(500, 2000);
    window.dispatchEvent(new Event('scroll'));
    layout(0, 2000); // Back at the top: the furthest pixel counts.
    usage.stop();
    const leaves = allHits().filter((hit) => hit.type === 'page.leave');
    expect(leaves.map((hit) => hit.maxscrollpct)).toEqual([25, 50]);
  });

  it('takes a withdrawn visitor ID off hits that wait, split halves and a failed batch included', async () => {
    let refuse!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (refuse = resolve)));
    const usage = make({ autoTrack: false });
    usage.consent(true);
    usage.search('in flight');
    usage.flush();
    usage.search('queued');
    usage.consent(false);
    refuse(ok(503));
    await vi.advanceTimersByTimeAsync(5000);
    const later = sentBodies(fetchMock).slice(1).flatMap((body) => body.hits);
    expect(later.map((hit) => hit.term)).toEqual(['in flight', 'queued']);
    for (const hit of later) expect(hit).not.toHaveProperty('visitorid');
  });

  it("follows another tab's withdrawal, and shares its ID instead of minting a second", async () => {
    const usage = make({ autoTrack: false });
    localStorage.setItem('logduck_vid', JSON.stringify({ id: 'othertab', expires: Date.now() + 1000_000 }));
    usage.consent(true);
    usage.search('one');
    usage.flush();
    usage.search('two');
    localStorage.removeItem('logduck_vid');
    storageEvent();
    usage.flush();
    await vi.advanceTimersByTimeAsync(1000);
    const [one, two] = allHits();
    expect(one!.visitorid).toBe('othertab');
    expect(two).not.toHaveProperty('visitorid');
  });

  it('reads the cookie again when the page is shown', async () => {
    const usage = make({ autoTrack: false, cookieDomain: 'localhost' });
    usage.consent(true);
    document.cookie = 'logduck_vid=; Max-Age=0; Path=/; Domain=localhost';
    document.dispatchEvent(new Event('visibilitychange'));
    usage.search('after');
    await vi.advanceTimersByTimeAsync(1000);
    expect(allHits()[0]).not.toHaveProperty('visitorid');
  });

  it('keeps an ID the browser refused to store for this page', async () => {
    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const usage = make({ autoTrack: false });
    usage.consent(true);
    document.dispatchEvent(new Event('visibilitychange'));
    usage.search('after');
    await vi.advanceTimersByTimeAsync(1000);
    setItem.mockRestore();
    expect(allHits()[0]!.visitorid).toMatch(/^[0-9a-f]{32}$/);
  });

  it('a 404 keeps the referrer the page came with, not itself', async () => {
    const usage = make();
    usage.notFound();
    await vi.advanceTimersByTimeAsync(1000);
    const hit = allHits().find((each) => each.type === 'page.notfound');
    expect(hit!.referrer).toBe('https://news.ycombinator.com/');
  });

  it('records a view when Back or Forward restores the page', async () => {
    make();
    await vi.advanceTimersByTimeAsync(1000);
    const shown = (persisted: boolean): void => {
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));
    };
    shown(false);
    shown(true);
    await vi.advanceTimersByTimeAsync(1000);
    const views = allHits().filter((hit) => hit.type === 'page.view');
    expect(views).toHaveLength(2);
    expect(views[1]!.referrer).toBe('https://news.ycombinator.com/');
  });

  it('falls back to fetch where there is no sendBeacon', async () => {
    Object.defineProperty(navigator, 'sendBeacon', { value: undefined, configurable: true });
    make();
    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(0);
    expect(allHits().map((hit) => hit.type)).toEqual(['page.view', 'page.leave']);
  });

  it.each(['http://api.test', 'not a url'])('records nothing over %s, and says why', async (baseUrl) => {
    make({ baseUrl }).page();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(silent.warn).toHaveBeenCalledWith(expect.stringContaining('baseUrl'));
  });

  it('says once when sends keep failing', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    make();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(silent.warn).toHaveBeenCalledTimes(1);
    expect(silent.warn).toHaveBeenCalledWith(expect.stringContaining('three times in a row'));
  });

  it('takes a location for a path and a number for a user ID from untyped code', async () => {
    const usage = make({ autoTrack: false });
    usage.identify(42 as never);
    usage.page({ path: window.location as never });
    await vi.advanceTimersByTimeAsync(1000);
    expect(allHits()[0]).toMatchObject({ path: 'http://localhost:3000/pricing?utm_source=newsletter', userid: '42' });
  });

  it('stop detaches the listeners and flushes', async () => {
    const usage = make();
    usage.stop();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    window.history.pushState({}, '', '/after');
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('sampling matches the server', () => {
  it('pins the FNV-1a reference vectors', () => {
    expect(fnv1a32('')).toBe(0x811c9dc5);
    expect(fnv1a32('a')).toBe(0xe40c292c);
    expect(fnv1a32('foobar')).toBe(0xbf9cf968);
  });
});
