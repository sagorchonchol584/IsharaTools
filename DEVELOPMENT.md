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

## Test Results

Executed `npm run typecheck`, `npm run build`, and `npm test` on Windows 11 with Node.js `v24.19.0`:

- `npm run typecheck` (`tsc --noEmit`): **Passed** (exit code 0)
- `npm run build` (`tsc`): **Passed** (exit code 0)
- `npm test` (`node --import tsx --test --test-force-exit tests/phase1.test.ts tests/phase2.test.ts`): **11/11 tests passed** (~5.44s):
  - **Phase 1 (6/6 passed)**:
    1. `creates, lists, executes harmless PowerShell commands, and terminates cleanly`
    2. `supports Unicode output and ANSI escape sequences`
    3. `handles interactive prompts via PTY stdin`
    4. `supports terminal resizing via ConPTY`
    5. `handles Ctrl+C to interrupt a running command without killing the session`
    6. `handles graceful PowerShell exit and startup/validation errors`
  - **Phase 2 (5/5 passed)**:
    1. `enforces localhost default, private LAN IP validation, and mandatory TLS in LAN mode`
    2. `hashes and verifies tokens with scrypt and redacts secrets in logs`
    3. `rejects missing or incorrect tokens and untrusted origins`
    4. `connects with a valid token, streams PTY output, and keeps PTY alive on disconnect`
    5. `rejects oversized messages and invalid schemas/session IDs`

## Known Limitations

- **Windows `conpty_console_list_agent` `AttachConsole failed` log on `kill()`**: `node-pty`'s helper logs this to stderr in non-console test runners while still terminating the ConPTY process.
- **No Browser UI**: Intentionally omitted in Phase 2.
- **In-Memory Sessions**: Sessions terminate if the Node.js host process exits.
