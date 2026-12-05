# IsharaTools Troubleshooting Guide

## 1. Android Chrome Shows Certificate Warning or Cannot Connect in LAN Mode

- **Cause**: The local CA certificate (`certs\isharatools-ca.crt`) is not trusted on the Android device, or the server certificate's SAN does not match your Windows LAN IP.
- **Fix**:
  1. Verify your Windows LAN IP (`isharatools config --list-lan`).
  2. Re-generate the certificate with the exact IP: `.\scripts\generate-dev-cert.ps1 -LanIp <YOUR_LAN_IP>`.
  3. Install `certs\isharatools-ca.crt` (CA certificate, not `isharatools-server.key`) on Android under **Settings → Security & privacy → More security & privacy → Encryption & credentials → Install a certificate → CA certificate**.

## 2. Phone Cannot Reach `https://<LAN_IP>:8443/`

- **Cause**: Windows Firewall is blocking inbound TCP on the chosen port, or the Wi-Fi network profile is set to **Public** instead of **Private**.
- **Fix**:
  1. Ensure your Windows Wi-Fi/Ethernet network profile is set to **Private** in Windows Settings.
  2. Add the Private-profile-only firewall rule (elevated PowerShell):
     ```powershell
     New-NetFirewallRule -DisplayName "IsharaTools Secure WSS (Private LAN)" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8443 -Profile Private
     ```

## 3. `403 Untrusted Origin` on WebSocket Connection

- **Cause**: The browser's `Origin` header does not match `allowedOrigins` (for example, accessing via a hostname instead of the bound IP).
- **Fix**: Access IsharaTools using the exact URL printed by `isharatools start`, or pass `--origin https://<host>:<port>` if using a local hosts entry.

## 4. `AUTH_LOCKED: Too many failed authentication attempts`

- **Cause**: 5 failed authentication attempts from the same IP within 60 seconds triggered `AuthRateLimiter`.
- **Fix**: Wait 60 seconds and enter the correct token. If you lost the token, run `isharatools config --rotate-token` and restart the server.

## 5. `isharatools start --background` Reports `already running`

- **Cause**: An active `isharatools.pid` lock file exists in `%USERPROFILE%\.isharatools\isharatools.pid`.
- **Fix**: Run `isharatools status` to check if the server is running, or `isharatools stop` to stop it cleanly (which also removes stale PID files).

## 6. `Error: AttachConsole failed` in `node-pty` During Headless Test Runs

- **Cause**: When `pty.kill()` runs inside a non-console/piped parent process (like automated test runners), `node-pty`'s `conpty_console_list_agent` helper logs this message to stderr.
- **Impact**: Cosmetic in non-console test runners; the ConPTY session still terminates cleanly.
