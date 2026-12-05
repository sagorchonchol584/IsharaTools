# IsharaTools Security Policy & Review

## Threat Model & Boundaries

IsharaTools is designed strictly for **single-user or authorized-principal self-hosted access on localhost or a private RFC 1918 LAN**. It is **not** designed for public internet exposure.

### Hard Security Guarantees

1. **No Public Listeners or Relays**:
   - Binds to `127.0.0.1` by default.
   - Opt-in `--lan` mode validates via `resolveBindHost()` that the target address is an active local RFC 1918 private IPv4 interface (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) and rejects `0.0.0.0`, `::`, and public IPs.
   - No port forwarding, UPnP, reverse tunnels, cloud relays, or third-party remote-access services exist in the codebase.
2. **Mandatory TLS in LAN Mode**:
   - `IsharaToolsServer` refuses to start in LAN mode without TLS (`--cert` and `--key`), ensuring all LAN traffic uses HTTPS/WSS.
3. **Credential Hygiene**:
   - `isharatools init` generates a 32-byte cryptographically random token (`crypto.randomBytes(32).toString('base64url')`).
   - Only a salted `scrypt` hash (`scrypt$<salt>$<hash>`) is stored in `config.json`.
   - Verification uses `crypto.timingSafeEqual`.
   - Tokens are never placed in URL query strings, QR codes, `localStorage`, or logs (`RedactingLogger` scrubs `Bearer`, `token`, `password`, `secret`, and `scrypt$` hashes).
4. **Origin, Schema, Size, and Rate Controls**:
   - WebSocket upgrades validate the `Origin` header against `allowedOrigins` (HTTP `403` on mismatch).
   - Upgrades containing `?token=` are rejected (`HTTP 400`).
   - Messages are validated against `v: 1` Zod schemas and bounded by `maxMessageBytes` (64 KiB default; oversized frames close with `1009`).
   - Per-IP `AuthRateLimiter` locks out after 5 failed auth attempts in 60 seconds; per-connection message rate limiting prevents flooding.
5. **Session Isolation & Safe Command Execution**:
   - Every session has an unguessable 24-byte `base64url` ID and enforces `ownerPrincipal` authorization (`SESSION_ACCESS_DENIED`).
   - Single active `controller` + optional readonly `observer` (`READONLY_OBSERVER`).
   - `TerminalManager` spawns `powershell.exe` directly with `['-NoLogo']` and passes all input via `pty.write()`, never concatenating untrusted strings into shell commands.
   - Gemini CLI is launched inside a managed PowerShell PTY without bypassing Gemini CLI's own approval, confirmation, or sandbox controls.

## Dependency & License Audit

- `npm audit` (120 packages audited): **0 vulnerabilities**.
- Package license: `MIT`.
- No external CDNs: `@xterm/xterm`, `@xterm/addon-fit`, and `@xterm/addon-unicode11` are bundled locally into `public/` with strict `Content-Security-Policy` (`default-src 'self'; script-src 'self'; connect-src 'self' ws: wss:`).

## Reporting Security Issues

If you discover a vulnerability in IsharaTools, stop the server (`isharatools stop`), rotate your token (`isharatools config --rotate-token`), and report the issue privately to the repository maintainers.
