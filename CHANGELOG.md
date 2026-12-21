# Changelog

All notable changes to this package. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package uses
[Semantic Versioning](https://semver.org/).

## [1.1.0] - Unreleased

1.1.0 starts the version line LogDuck launches with. The earlier 2.x and 3.x releases were pre-launch and are being retired from the registry; their history is kept below.

### Added
- `send(event, { signal })`: an `AbortSignal` cancels the send, including the wait before a retry. Aborting rejects with the signal's reason, even with `throwOnError` off.
- `LogDuckError.code`: the server's error code from the response body, e.g. `EVENT_CAP_EXCEEDED`.
- `npm run check:exports` (`@arethetypeswrong/cli`) in CI and before publishing.
- CI runs weekly as well as on pushes and pull requests.

### Changed
- The monthly event cap (429 `EVENT_CAP_EXCEEDED`) is no longer reported as a 60-second rate limit. It is never retried or waited for, its message names the cap and its reset, and `retryAfterMs` is set only when the server sent `Retry-After`.
- Error messages are the server's own when the response carries one; defaults for 401, 403 and 413 are clearer.
- The timeout now covers reading the response body as well as the headers.
- `engines` is `>=22`, and CI tests Node 22, 24 and 26. Node 18 and 20 are past end of life.
- Dev tooling: vitest 5, jsdom 31, tsup 9, TypeScript 6.

### Fixed
- With `throwOnError` off, invalid input (circular or BigInt `data`, an invalid `Date`, non-string fields) no longer throws; it fails like any other send.
- `data` over 57,344 bytes of compact UTF-8 JSON is refused before sending, as the server would refuse it.
- CommonJS TypeScript projects get CommonJS declarations (`.d.cts`) instead of ESM ones, and `logduck/usage` resolves under `node10` module resolution.
- `logduck/usage`: a batch that meets a 5xx, a 429 or a network failure is kept and retried after `Retry-After` or a backoff, instead of being lost.
- `logduck/usage`: batches stay under the server's 64 KiB body cap; a 413 splits the batch, and a hit refused on its own is dropped with a warning.
- `logduck/usage`: dimension keys the server reserves for identifiers (`email`, `user_id` and others) are dropped with a warning. Before, one such key made the server refuse every hit.
- `logduck/usage`: path, referrer, title and host are cut to the server's limits, and time on page is capped at 24 hours. Before, such hits were silently discarded.

## [2.2.0] - 2026-10-24
- `logduck/usage`: `consent()` and `identify()`, the client half of consented site analytics.

## [2.1.2] - 2026-10-21
- `logduck/usage`: nothing stored on the device; sessions are joined on the server.

## [2.1.1] - 2026-10-18
- `logduck/usage`: time on page and scroll depth are recorded without `autoTrack`.

## [2.1.0] - 2026-10-15
- `logduck/usage`: anonymous page views, 404s and site searches for the Site tab.

## [2.0.0] - 2026-08-04
- **Breaking:** flat CloudEvents wire names (`sessionid`), and a `message` field used as the push notification body.

## [1.0.1] - 2026-08-02
- README rewritten.

## [1.0.0] - 2026-08-02
- First release: `LogDuckClient` for `POST /v1/events`.

[Unreleased]: https://github.com/Log-Duck/logduck-js/compare/v2.2.0...HEAD
[2.2.0]: https://github.com/Log-Duck/logduck-js/compare/v2.1.2...v2.2.0
[2.1.2]: https://github.com/Log-Duck/logduck-js/compare/v2.1.1...v2.1.2
[2.1.1]: https://github.com/Log-Duck/logduck-js/compare/v2.1.0...v2.1.1
[2.1.0]: https://github.com/Log-Duck/logduck-js/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/Log-Duck/logduck-js/compare/v1.0.1...v2.0.0
[1.0.1]: https://github.com/Log-Duck/logduck-js/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/Log-Duck/logduck-js/releases/tag/v1.0.0
