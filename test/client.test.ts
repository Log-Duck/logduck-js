import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LogDuckClient, LogDuckError } from '../src/index.js';

/** A successful ingestion response. */
function accepted(): Response {
  return new Response(
    JSON.stringify({ success: true, eventId: 'evt_1', time: '2026-08-02T09:00:00.000Z' }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function rateLimited(retryAfter?: string): Response {
  return new Response(JSON.stringify({ error: { code: 'RATE_LIMIT_ERROR', message: 'Rate limit exceeded' } }), {
    status: 429,
    headers: retryAfter ? { 'Retry-After': retryAfter } : {},
  });
}

const silent = { warn: () => {} };

/** Options that isolate a client from the network and the console. */
function opts(fetchImpl: typeof globalThis.fetch, extra: Record<string, unknown> = {}) {
  return {
    apiKey: 'ld_test_key',
    source: 'test-suite',
    logger: silent,
    fetch: fetchImpl,
    ...extra,
  };
}

describe('LogDuckClient', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('the request it builds', () => {
    it('posts to /v1/events with the auth and idempotency headers', async () => {
      const fetchMock = vi.fn().mockResolvedValue(accepted());
      const client = new LogDuckClient(opts(fetchMock));

      await client.send({ type: 'user.signup' });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe('https://api.logduck.com/v1/events');
      expect(init.method).toBe('POST');
      expect(init.headers['X-API-Key']).toBe('ld_test_key');
      expect(init.headers['Content-Type']).toBe('application/json');
    });

    it('sends an Idempotency-Key the server will accept', async () => {
      // The server enforces ^[a-zA-Z0-9_-]{16,36}$ and rejects the request
      // outright without it, so this is part of the contract rather than a
      // nicety.
      const fetchMock = vi.fn().mockResolvedValue(accepted());
      const client = new LogDuckClient(opts(fetchMock));

      await client.send({ type: 'user.signup' });

      const key = fetchMock.mock.calls[0]![1].headers['Idempotency-Key'];
      expect(key).toMatch(/^[a-zA-Z0-9_-]{16,36}$/);
    });

    it('takes source from the client, not the event', async () => {
      const fetchMock = vi.fn().mockResolvedValue(accepted());
      const client = new LogDuckClient(opts(fetchMock, { source: 'checkout-api' }));

      await client.send({ type: 'order.placed' });

      expect(JSON.parse(fetchMock.mock.calls[0]![1].body).source).toBe('checkout-api');
    });

    it('serialises a Date time to ISO 8601', async () => {
      const fetchMock = vi.fn().mockResolvedValue(accepted());
      const client = new LogDuckClient(opts(fetchMock));

      await client.send({ type: 'user.signup', time: new Date('2026-08-02T09:00:00.000Z') });

      expect(JSON.parse(fetchMock.mock.calls[0]![1].body).time).toBe('2026-08-02T09:00:00.000Z');
    });

    it('omits absent optional fields rather than sending null', async () => {
      // The server schema is nullish() so null would pass, but omitting keeps
      // the payload honest about what the caller actually set.
      const fetchMock = vi.fn().mockResolvedValue(accepted());
      const client = new LogDuckClient(opts(fetchMock));

      await client.send({ type: 'user.signup' });

      const body = JSON.parse(fetchMock.mock.calls[0]![1].body);
      expect(body).not.toHaveProperty('subject');
      expect(body).not.toHaveProperty('emoji');
      expect(body).not.toHaveProperty('message');
      expect(body).not.toHaveProperty('sessionid');
    });

    it('sends CloudEvents wire names, not the camelCase option names', async () => {
      // A CloudEvents extension attribute name must be lowercase alphanumeric,
      // so sessionId goes out as sessionid. The server discards what it does
      // not recognise rather than erroring, so getting this wrong loses the
      // field silently - hence asserting the wrong spelling is absent too.
      const fetchMock = vi.fn().mockResolvedValue(accepted());
      const client = new LogDuckClient(opts(fetchMock));

      await client.send({
        type: 'order.placed',
        subject: 'order_9127',
        sessionId: 'sess_8f21c',
        message: 'Order placed on the Pro plan',
      });

      const body = JSON.parse(fetchMock.mock.calls[0]![1].body);
      expect(body.sessionid).toBe('sess_8f21c');
      expect(body.message).toBe('Order placed on the Pro plan');
      expect(body).not.toHaveProperty('sessionId');
      expect(body).not.toHaveProperty('metadata');
    });
  });

  describe('validation', () => {
    it('rejects an empty type without touching the network', async () => {
      const fetchMock = vi.fn();
      const client = new LogDuckClient(opts(fetchMock));

      expect(await client.send({ type: '  ' })).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
      ['type', { type: 'a'.repeat(101) }],
      ['subject', { type: 'ok', subject: 'a'.repeat(501) }],
      ['sessionId', { type: 'ok', sessionId: 'a'.repeat(257) }],
      ['message', { type: 'ok', message: 'a'.repeat(501) }],
      ['emoji', { type: 'ok', emoji: 'a'.repeat(33) }],
    ])('rejects an over-long %s', async (_field, event) => {
      const fetchMock = vi.fn();
      const client = new LogDuckClient(opts(fetchMock));

      expect(await client.send(event)).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refuses a whole body over 64 KiB before sending, though data alone fits', async () => {
      // Control characters JSON-escape to six bytes each, so the fields around a full `data`
      // can push the body over the server's cap.
      const ctl = '\u0001';
      const fetchMock = vi.fn();
      const client = new LogDuckClient(opts(fetchMock, { source: ctl.repeat(200), throwOnError: true }));

      await expect(
        client.send({
          type: 'a',
          subject: ctl.repeat(500),
          message: ctl.repeat(500),
          sessionId: ctl.repeat(256),
          data: { k: 'x'.repeat(57_344 - 8) },
        })
      ).rejects.toMatchObject({ status: 413, code: 'PAYLOAD_TOO_LARGE' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each(['api.logduck.com', 'http://api.logduck.com', 'ftp://api.logduck.com', 'https://'])(
      'treats baseUrl %s as a configuration error: no request, no retry',
      async (baseUrl) => {
        const fetchMock = vi.fn();
        const client = new LogDuckClient(opts(fetchMock, { baseUrl, throwOnError: true }));

        expect(client.validateConfiguration()).toBe(false);
        await expect(client.send({ type: 'ok' })).rejects.toMatchObject({ status: 400 });
        expect(fetchMock).not.toHaveBeenCalled();
      }
    );

    it.each(['http://localhost:8080', 'http://127.0.0.1:5001/', 'http://[::1]:5001', 'https://logduck.example.com'])(
      'accepts baseUrl %s',
      async (baseUrl) => {
        const fetchMock = vi.fn().mockResolvedValue(accepted());
        const client = new LogDuckClient(opts(fetchMock, { baseUrl }));

        expect(client.validateConfiguration()).toBe(true);
        expect(await client.send({ type: 'ok' })).toMatchObject({ success: true });
      }
    );

    it('trims whitespace around the API key', async () => {
      const fetchMock = vi.fn().mockResolvedValue(accepted());
      const client = new LogDuckClient(opts(fetchMock, { apiKey: '  ld_test_key\n' }));

      expect(client.validateConfiguration()).toBe(true);
      await client.send({ type: 'ok' });
      expect(fetchMock.mock.calls[0]![1].headers['X-API-Key']).toBe('ld_test_key');
    });

    it.each(['ld_abc\ndef', 'ld_abc\tdef', 'ld_abc\u007fdef', '   '])(
      'fails an invalid API key locally, without retrying and without logging it',
      async (apiKey) => {
        const fetchMock = vi.fn();
        const warn = vi.fn();
        const client = new LogDuckClient(opts(fetchMock, { apiKey, logger: { warn } }));

        expect(client.validateConfiguration()).toBe(false);
        expect(await client.send({ type: 'ok' })).toBeNull();
        await expect(
          new LogDuckClient(opts(fetchMock, { apiKey, logger: { warn }, throwOnError: true })).send({ type: 'ok' })
        ).rejects.toMatchObject({ status: 400 });
        expect(fetchMock).not.toHaveBeenCalled();
        const logged = JSON.stringify(warn.mock.calls.map((call) => call.map(String)));
        if (apiKey.trim()) expect(logged).not.toContain('ld_abc');
      }
    );

    it('flags an API key without the ld_ prefix', () => {
      const client = new LogDuckClient(opts(vi.fn(), { apiKey: 'oops' }));

      expect(client.validateConfiguration()).toBe(false);
    });

    it('accepts a well-formed configuration', () => {
      expect(new LogDuckClient(opts(vi.fn())).validateConfiguration()).toBe(true);
    });
  });

  describe('failure handling', () => {
    it('returns null instead of throwing by default', async () => {
      // A logging SDK must not take down the code it was meant to observe.
      const fetchMock = vi.fn().mockResolvedValue(new Response('nope', { status: 401 }));
      const client = new LogDuckClient(opts(fetchMock));

      expect(await client.send({ type: 'user.signup' })).toBeNull();
    });

    it('throws when throwOnError is set', async () => {
      const fetchMock = vi.fn().mockResolvedValue(new Response('nope', { status: 401 }));
      const client = new LogDuckClient(opts(fetchMock, { throwOnError: true }));

      await expect(client.send({ type: 'user.signup' })).rejects.toThrow(LogDuckError);
    });

    it('does not retry a 4xx', async () => {
      // A validation error will fail identically the second time; retrying it
      // only doubles the load.
      const fetchMock = vi.fn().mockResolvedValue(new Response('bad', { status: 400 }));
      const client = new LogDuckClient(opts(fetchMock));

      await client.send({ type: 'user.signup' });

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('does not retry a 3xx', async () => {
      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 304 }));
      const client = new LogDuckClient(opts(fetchMock, { throwOnError: true }));

      await expect(client.send({ type: 'user.signup' })).rejects.toMatchObject({ status: 304 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['Node (the 3xx itself)', () => new Response(null, { status: 307 }), 307],
      ['a browser (an opaque response)', () => ({ ok: false, status: 0, type: 'opaqueredirect', headers: new Headers(), text: async (): Promise<string> => '' }), undefined],
    ])('reports a redirect instead of following it: %s', async (_name, response, status) => {
      const fetchMock = vi.fn().mockImplementation(async () => response());
      const client = new LogDuckClient(opts(fetchMock, { throwOnError: true }));

      await expect(client.send({ type: 'user.signup' })).rejects.toMatchObject({
        status,
        message: 'Request was redirected; check baseUrl',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect((fetchMock.mock.calls[0]![1] as RequestInit).redirect).toBe('manual');
    });

    it('fails a 2xx whose body is not a JSON object, with a warning', async () => {
      const fetchMock = vi.fn().mockResolvedValue(new Response('null', { status: 200 }));
      const warn = vi.fn();
      const client = new LogDuckClient(opts(fetchMock, { logger: { warn } }));

      expect(await client.send({ type: 'user.signup' })).toBeNull();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not parse response'), expect.any(LogDuckError));
    });

    it('retries a 5xx once and succeeds', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response('boom', { status: 503 }))
        .mockResolvedValueOnce(accepted());
      const client = new LogDuckClient(opts(fetchMock));

      const promise = client.send({ type: 'user.signup' });
      await vi.advanceTimersByTimeAsync(1000);

      expect(await promise).toMatchObject({ success: true, eventId: 'evt_1' });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('retries a network failure once', async () => {
      const fetchMock = vi
        .fn()
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockResolvedValueOnce(accepted());
      const client = new LogDuckClient(opts(fetchMock));

      const promise = client.send({ type: 'user.signup' });
      await vi.advanceTimersByTimeAsync(1000);

      expect(await promise).toMatchObject({ success: true });
    });

    it('reuses the same Idempotency-Key across a retry', async () => {
      // This is what makes retrying safe: the server deduplicates on the key,
      // so a retry after a timeout cannot double-post the event.
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response('boom', { status: 503 }))
        .mockResolvedValueOnce(accepted());
      const client = new LogDuckClient(opts(fetchMock));

      const promise = client.send({ type: 'user.signup' });
      await vi.advanceTimersByTimeAsync(1000);
      await promise;

      const first = fetchMock.mock.calls[0]![1].headers['Idempotency-Key'];
      const second = fetchMock.mock.calls[1]![1].headers['Idempotency-Key'];
      expect(second).toBe(first);
    });

    it('sends exactly once when retries are disabled', async () => {
      const fetchMock = vi.fn().mockResolvedValue(new Response('boom', { status: 503 }));
      const client = new LogDuckClient(opts(fetchMock, { retryEnabled: false }));

      expect(await client.send({ type: 'user.signup' })).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('rate limits', () => {
    it('waits for Retry-After and retries when it is within the cap', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(rateLimited('2'))
        .mockResolvedValueOnce(accepted());
      const client = new LogDuckClient(opts(fetchMock));

      const promise = client.send({ type: 'user.signup' });
      await vi.advanceTimersByTimeAsync(2000);

      expect(await promise).toMatchObject({ success: true });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('gives up immediately when Retry-After exceeds maxRetryDelay', async () => {
      // The server rate-limits in one-minute windows, so Retry-After can be
      // 60s. Blocking a caller that long is worse than dropping the event.
      const fetchMock = vi.fn().mockResolvedValue(rateLimited('45'));
      const client = new LogDuckClient(opts(fetchMock, { throwOnError: true }));

      await expect(client.send({ type: 'user.signup' })).rejects.toMatchObject({
        status: 429,
        retryAfterMs: 45_000,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('surfaces retryAfterMs so the caller can queue the event', async () => {
      const fetchMock = vi.fn().mockResolvedValue(rateLimited('30'));
      const client = new LogDuckClient(opts(fetchMock, { throwOnError: true }));

      const error = await client.send({ type: 'user.signup' }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LogDuckError);
      expect((error as LogDuckError).retryAfterMs).toBe(30_000);
    });

    it('assumes a full window when Retry-After is missing', async () => {
      // Retrying immediately would add load to a server that just asked us to
      // back off, so the unparseable case must not round down to zero.
      const fetchMock = vi.fn().mockResolvedValue(rateLimited());
      const client = new LogDuckClient(opts(fetchMock, { throwOnError: true }));

      await expect(client.send({ type: 'user.signup' })).rejects.toMatchObject({
        retryAfterMs: 60_000,
      });
    });

    it('understands an HTTP-date Retry-After', async () => {
      // The spec allows either delta-seconds or an HTTP-date; treating the
      // date form as unparseable would round the wait down to the 60s
      // fallback and drop events that were only seconds from being sendable.
      // 45s is past the cap, so this asserts the parse without waiting.
      vi.setSystemTime(new Date('2026-08-02T09:00:00.000Z'));
      const fetchMock = vi.fn().mockResolvedValue(rateLimited('Sun, 02 Aug 2026 09:00:45 GMT'));
      const client = new LogDuckClient(opts(fetchMock, { throwOnError: true }));

      await expect(client.send({ type: 'user.signup' })).rejects.toMatchObject({
        retryAfterMs: 45_000,
      });
    });
  });

  describe('the server error body', () => {
    function serverError(status: number, code: string, message: string, extra: { headers?: Record<string, string>; details?: unknown } = {}) {
      return new Response(JSON.stringify({ error: { code, message, ...(extra.details ? { details: extra.details } : {}) } }), {
        status,
        headers: { 'Content-Type': 'application/json', ...extra.headers },
      });
    }

    it('fails a monthly cap at once: no retry, no wait, a clear message, the code, and Retry-After passed through', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        serverError(429, 'EVENT_CAP_EXCEEDED', 'Monthly event limit reached', {
          headers: { 'Retry-After': '86400' },
          details: { resetsAt: '2027-01-01T00:00:00.000Z' },
        })
      );
      const client = new LogDuckClient(opts(fetchMock, { throwOnError: true }));

      const error = (await client.send({ type: 'user.signup' }).catch((e: unknown) => e)) as LogDuckError;

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(error).toBeInstanceOf(LogDuckError);
      expect(error.status).toBe(429);
      expect(error.code).toBe('EVENT_CAP_EXCEEDED');
      expect(error.retryAfterMs).toBe(86_400_000);
      expect(error.message).toBe('Monthly event cap reached for this project; resets at 2027-01-01T00:00:00.000Z');
    });

    it('leaves retryAfterMs unset on a monthly cap without Retry-After, rather than guessing a minute', async () => {
      // A short Retry-After within maxRetryDelay must not be waited for either.
      const fetchMock = vi.fn().mockResolvedValue(serverError(429, 'EVENT_CAP_EXCEEDED', 'Monthly event limit reached'));
      const client = new LogDuckClient(opts(fetchMock, { throwOnError: true }));

      const error = (await client.send({ type: 'user.signup' }).catch((e: unknown) => e)) as LogDuckError;

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(error.code).toBe('EVENT_CAP_EXCEEDED');
      expect(error.retryAfterMs).toBeUndefined();
    });

    it('never retries a monthly cap even when Retry-After fits inside maxRetryDelay', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        serverError(429, 'EVENT_CAP_EXCEEDED', 'cap', { headers: { 'Retry-After': '1' } })
      );
      const client = new LogDuckClient(opts(fetchMock));

      expect(await client.send({ type: 'user.signup' })).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("uses the server's message and code when the body has them", async () => {
      const fetchMock = vi.fn().mockResolvedValue(serverError(400, 'VALIDATION_ERROR', 'type: Invalid event type'));
      const client = new LogDuckClient(opts(fetchMock, { throwOnError: true }));

      await expect(client.send({ type: 'user.signup' })).rejects.toMatchObject({
        status: 400,
        code: 'VALIDATION_ERROR',
        message: 'type: Invalid event type',
      });
    });

    it.each([
      [400, 'Validation error'],
      [401, 'API key missing, invalid, expired or revoked'],
      [403, 'Refused: the project or environment is archived, or this key does not allow this origin'],
      [413, 'Payload too large'],
    ])('falls back to a default message for a %i without a JSON body', async (status, message) => {
      const fetchMock = vi.fn().mockResolvedValue(new Response('<html>proxy</html>', { status }));
      const client = new LogDuckClient(opts(fetchMock, { throwOnError: true }));

      const error = (await client.send({ type: 'user.signup' }).catch((e: unknown) => e)) as LogDuckError;
      expect(error.message).toBe(message);
      expect(error.code).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('never throws by default', () => {
    it('refuses data over 56 KiB as compact JSON without touching the network', async () => {
      const fetchMock = vi.fn();
      const client = new LogDuckClient(opts(fetchMock));

      // {"s":"..."} is 8 bytes of framing, so this is one byte over.
      expect(await client.send({ type: 'ok', data: { s: 'a'.repeat(57_344 - 8 + 1) } })).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('counts data in UTF-8 bytes, not characters', async () => {
      const fetchMock = vi.fn().mockResolvedValue(accepted());
      const client = new LogDuckClient(opts(fetchMock, { throwOnError: true }));

      // 20,000 three-byte characters: 60,000 bytes, under 57,344 characters but over the byte cap.
      await expect(client.send({ type: 'ok', data: { s: '\u20ac'.repeat(20_000) } })).rejects.toThrow(/data exceeds 57344 bytes/);
      await expect(client.send({ type: 'ok', data: { s: 'a'.repeat(57_344 - 8) } })).resolves.toMatchObject({ success: true });
    });

    it.each([
      ['circular data', () => {
        const data: Record<string, unknown> = {};
        data.self = data;
        return { type: 'ok', data };
      }],
      ['a BigInt in data', () => ({ type: 'ok', data: { n: 10n } })],
      ['an invalid Date', () => ({ type: 'ok', time: new Date('nope') })],
      ['a type that is not a string', () => ({ type: 42 })],
      ['a subject that is not a string', () => ({ type: 'ok', subject: { id: 1 } })],
      ['no event at all', () => undefined],
    ])('resolves to null for %s', async (_label, make) => {
      const fetchMock = vi.fn();
      const warn = vi.fn();
      const client = new LogDuckClient(opts(fetchMock, { logger: { warn } }));

      expect(await client.send(make() as never)).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalled();
    });

    it('throws a LogDuckError for the same problems when throwOnError is on', async () => {
      const data: Record<string, unknown> = {};
      data.self = data;
      const client = new LogDuckClient(opts(vi.fn(), { throwOnError: true }));

      await expect(client.send({ type: 'ok', data })).rejects.toThrow(LogDuckError);
    });
  });

  describe('timeouts and cancellation', () => {
    it('times out a response whose body never arrives, and retries it', async () => {
      const stalled = (init: RequestInit) =>
        new Response(
          new ReadableStream({
            start(controller) {
              init.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
            },
          }),
          { status: 200 }
        );
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(async (_url: string, init: RequestInit) => stalled(init))
        .mockResolvedValueOnce(accepted());
      const client = new LogDuckClient(opts(fetchMock, { timeoutMs: 5000 }));

      const promise = client.send({ type: 'user.signup' });
      await vi.advanceTimersByTimeAsync(5000 + 1000);

      expect(await promise).toMatchObject({ success: true });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('rejects with the abort reason when the caller aborts, even with throwOnError off, and does not retry', async () => {
      const controller = new AbortController();
      const fetchMock = vi.fn().mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason)))
      );
      const warn = vi.fn();
      const client = new LogDuckClient(opts(fetchMock, { logger: { warn } }));

      const promise = client.send({ type: 'user.signup' }, { signal: controller.signal });
      controller.abort();

      await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
      await vi.advanceTimersByTimeAsync(5000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    });

    it('cancels the wait before a retry', async () => {
      const controller = new AbortController();
      const fetchMock = vi.fn().mockResolvedValue(new Response('boom', { status: 503 }));
      const client = new LogDuckClient(opts(fetchMock));

      const promise = client.send({ type: 'user.signup' }, { signal: controller.signal });
      const settled = promise.catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(100);
      controller.abort(new Error('shutting down'));

      expect(await settled).toMatchObject({ message: 'shutting down' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('keeps a send inside timeout + maxRetryDelay: no retry whose wait would not fit', async () => {
      const hang = vi.fn().mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason)))
      );
      const client = new LogDuckClient(opts(hang, { timeoutMs: 300, maxRetryDelayMs: 100, throwOnError: true }));

      const settled = client.send({ type: 'user.signup' }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(300);

      // 300 ms gone and a 1 s wait would end past the 400 ms budget: no second attempt.
      expect(await settled).toMatchObject({ message: 'request timed out (after 1 attempt)' });
      expect(hang).toHaveBeenCalledTimes(1);
    });

    it('gives a second attempt only what is left of the budget, and reports running out as a timeout', async () => {
      const fetchMock = vi.fn().mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((resolve, reject) => {
            const timer = setTimeout(() => resolve(rateLimited('0.1')), 250);
            init.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(init.signal?.reason);
            });
          })
      );
      const client = new LogDuckClient(opts(fetchMock, { timeoutMs: 300, maxRetryDelayMs: 100, throwOnError: true }));

      const started = Date.now();
      const settled = client.send({ type: 'user.signup' }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1000);

      const error = (await settled) as LogDuckError;
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(error.message).toBe('request timed out (after 2 attempts)');
      expect(error.status).toBeUndefined();
      // 250 ms, a 100 ms wait, then the 50 ms left: 400 ms, not 250 + 100 + 300.
      expect(Date.now() - started).toBeLessThanOrEqual(1000);
      const second = fetchMock.mock.calls[1]![1] as RequestInit;
      expect(second.signal?.aborted).toBe(true);
    });

    it('bounds an attempt even when the fetch ignores its signal', async () => {
      const deaf = vi.fn().mockImplementation(() => new Promise(() => {}));
      const client = new LogDuckClient(opts(deaf, { timeoutMs: 300, maxRetryDelayMs: 100, throwOnError: true }));

      const settled = client.send({ type: 'user.signup' }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(300);

      expect(await settled).toMatchObject({ message: 'request timed out (after 1 attempt)' });
    });

    it('never blocks longer than 40 s with the defaults, even when both attempts hang', async () => {
      const hang = vi.fn().mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason)))
      );
      const client = new LogDuckClient(opts(hang));
      let done = false;
      const promise = client.send({ type: 'user.signup' }).then((r) => {
        done = true;
        return r;
      });

      await vi.advanceTimersByTimeAsync(39_999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await promise).toBeNull();
      expect(hang).toHaveBeenCalledTimes(2);
    });

    it.each([Infinity, 2 ** 31, 0])('treats timeoutMs %s as no timeout rather than an immediate one', async (timeoutMs) => {
      // Real timers: a real setTimeout clamps Infinity and anything over 2^31-1 to 1 ms.
      vi.useRealTimers();
      const fetchMock = vi.fn().mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((resolve, reject) => {
            const timer = setTimeout(() => resolve(accepted()), 20);
            init.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(init.signal?.reason);
            });
          })
      );
      const warn = vi.fn();
      const client = new LogDuckClient(opts(fetchMock, { timeoutMs, logger: { warn }, retryEnabled: false }));

      expect(await client.send({ type: 'user.signup' })).toMatchObject({ success: true });
      expect(warn).not.toHaveBeenCalled();
    });

    it('does not send at all with an already-aborted signal', async () => {
      const fetchMock = vi.fn();
      const client = new LogDuckClient(opts(fetchMock));

      await expect(client.send({ type: 'ok' }, { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it('treats null in an optional field as left out', async () => {
    const fetchMock = vi.fn().mockResolvedValue(accepted());
    const client = new LogDuckClient(opts(fetchMock as never, { userId: 'user_1' }));
    const nothing = null as never;
    const result = await client.send({
      type: 'a.b', subject: nothing, sessionId: nothing, message: nothing, time: nothing, data: nothing, emoji: nothing,
      userId: nothing, userIp: nothing, userCountry: nothing, userRegion: nothing, userCity: nothing,
      userLatitude: nothing, userLongitude: nothing,
    });
    expect(result).not.toBeNull();
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ type: 'a.b', source: 'test-suite', userid: 'user_1' });
  });

  it('reports data it cannot serialise as a 400, so nobody retries it', async () => {
    const client = new LogDuckClient(opts(vi.fn() as never, { throwOnError: true }));
    await expect(client.send({ type: 'a.b', data: { big: 1n } })).rejects.toMatchObject({ status: 400 });
  });

  it('refuses a key that is not printable ASCII without sending it', async () => {
    const fetchMock = vi.fn();
    const client = new LogDuckClient(opts(fetchMock as never, { apiKey: 'ld_æ', throwOnError: true }));
    expect(client.validateConfiguration()).toBe(false);
    await expect(client.send({ type: 'a.b' })).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("leaves a browser's own User-Agent alone, and sets one elsewhere", async () => {
    const agents: (string | undefined)[] = [];
    for (const userAgent of ['Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15', 'Node.js/22', undefined]) {
      vi.stubGlobal('navigator', { userAgent });
      const fetchMock = vi.fn().mockResolvedValue(accepted());
      await new LogDuckClient(opts(fetchMock as never)).send({ type: 'a.b' });
      agents.push(fetchMock.mock.calls[0]![1].headers['User-Agent']);
    }
    vi.unstubAllGlobals();
    expect(agents).toEqual([undefined, expect.stringContaining('LogDuck-JS/'), expect.stringContaining('LogDuck-JS/')]);
  });
});
