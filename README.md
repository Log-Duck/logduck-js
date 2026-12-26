# LogDuck JavaScript SDK

Official JavaScript and TypeScript SDK for [LogDuck](https://logduck.com) — send
events from your app and get notified about the ones that matter.

Tested on Node 22, 24 and 26 and in the browser. It uses only `fetch`, so Deno,
Bun and Cloudflare Workers should work too, but they are not tested. No runtime
dependencies.

> **Beta.** The API may still change: until 1.1.0, a new minor version may contain
> breaking changes. The [changelog](https://github.com/Log-Duck/logduck-js/blob/main/CHANGELOG.md) lists them.

In a browser, use a **client key** created in the dashboard with your site's
origins listed. A server key sent from a web page is refused with a 403.

```bash
npm install logduck
```

**This is the TypeScript SDK.** The source is TypeScript and the package ships
its own type declarations, so there is no separate `@types/logduck` to install.
Both ESM and CommonJS builds are included.

## Quick start

Two settings are required: your API key, and a `source` naming the app sending
the event.

```ts
import { LogDuckClient } from 'logduck';

const logduck = new LogDuckClient({
  apiKey: process.env.LOGDUCK_API_KEY!,
  source: 'checkout-api',
});

await logduck.send({ type: 'order.placed' });
```

That is the whole minimal setup. Create an API key in your project settings —
see [Authentication](https://logduck.com/docs#authentication).

## Every option

Only `apiKey` and `source` are required. The values below are the defaults you
get by omitting each one.

```ts
import { LogDuckClient } from 'logduck';

const logduck = new LogDuckClient({
  apiKey: process.env.LOGDUCK_API_KEY!,   // required — your key, starts with `ld_`
  source: 'checkout-api',                 // required — which app sent this, max 200 chars
  userId: undefined,                      // optional — user id for events without one, see The end user
  throwOnError: false,                    // optional, default false — true throws instead of returning null
  retryEnabled: true,                     // optional, default true  — retry once on 5xx, network errors and 429
  maxRetryDelayMs: 10_000,                // optional, default 10000 — longest wait before a 429 retry
  timeoutMs: 30_000,                      // optional, default 30000 — per attempt, response body included; Infinity = none
  baseUrl: 'https://api.logduck.com',     // optional — https only (http for localhost); for a self-hosted deployment
  logger: console,                        // optional, default console — anything with a .warn() method
  fetch: globalThis.fetch,                // optional — inject a fetch implementation, mainly for tests
});

await logduck.send({
  type: 'order.placed',                   // required — max 100 chars, naming rule below
  subject: 'order_9127',                  // optional — what it happened to, max 500 chars
  sessionId: 'sess_8f21c',                // optional — groups related events, max 256 chars
  message: 'Order placed on the Pro plan', // optional — the push notification body, max 500 chars
  time: new Date(),                       // optional — defaults to when the server received it
  data: { total: 4999, currency: 'NOK' }, // optional — any JSON-serialisable object, max 56 KiB as JSON
  emoji: '🛒',                             // optional — shown next to the event, max 32 chars
  userId: 'user_42',                      // optional — who did it, max 128 chars; more under The end user
}, {
  signal: AbortSignal.timeout(5_000),     // optional — cancels the send, retries included
});
```

Lengths are counted in UTF-16 code units, as the server counts them. `data` is
measured as compact UTF-8 JSON, and anything over 57,344 bytes is refused
before it is sent. So is an event whose `data` holds a cycle or a `BigInt`; `NaN`
and infinities arrive as `null`. Send an integer above 2^53 as a string, since a
JavaScript number cannot hold it exactly. An optional field set to `null` is left
out.

The server answers 400 to an empty field name in `data`, one that starts and ends
with two underscores, more than 20 levels, and field names of over 1,300 bytes
together.

One client per process is enough — it holds no connection state.

**`message` is what a push notification shows.** Without it the body falls back
to listing the first few `data` keys, which reads like `total: 4999, currency:
NOK` rather than "Order placed on the Pro plan".

**Wire names.** The event is a CloudEvents 1.0 document, and a CloudEvents
extension attribute name must be lowercase alphanumeric — so `sessionId` goes
out as `sessionid`. The SDK maps it for you; you only need this when comparing
against the raw HTTP API.

**Naming `type`:** letters, digits, `_` and `.`, starting with a letter. So
`order.placed` and `user.signup_completed` are fine; `order-placed` is refused
before it is sent. The server lowercases the type. Dots are the conventional
separator.

## The end user

An event can say who acted and where they are:

```ts
await logduck.send({
  type: 'order.placed',
  subject: 'order_9127',    // what it happened to
  userId: 'user_42',        // who did it
  userIp: '203.0.113.7',    // where they are; only from a server
});
```

**`userId`** is your own id for the person. Use an opaque id, not an email address. In a page or app with one signed-in user, set the default instead, with the `userId` option or `logduck.setUserId('user_42')` at sign-in and `logduck.clearUserId()` at sign-out. It applies to every event that sets none of its own; an empty `userId` on an event sends no user id. Leave the default unset on a server that handles several users. It is separate from `identify` on the usage client.

**Where the user is.** An event from your server is otherwise placed where the server is. Send one of these:

- `userIp`: the user's address, for example the first address in `X-Forwarded-For`, without a port. LogDuck looks up the location and does not store the address. It is personal data, so your privacy notice should say that you send it. Leave it out in a browser or an app, where LogDuck already sees the address.
- `userCountry` (two-letter code), with `userRegion` and `userCity` by name. Add the region when the city's name is not unique in its country.
- `userLatitude` and `userLongitude`, together. They are rounded to 2 decimals, about 1 km, before they are sent.

If you set any of the last two, `userIp` is ignored.

## Errors

By default `send` **never throws**. It returns `null` and logs a warning — a
logging SDK that throws can take down the code it was only meant to observe.
That covers invalid input too, such as circular `data`. The one exception is
your own `signal`: aborting it rejects with the signal's reason (an
`AbortError`), because you asked for it.

```ts
const result = await logduck.send({ type: 'order.placed' });

if (result === null) {
  // The event did not reach LogDuck. A warning has already been logged.
}
```

Set `throwOnError: true` to get a `LogDuckError` instead. Note that
`try`/`catch` only catches anything when that option is on — with the default,
the `catch` below would never run:

```ts
import { LogDuckClient, LogDuckError, type LogDuckEvent } from 'logduck';

const logduck = new LogDuckClient({
  apiKey: process.env.LOGDUCK_API_KEY!,
  source: 'checkout-api',
  throwOnError: true,          // required, or the catch below never fires
});

// Your own queue — the SDK does not provide one.
const retryQueue: Array<{ event: LogDuckEvent; notBefore: number }> = [];

const event: LogDuckEvent = { type: 'order.placed', subject: 'order_9127' };

try {
  await logduck.send(event);
} catch (error) {
  if (error instanceof LogDuckError && error.code === 'EVENT_CAP_EXCEEDED') {
    // The project's monthly event cap. Nothing gets through until the cycle resets.
  } else if (error instanceof LogDuckError && error.retryAfterMs !== undefined) {
    // Rate limited for longer than the client will wait — queue it rather than lose it.
    retryQueue.push({ event, notBefore: Date.now() + error.retryAfterMs });
  }
}
```

`LogDuckError` carries `status`, `code` (the server's error code, when the
response had one), `body`, `retryAfterMs` and `cause`. Its message is the
server's own for a 4xx that has one; a 429 adds how long to wait.

| Status | `code` | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | The event was refused, e.g. a `type` with a hyphen |
| 401 | `AUTHENTICATION_ERROR` | API key missing, invalid, expired or revoked |
| 403 | `AUTHORIZATION_ERROR` | The project or environment is archived, or the key does not allow this origin |
| 413 | `PAYLOAD_TOO_LARGE` | The request body is over 64 KiB |
| 429 | `RATE_LIMIT_ERROR` | Too many events this minute; `retryAfterMs` says when to try again |
| 429 | `EVENT_CAP_EXCEEDED` | The project's monthly event cap is reached. Never retried; `retryAfterMs` is the time to the reset when the server knows it, otherwise unset |

## Retries and rate limits

### The SDK sets `Idempotency-Key` for you

Every call generates an `Idempotency-Key` header, and reuses the **same** key on
the retry. The server deduplicates on it, so an event that timed out and got
retried is recorded once rather than twice.

You never set this header yourself. It is the main thing the SDK does for you
that raw HTTP does not — the endpoint *requires* the header (16–36 characters of
`[A-Za-z0-9_-]`) and rejects requests without one.

### What gets retried

| Response | Behaviour |
|---|---|
| 5xx, network failure, timeout | retried once after 1 second, if that fits in the budget below |
| 429 rate limit | retried once after the server's `Retry-After`, but only if that fits inside `maxRetryDelayMs` |
| 429 `EVENT_CAP_EXCEEDED` | never retried — nothing clears it before the billing cycle resets |
| Any other 4xx, or a 3xx | never retried — it will fail identically the second time |

A send never blocks longer than `timeoutMs + maxRetryDelayMs` (40 s by
default). The second attempt gets only what is left of that budget, and a retry
whose wait would not end inside it is not made; running out is reported as a
timeout.

The server rate-limits each API key in fixed one-minute windows, so `Retry-After`
can be as much as 60 seconds. Blocking your caller that long is rarely
acceptable, so beyond `maxRetryDelayMs` the client gives up immediately and puts
the remaining wait on `error.retryAfterMs`, letting you queue the event instead
of losing it.

## What the server adds

Every event comes back with more on it than you sent. LogDuck resolves the
request itself and stores the result as flat fields you cannot set — an event
can never claim an origin that is not its own.

What depends on the key. A **server** key keeps the address and the User-Agent.
A **client** key (one held by an app or page on someone's device) keeps
neither: the address is used for the location lookup and discarded, and the
User-Agent is reduced to coarse buckets.

| Field | Key | |
|---|---|---|
| `requestip`, `requestagent` | server | The address and User-Agent the request came from |
| `requestdevice`, `requestbrowser` | client | Device class and browser family, from the User-Agent |
| `requestuaversion` | client | Version of the classifier that produced those two |
| `sourcetype` | both | `server` or `client`, once the key's type has been set |

Every event, whatever the key:

| Field | |
|---|---|
| `requestcountry`, `requestcontinent` | ISO 3166-1 alpha-2, and one of `AF`/`AN`/`AS`/`EU`/`NA`/`OC`/`SA` |
| `requestregion` | First-level subdivision — state, province or region — by name |
| `requestcity`, `requestcityid` | City name, and its GeoNames id, which tells Portland, Oregon from Portland, Maine |
| `requestlat`, `requestlon` | The city's approximate centre, as decimal-degree strings |
| `requesttimezone` | IANA name, e.g. `Europe/Brussels` |

A country resolves for nearly every routable address; a city for rather fewer.
Region and city are independent, so an address can resolve to one without the
other — do not guard one on the other. The last four are present **only**
alongside a city, and absent rather than guessed: the database answers them for
a country-only lookup too, from the country's centroid, which for anywhere
larger than a small country is wrong for most of the people in it.

These locate a city, not a device — the underlying accuracy radius is typically
5–200 km. If you need finer, resolve it yourself and put it in the event's data.

## Site usage: page views (`logduck/usage`)

A second, separate entry point counts how people move through a site — page
views, time on page, 404s, site searches — into the **Site** tab of your
project. It is not the events client: a page view never triggers a push or a
webhook, is billed against its own allowance, and is **anonymous by design**.
Nothing is stored on the visitor's device (no cookie, no local storage, no
fingerprint), so no consent banner is needed for it. The server keeps a
country and a city from the address and a device class and browser family from
the user agent, and discards both.

```ts
import { createUsage } from 'logduck/usage';

const usage = createUsage({ key: 'ld_...' });   // a client key, with your origins listed
```

That records a `page.view` now and on every `pushState`, `replaceState` and
`popstate` that changes the path or query, and a `page.leave` (time on page,
scroll depth) when the tab is hidden or `usage.stop()` is called. A navigation
is recorded on the task after the history call, so the title is the one your
router sets after navigating. One tracker runs per page: calling `createUsage`
again before `stop()` (a React StrictMode double effect, a hot reload) warns and
returns the one already running. Hits are batched and sent with `fetch`; a batch that meets a 5xx, a 429
or a network failure is kept and retried after a growing
backoff, or after `Retry-After` when that is longer, up to 200 hits in memory; past that the oldest are dropped, with one
warning. When the tab is hidden, what is queued goes
by `sendBeacon`, which survives navigation but cannot be retried, so hits can
still be lost when a page closes offline. Hash-only navigations (`#/route`) are
not tracked automatically.
Or as a script tag, with no bundler:

```html
<script async src="https://cdn.jsdelivr.net/npm/logduck@0.1/dist/usage.global.js" data-key="ld_..."></script>
```

Then `window.logduck?.search('ducks')`; the `?.` covers a click before the script
has loaded, or an ad blocker that stopped it. A content security policy needs
`https://cdn.jsdelivr.net` in `script-src` and `https://api.logduck.com` in
`connect-src`. The key is a **client key** created for
the site in the dashboard, with the site's origins listed: the key ships in the
page, and the origin list is what stops another site spending your allowance.
A server key is refused.

| Option / method | |
|---|---|
| `key` | Required: a client key, with the site's origins listed |
| `autoTrack: false` | For a router the SDK cannot see; call `usage.page({ path, referrer, title })` yourself. Each call ends the previous page (its `page.leave`), and hiding the tab ends the last one, exactly as with auto-tracking |
| `usage.notFound()` | The current page was a 404 |
| `usage.search(term)` | A site search. Stored only if the environment has search terms switched on; digit runs of six or more are masked on the server |
| `dimensions`, `usage.setDimensions({...})` | Up to ten lowercase keys describing the page — `dealer`, `section`, `variant` — never an identifier: keys the server reserves, like `email` or `user_id`, are dropped with a warning |
| `sampleRate: 8` | Send one hit in eight. A power of two up to 1,024, and the environment must allow it (off by default); sent hits carry the rate and the dashboard weights them back |
| `consent(true)` | The visitor agreed to be recognised across visits: a random visitor ID is minted and kept for thirteen months, in local storage or, when `cookieDomain` is set, in a first-party cookie (`.example.com` for one visitor across subdomains). It is not extended by later visits; once it expires the visitor is anonymous until `consent(true)` is called again. `consent(false)` deletes it, in every open tab and from hits not yet sent. Ignored under Global Privacy Control. Stored by the server only once your organization has switched identity collection on in Settings and declared its basis; until then it is stripped and counted |
| `host` | The hostname to report, when one key serves several. Defaults to `location.hostname` |
| `logger` | Anything with a `.warn()` method. Defaults to `console` |
| `baseUrl` | Override only for a self-hosted deployment; `https` only (`http` for localhost) |
| `usage.stop()` | Ends the current page (its `page.leave`), detaches the listeners and sends what is queued |
| `userId` | Your own ID for the signed-in user, when you know it as the tracker is created. Links every hit to them, from the first page view on, and marks it logged in. Needs no consent call and stores nothing on the device, so it works under a contract, legitimate-interest or public-task basis |
| `usage.identify(userId)` | The same for a sign-in that happens later |
| `usage.clearIdentity()` | Forgets the user ID, at sign-out |

Until `consent(true)` is called, nothing is stored on the visitor's device: no
cookie, no local or session storage, no persistent fingerprint. The one thing
read is the SDK's own visitor ID (`logduck_vid`), so a consent given on an
earlier visit is honoured; it is absent unless that consent was given. Page
views are joined into sessions on the server, under a key that changes every day
and never leaves it. The cookie banner, if your basis is consent, is yours; the
SDK shows none.
Without a `document` — server rendering, a worker — `createUsage` returns an
inert object and every call is a no-op. Paths, referrers and titles over the
server's limits are cut to fit (never through a surrogate pair), and time on page is capped at 24 hours. The
first refusal (a 4xx other than 429) of a session is warned once in the console, so a wrong key or an unlisted origin is visible
rather than silently counted as nothing. Ad blockers block the API host for
roughly a fifth to a third of visitors; a first-party collection domain is
planned.

## Using the API without the SDK

The SDK is a convenience, not a requirement — `POST /v1/events` is a plain JSON
endpoint over HTTPS, usable from any language or from `curl`:

```bash
curl -X POST https://api.logduck.com/v1/events \
  -H "X-API-Key: ld_your_key_here" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"type":"order.placed","source":"checkout-api","subject":"order_9127"}'
```

Full request and response reference:
**[logduck.com/docs#api-reference](https://logduck.com/docs#api-reference)**.

Going direct means you take on what the SDK handles: generating a valid
`Idempotency-Key` per event and reusing it across retries, honouring
`Retry-After` on a 429, and deciding which failures are worth retrying.

## Logging

Warnings go to `console` unless you pass something else with a `.warn()` method.
A failed send calls `warn(message, error)`, with the `LogDuckError` (status,
code, body) as the second argument. `winston` keeps it as passed; `pino` and
`bunyan` take the error object first and would treat it as a format argument
and drop it, so give them a small adapter:

```ts
import { LogDuckClient } from 'logduck';
import pino from 'pino';

const log = pino();
const logduck = new LogDuckClient({
  apiKey: process.env.LOGDUCK_API_KEY!,
  source: 'checkout-api',
  logger: { warn: (message, err) => (err ? log.warn({ err }, message) : log.warn(message)) },
});
```

## Development

```bash
npm install
npm test
npm run typecheck
npm run build
npm run check:exports   # the packed types, as each module resolution sees them
```

Changes are listed in [CHANGELOG.md](CHANGELOG.md).

Releases are published by CI. Run `npm version <patch|minor|major>` and push the
tag; `publish.yml` refuses the release if the tag and `package.json` disagree, or
if the version is already on npm.

## License

MIT
