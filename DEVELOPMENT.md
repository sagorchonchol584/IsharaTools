# LANTerm — Development & Architecture Notes (Phase 1 + Phase 2)

## Phase 1: Core Terminal Engine

1. **`src/types.ts`**: Defines `CreateSessionOptions`, `TerminalSessionInfo`, `TerminalStatus`, and typed errors (`SessionStartupError`, `InvalidDimensionsError`, `SessionNotFoundError`, `SessionNotRunningError`).
2. **`src/terminal-manager.ts`**:
   - `TerminalSession` wraps `node-pty`'s `IPty` using Windows ConPTY (`useConpty: true` on `win32`).
   - Omits `encoding` on `win32` (since `node-pty` always decodes ConPTY output as UTF-8 on Windows and warns if `encoding` is passed).
   - Never concatenates untrusted strings into shell commands; spawns `powershell.exe` with `['-NoLogo']` and writes all input via `pty.write()`.
3. **`src/cli.ts`**: Interactive local CLI runner with raw stdin and resize forwarding.

## Phase 2: Secure WebSocket Server

### Architecture

- **`src/server/lanterm-server.ts` (`LanTermServer`)**:
  - Hosts an Express.js HTTP/HTTPS server (`GET /health`, `GET /`) and a `ws` `WebSocketServer` (`noServer: true` with manual `upgrade` validation).
  - Connects WebSocket clients to the shared `TerminalManager`. Clients attach to existing sessions (`session.attach`) or explicitly create one (`session.create`)—a new PTY is **not** spawned on every WebSocket connection.
  - Disconnecting a WebSocket client only detaches its event listeners (`session.off(...)`); the underlying PowerShell PTY remains alive.
- **`src/server/protocol.ts`**:
  - Versioned (`v: 1`) Zod-validated JSON protocol:
    - Client → Server: `auth`, `session.list`, `session.create`, `session.attach`, `session.detach`, `session.terminate`, `terminal.input`, `terminal.resize`, `ping`.
    - Server → Client: `auth.required`, `auth.ok`, `session.list`, `session.attached`, `session.detached`, `session.status`, `terminal.output`, `error`, `pong`.
  - Enforces `maxPayload` / `maxMessageBytes` (default 64 KiB) and strict `sessionId` regex (`^[a-zA-Z0-9_-]{1,64}$`).
- **`src/server/auth.ts`**:
  - Generates 32-byte random tokens (`generateAccessToken`), hashes them with `crypto.scryptSync` + 16-byte random salt (`scrypt$<salt>$<hash>`), and verifies with `crypto.timingSafeEqual`.
  - `AuthRateLimiter` locks out an IP after 5 failed authentication attempts within 60 seconds.
- **`src/server/network-guard.ts`**:
  - Binds to `127.0.0.1` by default.
  - In `lanMode: true`, validates that the bind address is an RFC 1918 private IPv4 address (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) present on `os.networkInterfaces()`. Rejects `0.0.0.0`, `::`, and public IPs.
  - Validates the WebSocket `Origin` header against `allowedOrigins` during HTTP `upgrade` (returns `403 Forbidden` on untrusted or missing origins).
- **`src/server/logger.ts`**:
  - `RedactingLogger` automatically scrubs registered tokens, `Bearer ...` headers, `token`/`password`/`secret` fields, and `scrypt$...` hashes from logs.

## Windows-Specific Dependencies & Behavior

- **`node-pty` (`^1.1.0`)**: Uses prebuilt `win32-x64` ConPTY binaries (`node_modules/node-pty/prebuilds/win32-x64/conpty.node`).
- **Windows Sandbox Note**: In restricted sandboxes that block loopback TCP connections (`EACCES 127.0.0.1:<port>`), integration tests that open local sockets must run outside the network sandbox.

## Phase 3: xterm.js Mobile Web Interface

### Architecture

- **`web/index.html` & `web/styles.css`**: Mobile-first dark layout (`100dvh`, `interactive-widget=resizes-content`) with a top status/session bar, password login overlay, dismissible error banner, `xterm.js` stage, and touch-friendly horizontal accessory key bar.
- **`web/app.ts`**:
  - Loads `@xterm/xterm` (`scrollback: 5000`), `@xterm/addon-fit`, and `@xterm/addon-unicode11`.
  - Connects to `/ws` using the `v: 1` JSON protocol, keeping the token in memory only.
  - Uses `ResizeObserver` and `window.visualViewport` resize events to fit and send `terminal.resize`.
  - Implements exponential backoff reconnect (`1s` base, `30s` cap) that sends `session.attach` for the previously attached `sessionId`.
- **`scripts/build-web.mjs`**: Bundles `web/app.ts` and copies `index.html`, `styles.css`, and `xterm.css` into `public/`.
- **`src/server/lanterm-server.ts`**: Serves `public/` via `express.static` with `Content-Security-Policy` (`default-src 'self'; script-src 'self'; connect-src 'self' ws: wss:`).

## Test Results

Executed `npm run typecheck`, `npm run build`, and `npm test` on Windows 11 with Node.js `v24.19.0`:

- `npm run typecheck` (`tsc --noEmit && tsc -p tsconfig.web.json --noEmit`): **Passed** (exit code 0)
- `npm run build` (`tsc && node scripts/build-web.mjs`): **Passed** (exit code 0)
- `npm test` (`node --import tsx --test --test-force-exit tests/phase1.test.ts tests/phase2.test.ts tests/phase3.test.ts`): **12/12 tests passed** (~4.97s):
  - **Phase 1 (6/6 passed)**: PTY creation, commands, Unicode/ANSI, interactive prompt, resize, Ctrl+C, exit/errors.
  - **Phase 2 (5/5 passed)**: Localhost/LAN guardrails, `scrypt` + log redaction, auth/origin rejection, PTY attach/output/disconnect persistence, oversized/schema rejection.
  - **Phase 3 (1/1 passed)**: Locally bundled `index.html`, `app.js`, `styles.css`, `xterm.css` served with strict CSP, no external CDNs, and no `localStorage` token persistence.
- **Tests Not Performed in This Environment**: Live interactive UI testing in **Android Chrome** and a **desktop browser** (typing, visual rendering, virtual keyboard resize, touch copy/paste, and live reconnect) could not be performed from this headless CLI session and should be verified manually on target devices.

## Known Limitations

- **Windows `conpty_console_list_agent` `AttachConsole failed` log on `kill()`**: `node-pty`'s helper logs this to stderr in non-console test runners while still terminating the ConPTY process.
- **In-Memory Sessions**: Sessions terminate if the Node.js host process exits.
