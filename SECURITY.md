# Security Model

Pinboard is a **100% local, unauthenticated single-user developer tool**:

- **Loopback-only by default:** The HTTP/SSE server binds strictly to `127.0.0.1:4789` and refuses non-loopback `PINBOARD_HOST` values unless `PINBOARD_ALLOW_REMOTE=1` is explicitly set.
- **Same-port origin & host isolation:** Non-loopback `Host` headers are rejected with `403`. Cross-origin requests to `/api/*` and `/media/*` from both external sites and other `localhost` ports are rejected with `403` by default (opt-in allowlist via `PINBOARD_CORS_ORIGINS`).
- **Browser hardening headers:** HTML responses send `X-Frame-Options: SAMEORIGIN`, `Content-Security-Policy: frame-ancestors 'self'`, and `Referrer-Policy: no-referrer`. Uploaded media serves `X-Content-Type-Options: nosniff` and `Cross-Origin-Resource-Policy: same-origin`, with SVG files sandboxed via `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`. Offline HTML snapshots (`/api/pages/:id/snapshot`) are served as downloads with `Content-Security-Policy: default-src 'none'; img-src data:; style-src 'unsafe-inline';`.
- **Private local storage:** Data under `~/.pinboard/` (`PINBOARD_HOME`, including `pinboard.db`, `assets/`, and `crops/`) is created with `0700` directory permissions and `0600` file permissions on POSIX systems.
- **Local process trust boundary:** Any local process running under your OS user account can talk to `127.0.0.1:4789` directly. Do **not** expose Pinboard to untrusted networks or shared multi-user hosts.

To report a bug or security concern, open an issue on [GitHub Issues](https://github.com/kamilryszkowski/Pinboard/issues).
