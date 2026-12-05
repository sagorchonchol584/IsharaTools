# IsharaTools — Development & Architecture Notes (Phase 1 + Phase 2)

## Phase 1: Core Terminal Engine

1. **`src/types.ts`**: Defines `CreateSessionOptions`, `TerminalSessionInfo`, `TerminalStatus`, and typed errors (`SessionStartupError`, `InvalidDimensionsError`, `SessionNotFoundError`, `SessionNotRunningError`).
2. **`src/terminal-manager.ts`**:
   - `TerminalSession` wraps `node-pty`'s `IPty` using Windows ConPTY (`useConpty: true` on `win32`).
   - Omits `encoding` on `win32` (since `node-pty` always decodes ConPTY output as UTF-8 on Windows and warns if `encoding` is passed).
   - Never concatenates untrusted strings into shell commands; spawns `powershell.exe` with `['-NoLogo']` and writes all input via `pty.write()`.
3. **`src/cli.ts`**: Interactive local CLI runner with raw stdin and resize forwarding.

## Phase 2: Secure WebSocket Server

### Architecture

- **`src/server/isharatools-server.ts` (`IsharaToolsServer`)**:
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
- **`src/server/isharatools-server.ts`**: Serves `public/` via `express.static` with `Content-Security-Policy` (`default-src 'self'; script-src 'self'; connect-src 'self' ws: wss:`).

## Phase 4: Persistent Sessions & Gemini CLI Support

### Architecture (`src/session-manager.ts`)

- **`SessionManager`**: Separates PTY lifetime from WebSocket connection lifetime:
  - Generates unguessable 24-byte `base64url` session IDs (`SessionManager.generateSessionId()`).
  - Enforces per-session authorization (`ownerPrincipal` checked on `listSessions`, `getSession`, `attachClient`, `writeInput`, `resizeSession`, and `terminateSession`; unauthorized access throws `SessionAccessDeniedError`).
  - Maintains a bounded in-memory `ScrollbackBuffer` (`128 KiB` default) per session and returns it on `session.attach` (`history`) so reconnecting clients see recent output.
  - Enforces a **single-controller + readonly-observer** model: only `controllerClientId` may send `terminal.input` or `terminal.resize`; readonly observers receive output and status updates, and attempts to write/resize throw `ReadonlyObserverError`. If a new authorized controller attaches (e.g., after a browser refresh), the previous controller is notified via `session.role_changed`.
  - Supports `kind: 'gemini'` by spawning a managed interactive PowerShell PTY and launching `gemini` via PTY stdin without bypassing Gemini CLI's own permission, confirmation, or sandbox prompts. Independently launched external `gemini` processes cannot be attached retroactively.
  - Persists only safe session metadata (`id`, `pid`, `kind`, `label`, `ownerPrincipal`, `cwd`, `cols`, `rows`, `status`, timestamps) to `data/sessions.json` (no tokens, no terminal output).

### Process Boundary & Windows Lifecycle

| Event | PowerShell / Gemini PTY Behavior | Recovery Behavior |
| --- | --- | --- |
| **Browser disconnect / refresh** | Continues running unaffected | Reconnect & `session.attach` restores bounded scrollback and resumes control |
| **Web-server restart** | Terminates (PTYs are child processes of the Node.js server in the current single-host design) | Safe metadata in `data/sessions.json` records prior sessions; a future separate `terminal-host` daemon over a Windows Named Pipe (`\\.\pipe\isharatools-host`) would allow PTYs to survive web-server restarts |
| **Windows user logoff** | Terminates all user-session ConPTY/PowerShell/Gemini processes | User must log back in and start new sessions |
| **Full PC shutdown / reboot** | Terminates all processes; **no process survives a Windows reboot** | Start IsharaTools after boot and create new sessions |

## Phase 5: CLI Packaging & Final Verification

- **`src/cli/config.ts`**: Manages `config.json` in `ISHARATOOLS_HOME` (defaults to `%USERPROFILE%\.isharatools`), storing only `scrypt` hashes and enforcing localhost-by-default.
- **`src/cli/pid-manager.ts`**: Manages `isharatools.pid` lock files and verifies `node.exe` process identity on Windows before sending `SIGTERM` in `isharatools stop`.
- **`src/bin/isharatools.ts`**: Implements `init`, `start` (foreground + `--background`), `stop`, `status`, `sessions`, `config`, `--help`, `--version`, and `--qr` (base URL only, never tokens).
- **`package.json`**: Configured `bin`, `files`, `engines`, `license` (`MIT`), and `prepack`.

## Test Results

Executed `npm run typecheck`, `npm run build`, `npm test`, `npm audit`, and `npm pack --dry-run` on Windows 11 with Node.js `v24.19.0`:

- `npm run typecheck`: **Passed** (exit code 0)
- `npm run build`: **Passed** (exit code 0)
- `npm test`: **18/18 tests passed** (~5.63s) across `tests/phase1.test.ts` through `tests/phase5.test.ts`:
  - Phase 1: 6/6 passed
  - Phase 2: 5/5 passed
  - Phase 3: 1/1 passed
  - Phase 4: 2/2 passed
  - Phase 5: 4/4 passed (`--help`/`--version`, `init` + `config` redaction, full E2E `init -> start --background --qr -> status -> sessions -> stop`, stale PID safety)
- `npm audit`: **0 vulnerabilities**
- `npm pack --dry-run`: **Passed** (66 files, 614.1 kB tarball)

### Tests Not Performed in This Environment

- Live interactive UI testing in **Android Chrome** (second device) and a **desktop browser** could not be performed in this headless CLI environment.
- Live `gemini` CLI binary execution (not installed in `PATH`; verified via a local interactive agent script inside PowerShell PTY).

## Known Limitations

- **Windows `conpty_console_list_agent` `AttachConsole failed` log on `kill()`**: `node-pty`'s helper logs this to stderr in non-console test runners while still terminating the ConPTY process.
- **In-Memory Sessions**: Sessions terminate if the Node.js host process exits.
