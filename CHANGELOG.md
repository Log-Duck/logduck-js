# Changelog

All notable changes to this package. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package uses
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-23

The first beta. Until 1.1.0, a new minor version may contain breaking changes; this file lists them. The higher-numbered releases below came before it. They were pre-launch and are being retired from the registry, and their numbers can't be reused.

### Added
- `userId` on an event: the end user who acted, with the `userId` option, `setUserId()` and `clearUserId()` for the default on events that set none.
- `logduck/usage`: a `userId` option, so the first page view is linked to the user too, and `clearIdentity()` for sign-out.
- Where the end user is: `userIp`, `userCountry`, `userRegion`, `userCity`, `userLatitude` and `userLongitude`.
- `send(event, { signal })`: an `AbortSignal` cancels the send, including the wait before a retry. Aborting rejects with the signal's reason, even with `throwOnError` off.
- `LogDuckError.code`: the server's error code from the response body, e.g. `EVENT_CAP_EXCEEDED`.
- `npm run check:exports` (`@arethetypeswrong/cli`) in CI and before publishing.
- CI runs weekly as well as on pushes and pull requests, on `actions/setup-node` v7. A manual publish run refuses any ref that is not a `v*` tag matching `package.json`.

### Changed
- An event type the server would refuse, such as `order-placed`, is refused before it is sent.
- `logduck/usage` no longer sends a session id; the server never used it for a page.
- The monthly event cap (429 `EVENT_CAP_EXCEEDED`) is no longer reported as a 60-second rate limit. It is never retried or waited for, its message names the cap and its reset, and `retryAfterMs` is set only when the server sent `Retry-After`.
- Error messages are the server's own when the response carries one; defaults for 401, 403 and 413 are clearer.
- The timeout now covers reading the response body as well as the headers.
- A send never blocks longer than `timeoutMs + maxRetryDelayMs` (40 s by default): the second attempt gets what is left of that budget, and a retry whose wait would not fit is not made. Before, two hanging attempts took 61 s.
- `timeoutMs: Infinity` (or 0, or anything too long for a timer) means no timeout. Before, it failed every send at once.
- The API key is trimmed. An empty key, a key with a control character, or a `baseUrl` that is not an absolute https URL (http only for localhost) fails every send locally as a configuration error, instead of as a retried network failure; `validateConfiguration()` reports each.
- A request body over 64 KiB is refused before sending (413, `PAYLOAD_TOO_LARGE`).
- A redirect is neither followed nor retried, so the API key is never passed on to another address.
- `logduck/usage`: the key is trimmed. After a failure, `Retry-After` can lengthen the wait but never shorten it below the backoff: a zero, a past date or an over-long value resent in a loop before.
- `logduck/usage`: one tracker per page. A second `createUsage` before `stop()` warns and returns the running one.
- `logduck/usage`: the visitor ID in local storage expires after thirteen months, as the cookie does. An ID stored by an earlier version, which has no expiry, is kept and given thirteen months from the first visit after upgrading.
- `engines` is `>=22`, and CI tests Node 22, 24 and 26. Node 18 and 20 are past end of life.
- Dev tooling: vitest 5, jsdom 31, tsup 9, TypeScript 6.

### Fixed
- With `throwOnError` off, invalid input (circular or BigInt `data`, an invalid `Date`, non-string fields) no longer throws; it fails like any other send.
- `data` over 57,344 bytes of compact UTF-8 JSON is refused before sending, as the server would refuse it.
- CommonJS TypeScript projects get CommonJS declarations (`.d.cts`) instead of ESM ones, and `logduck/usage` resolves under `node10` module resolution.
- `logduck/usage`: a batch that meets a 5xx, a 429 or a network failure is kept and retried after `Retry-After` or a backoff, instead of being lost.
- `logduck/usage`: batches stay under the server's 64 KiB body cap; a 413 splits the batch, and a hit refused on its own is dropped with a warning.
- `logduck/usage`: dimension keys the server reserves for identifiers (`email`, `user_id` and others) are dropped with a warning. Before, one such key made the server refuse every hit.
- `logduck/usage`: path, referrer, title and host are cut to the server's limits, and time on page is capped at 24 hours. Before, such hits were silently discarded. Cuts never split a surrogate pair.
- A 2xx whose body is not a JSON object fails with a warning instead of resolving to `null` silently.
- `logduck/usage`: an SPA view carries the title the router sets after navigating, not the previous page's.
- `logduck/usage`: a `replaceState` or `popstate` that leaves the URL unchanged is not a navigation, also after `page({ path })` reported a custom path.
- `logduck/usage`: `stop()` sends the current page's `page.leave`.
- `logduck/usage`: `search(undefined)` is ignored instead of throwing, and dropping hits from a full queue is warned once.
- README: the pino example keeps the error a failed send attaches.

## 2.2.0 - 2026-10-24
- `logduck/usage`: `consent()` and `identify()`, the client half of consented site analytics.

## 2.1.2 - 2026-10-21
- `logduck/usage`: nothing stored on the device; sessions are joined on the server.

## 2.1.1 - 2026-10-18
- `logduck/usage`: time on page and scroll depth are recorded without `autoTrack`.

## 2.1.0 - 2026-10-15
- `logduck/usage`: anonymous page views, 404s and site searches for the Site tab.

## 2.0.0 - 2026-08-04
- **Breaking:** flat CloudEvents wire names (`sessionid`), and a `message` field used as the push notification body.

## 1.0.1 - 2026-08-02
- README rewritten.

## 1.0.0 - 2026-08-02
- First release: `LogDuckClient` for `POST /v1/events`.

[0.1.0]: https://github.com/Log-Duck/logduck-js/releases/tag/v0.1.0
