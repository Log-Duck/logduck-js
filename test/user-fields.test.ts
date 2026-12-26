import { describe, expect, it, vi } from 'vitest';
import { LogDuckClient, LogDuckError, type LogDuckEvent } from '../src/index.js';

/** The event type check, the user id and its default, and where the end user is. */

function setup(userId?: string) {
  const fetchMock = vi.fn().mockImplementation(async () => new Response('{"success":true,"eventId":"e1"}', { status: 200 }));
  const client = new LogDuckClient({
    apiKey: 'ld_test_key', source: 'test-suite', throwOnError: true, logger: { warn: () => {} }, fetch: fetchMock, userId,
  });
  const bodies = (): Record<string, unknown>[] => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
  return { client, fetchMock, bodies };
}

async function sent(event: Partial<LogDuckEvent>, userId?: string) {
  const { client, bodies } = setup(userId);
  await client.send({ type: 'order.placed', ...event });
  return bodies()[0]!;
}

async function refusal(event: Record<string, unknown>, userId?: string): Promise<string> {
  const { client, fetchMock } = setup(userId);
  const error = await client.send({ type: 'order.placed', ...event } as LogDuckEvent).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(LogDuckError);
  expect(error).toMatchObject({ status: 400, code: undefined });
  expect(fetchMock).not.toHaveBeenCalled();
  return (error as LogDuckError).message;
}

describe('the event type', () => {
  it.each(['order-placed', 'order placed', '2fa.enabled', '.order', '_order', 'ordre.fullført', 'order.placed\n', ' order.placed'])(
    'refuses %j, as the server would',
    async (type) => expect(await refusal({ type })).toContain('must start with a letter')
  );

  it.each(['order.placed', 'Order.Placed', 'a', 'user_signup.v2'])('sends %j as written', async (type) =>
    expect((await sent({ type })).type).toBe(type)
  );
});

describe('the user id', () => {
  it.each([
    [undefined, 'default', 'default'],
    ['event', 'default', 'event'],
    ['event', undefined, 'event'],
    ['', 'default', undefined],
    [undefined, '', undefined],
  ])('event %j with default %j sends %j', async (own, fallback, expected) =>
    expect((await sent({ userId: own }, fallback)).userid).toBe(expected)
  );

  it('follows setUserId and clearUserId from the next send', async () => {
    const { client, bodies } = setup();
    client.setUserId('user_42');
    await client.send({ type: 'order.placed' });
    client.clearUserId();
    await client.send({ type: 'order.placed' });
    client.setUserId('user_43');
    await client.send({ type: 'order.placed' });
    expect(bodies().map((b) => b.userid)).toEqual(['user_42', undefined, 'user_43']);
  });

  it('is at most 128 characters, whichever is sent', async () => {
    const tooLong = 'x'.repeat(129);
    expect(await refusal({ userId: tooLong })).toBe('userId exceeds 128 characters');
    expect(await refusal({}, tooLong)).toBe('default userId exceeds 128 characters');
    await sent({ userId: 'x'.repeat(128) }, tooLong);
    expect(setup(tooLong).client.validateConfiguration()).toBe(false);
    expect(setup('user_42').client.validateConfiguration()).toBe(true);
  });
});

describe('where the end user is', () => {
  it('sends every field under its wire name, coordinates rounded to strings', async () => {
    const body = await sent({
      userId: 'user_42', userIp: '203.0.113.7', userCountry: 'NO', userRegion: 'Vestland', userCity: 'Bergen',
      userLatitude: 60.39205, userLongitude: -5.3221,
    });
    expect(body).toEqual({
      type: 'order.placed', source: 'test-suite', userid: 'user_42', userip: '203.0.113.7', usercountry: 'NO',
      userregion: 'Vestland', usercity: 'Bergen', userlat: '60.39', userlon: '-5.32',
    });
  });

  it('sends nothing that is not set', async () => {
    expect(await sent({})).toEqual({ type: 'order.placed', source: 'test-suite' });
  });

  it.each(['NOR', 'N', '', 'N0', 'ÅL', 'NO\n', 47])('refuses the country %j', async (userCountry) =>
    expect(await refusal({ userCountry })).toMatch(/^userCountry must be/)
  );

  it.each(['', '  ', '\u200B\u2060'])('refuses the blank name %j', async (blank) => {
    expect(await refusal({ userCountry: 'NO', userRegion: blank })).toMatch(/^userRegion must not be blank/);
    expect(await refusal({ userCountry: 'NO', userCity: blank })).toMatch(/^userCity must not be blank/);
  });

  it('refuses a blank IP', async () => expect(await refusal({ userIp: ' ' })).toMatch(/^userIp must not be blank/));

  it('measures a place name after trimming it', async () => {
    const hundred = 'x'.repeat(100);
    await sent({ userCountry: 'NO', userCity: ` ${hundred} ` });
    expect(await refusal({ userCountry: 'NO', userCity: `${hundred}x` })).toBe('userCity exceeds 100 characters');
  });

  it('needs a country with a region or city', async () => {
    expect(await refusal({ userCity: 'Bergen' })).toBe('userCountry is required with userCity');
    expect(await refusal({ userRegion: 'Vestland' })).toBe('userCountry is required with userRegion');
  });

  it.each([
    [60.39, undefined, 'must be set together'],
    [undefined, 5.32, 'must be set together'],
    [90.001, 5.32, 'userLatitude must be'],
    [NaN, 5.32, 'userLatitude must be'],
    [60.39, -180.001, 'userLongitude must be'],
    [60.39, Infinity, 'userLongitude must be'],
    ['60.39', 5.32, 'userLatitude must be'],
  ])('refuses the position %j, %j', async (userLatitude, userLongitude, message) =>
    expect(await refusal({ userLatitude, userLongitude })).toContain(message)
  );

  it('accepts the poles and the date line', async () =>
    expect(await sent({ userLatitude: -90, userLongitude: 180 })).toMatchObject({ userlat: '-90.00', userlon: '180.00' }));
});
