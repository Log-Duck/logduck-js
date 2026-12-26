# Changelog

All notable changes to this package. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package uses
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-23

The first beta. Until 1.1.0, a new minor version may contain breaking changes; this file lists them. Higher-numbered releases were pre-launch builds and are withdrawn; nothing in this version is kept for them.

### Added

- `LogDuckClient`: sends an event to LogDuck. One retry on a 5xx, a network failure or a short rate limit, under one `Idempotency-Key`. An `AbortSignal` cancels a send.
- Errors are logged and `send` resolves to `null`, or `LogDuckError` is thrown with `throwOnError`. It carries the server's status, `code` and message, and `retryAfterMs` on a 429.
- `userId` on an event, with a default set by the `userId` option, `setUserId()` and `clearUserId()`, and where the user is: `userIp`, or `userCountry`, `userRegion` and `userCity`, or `userLatitude` and `userLongitude`.
- `logduck/usage`: page views, 404s, site searches, time on page and scroll depth for the Site tab. Nothing is stored on the device before `consent(true)`. The `userId` option, `identify()` and `clearIdentity()` link hits to a signed-in user.
- Checks the event against the server's rules before sending it: field lengths, the type's characters, 56 KiB of `data` and 64 KiB in all.
- A send never blocks longer than `timeoutMs + maxRetryDelayMs`, retry included (40 seconds by default).
- The API key is sent over https only (http for localhost), never to a redirect's target, and never written to a log.
- Node 22 or later, and browsers. ESM, CommonJS and a script-tag build.

[0.1.0]: https://github.com/Log-Duck/logduck-js/releases/tag/v0.1.0
