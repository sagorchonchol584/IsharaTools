# LANTerm (Phase 1 + Phase 2: Core Engine & Secure WebSocket Server)

LANTerm is a self-hosted remote terminal for Windows 11.
- **Phase 1**: Local PowerShell PTY engine (`TerminalManager` + `node-pty` / Windows ConPTY).
- **Phase 2**: Authenticated, opt-in LAN Express + WebSocket server (`LanTermServer`) connected to `TerminalManager`. No final browser UI yet.

## Project Structure

```text
├── package.json
├── tsconfig.json
├── README.md
├── DEVELOPMENT.md
├── scripts/
│   └── generate-dev-cert.ps1     # Local CA + SAN cert generator for LAN HTTPS/WSS
├── src/
│   ├── index.ts                  # Public exports (Phase 1 + Phase 2)
│   ├── types.ts                  # Phase 1 terminal types and errors
│   ├── terminal-manager.ts       # Phase 1 TerminalManager & TerminalSession
│   ├── cli.ts                    # Phase 1 local interactive PowerShell CLI
│   └── server/
│       ├── auth.ts               # Random token generation, scrypt hashing, IP lockout
│       ├── lanterm-server.ts     # Express + HTTP/HTTPS + WebSocketServer
│       ├── logger.ts             # RedactingLogger (scrubs tokens, Bearer, scrypt hashes)
│       ├── network-guard.ts      # Localhost default, RFC 1918 LAN check, Origin check
│       ├── protocol.ts           # Versioned (v=1) Zod message schemas & size limits
│       └── server-cli.ts         # CLI entrypoint to run LanTermServer
└── tests/
    ├── phase1.test.ts            # Phase 1 PTY integration tests
    └── phase2.test.ts            # Phase 2 WebSocket security & session tests
```

## Setup & Build

```powershell
npm install
npm run typecheck
npm run build
```

## Running Phase 1 (Local Interactive CLI)

```powershell
npm run cli
# or compiled:
npm start
```

## Running Phase 2 (Secure Communication Server)

### 1. Localhost Mode (Default)

By default, LANTerm binds **only** to `127.0.0.1` on port `3000` and generates a strong one-time random access token:

```powershell
npm run server
# or compiled:
npm run start:server
```

### 2. Opt-In LAN Mode (HTTPS/WSS Only)

List available private RFC 1918 LAN interfaces on your Windows 11 host:

```powershell
npm run server -- --list-lan
```

Generate a local CA and SAN certificate for your chosen private LAN IP (e.g., `192.168.1.50`):

```powershell
.\scripts\generate-dev-cert.ps1 -LanIp 192.168.1.50
```

Start the server in LAN mode (requires `--lan`, a private LAN `--host`, `--cert`, and `--key`):

```powershell
npm run server -- --lan --host 192.168.1.50 --port 8443 --cert .\certs\lanterm-server.crt --key .\certs\lanterm-server.key
```

> **Security Note**: LAN mode refuses to start without TLS (`cert` + `key`), refuses `0.0.0.0` / `::`, and refuses public or non-local IP addresses. Do not expose LANTerm to the public internet or configure router port forwarding.

### Trusting the Local Certificate on Android Chrome

1. Copy `certs\lanterm-ca.crt` (the **CA certificate**, not the server key) to your Android device (e.g., via USB or local transfer).
2. On Android, open **Settings → Security & privacy → More security & privacy → Encryption & credentials → Install a certificate → CA certificate**.
3. Confirm the warning and select `lanterm-ca.crt`.
4. Open Android Chrome and navigate to `https://<your-lan-ip>:8443/health` to verify the trusted TLS connection.

### Windows Firewall Setup (Private Profile Only)

Allow inbound traffic **only** on the **Private** network profile for your chosen port (run in an elevated PowerShell):

```powershell
New-NetFirewallRule `
  -DisplayName "LANTerm Secure WSS (Private LAN)" `
  -Direction Inbound `
  -Action Allow `
  -Protocol TCP `
  -LocalPort 8443 `
  -Profile Private
```

To remove the rule later:

```powershell
Remove-NetFirewallRule -DisplayName "LANTerm Secure WSS (Private LAN)"
```

## Running Tests

```powershell
npm test
# or individually:
npm run test:phase1
npm run test:phase2
```

## Scope Notice

Per Phase 2 requirements, **no final browser UI** is included yet.
