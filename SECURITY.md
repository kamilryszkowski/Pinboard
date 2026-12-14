# Security Policy

## Security Model

Pinboard is designed as a **100% local, unauthenticated developer tool**:

- **Loopback-only by default:** The HTTP/SSE server binds strictly to `127.0.0.1:4789` and refuses non-loopback `PINBOARD_HOST` values unless `PINBOARD_ALLOW_REMOTE=1` is explicitly set.
- **Browser origin & host isolation:** Non-loopback `Host` headers and cross-origin `/api/*` requests from non-localhost `Origin`s are rejected with `403`. HTML responses send `X-Frame-Options: SAMEORIGIN`, `Content-Security-Policy: frame-ancestors 'self'`, and `Referrer-Policy: no-referrer`. Uploaded media serves `X-Content-Type-Options: nosniff` and `Cross-Origin-Resource-Policy: same-origin`, with SVG files sandboxed via `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`.
- **Private local storage:** Data under `~/.pinboard/` (`PINBOARD_HOME`) is created with `0700` directory permissions and `0600` file permissions on POSIX systems.
- **Localhost trust assumption:** Local processes running under your user account and web apps running on other `localhost` ports can communicate with the local Pinboard server. Do **not** expose Pinboard to untrusted networks or shared hosts.

## Reporting a Vulnerability

If you discover a security vulnerability in Pinboard, please report it privately rather than opening a public issue:

- Use [GitHub Security Advisories](https://github.com/kamilryszkowski/pinboard/security/advisories/new) on this repository.

Please include reproduction steps, affected version/commit, and any relevant HTTP requests or CLI commands. We will acknowledge reports promptly and coordinate a fix before public disclosure.
