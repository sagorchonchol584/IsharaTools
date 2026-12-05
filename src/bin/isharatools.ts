#!/usr/bin/env node
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as path from 'node:path';
import QRCode from 'qrcode';
import {
  getConfigPath,
  getIsharaToolsHome,
  getLogFilePath,
  getMetadataPath,
  getPidFilePath,
  initConfig,
  loadConfig,
  sanitizeConfigForDisplay,
  saveConfig,
} from '../cli/config.js';
import {
  acquirePidLock,
  isProcessAlive,
  readPidFile,
  releasePidLock,
  stopBackgroundServer,
} from '../cli/pid-manager.js';
import { generateAccessToken, hashSecret } from '../server/auth.js';
import { IsharaToolsServer } from '../server/isharatools-server.js';
import { listPrivateLanInterfaces, resolveBindHost } from '../server/network-guard.js';
import { SessionManager } from '../session-manager.js';

function getPackageVersion(): string {
  try {
    const pkgPath = path.resolve(__dirname, '../../package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function printHelp(): void {
  console.log(`IsharaTools v${getPackageVersion()} — Self-hosted LAN Terminal for Windows 11

Usage:
  isharatools <command> [options]

Commands:
  init        Initialize configuration and generate a hashed access token
  start       Start the IsharaTools server (foreground by default)
  stop        Stop a background IsharaTools server safely
  status      Show server running status and health
  sessions    List persisted session metadata
  config      View or update configuration (secrets redacted)

Global Options:
  -h, --help      Show this help message
  -v, --version   Show version number

Init / Start / Config Options:
  --lan               Enable opt-in private LAN mode (requires TLS cert & key)
  --localhost         Switch config back to localhost-only mode (127.0.0.1)
  --host <ip>         Bind to a specific private LAN IPv4 address
  --port <port>       Port to listen on (default: 3000 local, 8443 LAN)
  --cert <path>       Path to TLS certificate PEM file (required for LAN mode)
  --key <path>        Path to TLS private key PEM file (required for LAN mode)
  --background, -d    Run server in the background (with PID lock file)
  --qr                Display a terminal QR code for the connection URL (no token)
  --rotate-token      Generate a new access token and update tokenHash in config
  --list-lan          List available private RFC 1918 LAN interfaces
`);
}

function parseFlags(args: string[]): Record<string, string | boolean> {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '-h' || arg === '--help') flags.help = true;
    else if (arg === '-v' || arg === '--version') flags.version = true;
    else if (arg === '-d' || arg === '--background') flags.background = true;
    else if (arg === '--foreground-child') flags.foregroundChild = true;
    else if (arg === '--lan') flags.lan = true;
    else if (arg === '--localhost') flags.localhost = true;
    else if (arg === '--qr') flags.qr = true;
    else if (arg === '--rotate-token') flags.rotateToken = true;
    else if (arg === '--list-lan') flags.listLan = true;
    else if (arg === '--show') flags.show = true;
    else if (arg.startsWith('--') && i + 1 < args.length) {
      const key = arg.slice(2);
      flags[key] = args[++i];
    }
  }
  return flags;
}

async function fetchHealth(
  protocol: 'http' | 'https',
  host: string,
  port: number
): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const client = protocol === 'https' ? https : http;
    const req = client.get(
      {
        hostname: host,
        port,
        path: '/health',
        rejectUnauthorized: false,
        timeout: 2000,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(body) as Record<string, unknown>);
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
  });
}

async function printQrUrl(url: string): Promise<void> {
  // Security guarantee: QR code contains ONLY the base URL, never a token or password.
  const qr = await QRCode.toString(url, { type: 'terminal', small: true });
  console.log('\nScan QR code to open IsharaTools (enter your access token manually):');
  console.log(qr);
}

async function handleInit(flags: Record<string, string | boolean>): Promise<void> {
  const lanMode = Boolean(flags.lan);
  const host = typeof flags.host === 'string' ? flags.host : undefined;
  const port = typeof flags.port === 'string' ? Number.parseInt(flags.port, 10) : undefined;
  const certPath = typeof flags.cert === 'string' ? flags.cert : undefined;
  const keyPath = typeof flags.key === 'string' ? flags.key : undefined;
  const secret = typeof flags.password === 'string' ? flags.password : undefined;

  const { configPath, config, generatedToken } = initConfig({
    lanMode,
    host,
    port,
    certPath,
    keyPath,
    secret,
  });

  console.log(`[IsharaTools] Initialized config at: ${configPath}`);
  console.log(`[IsharaTools] Mode: ${config.lanMode ? 'LAN (HTTPS/WSS)' : 'Localhost (127.0.0.1)'}`);
  console.log(`[IsharaTools] Bind: ${config.host}:${config.port}`);
  if (generatedToken) {
    console.log(`[IsharaTools] Access Token (save now; only scrypt hash is stored): ${generatedToken}`);
  }
}

async function handleConfig(flags: Record<string, string | boolean>): Promise<void> {
  if (flags.listLan) {
    const ifaces = listPrivateLanInterfaces();
    console.log(ifaces.length === 0 ? 'No private LAN interfaces found.' : JSON.stringify(ifaces, null, 2));
    return;
  }

  const existing = loadConfig();
  if (!existing) {
    console.error('[IsharaTools] Not initialized. Run "isharatools init" first.');
    process.exitCode = 1;
    return;
  }

  let updated = false;
  if (flags.localhost) {
    existing.lanMode = false;
    existing.host = '127.0.0.1';
    updated = true;
  } else if (flags.lan) {
    const host = resolveBindHost({
      lanMode: true,
      host: typeof flags.host === 'string' ? flags.host : undefined,
    });
    existing.lanMode = true;
    existing.host = host;
    updated = true;
  }

  if (typeof flags.port === 'string') {
    existing.port = Number.parseInt(flags.port, 10);
    updated = true;
  }
  if (typeof flags.cert === 'string') {
    existing.certPath = path.resolve(flags.cert);
    updated = true;
  }
  if (typeof flags.key === 'string') {
    existing.keyPath = path.resolve(flags.key);
    updated = true;
  }

  if (existing.lanMode && (!existing.certPath || !existing.keyPath)) {
    throw new Error('LAN mode requires --cert and --key.');
  }

  if (flags.rotateToken) {
    const newToken = generateAccessToken(32);
    existing.tokenHash = hashSecret(newToken);
    updated = true;
    console.log(`[IsharaTools] Rotated Access Token (save now): ${newToken}`);
  }

  if (updated) {
    existing.updatedAt = new Date().toISOString();
    saveConfig(existing);
    console.log(`[IsharaTools] Updated config at: ${getConfigPath()}`);
  }

  console.log(JSON.stringify(sanitizeConfigForDisplay(existing), null, 2));
}

async function handleStart(flags: Record<string, string | boolean>): Promise<void> {
  const cfg = loadConfig();
  const lanMode = flags.lan ? true : flags.localhost ? false : (cfg?.lanMode ?? false);
  const host = typeof flags.host === 'string' ? flags.host : cfg?.host;
  const port =
    typeof flags.port === 'string'
      ? Number.parseInt(flags.port, 10)
      : (cfg?.port ?? (lanMode ? 8443 : 3000));
  const certPath = typeof flags.cert === 'string' ? flags.cert : cfg?.certPath;
  const keyPath = typeof flags.key === 'string' ? flags.key : cfg?.keyPath;
  const pidFilePath = getPidFilePath();

  if (flags.background && !flags.foregroundChild) {
    const existing = readPidFile(pidFilePath);
    if (existing && isProcessAlive(existing.pid)) {
      throw new Error(`IsharaTools is already running in background (PID: ${existing.pid}).`);
    }

    const home = getIsharaToolsHome();
    fs.mkdirSync(home, { recursive: true });
    const logFd = fs.openSync(getLogFilePath(), 'a');

    const childArgs = [__filename, 'start', '--foreground-child'];
    if (lanMode) childArgs.push('--lan');
    if (host) childArgs.push('--host', host);
    childArgs.push('--port', String(port));
    if (certPath) childArgs.push('--cert', certPath);
    if (keyPath) childArgs.push('--key', keyPath);

    const child = spawn(process.execPath, childArgs, {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: process.env,
    });
    child.unref();
    fs.closeSync(logFd);

    const protocol: 'http' | 'https' = lanMode || (certPath && keyPath) ? 'https' : 'http';
    const checkHost = host ?? '127.0.0.1';
    let ready = false;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const rec = readPidFile(pidFilePath);
      if (rec && isProcessAlive(rec.pid)) {
        const health = await fetchHealth(protocol, rec.host, rec.port);
        if (health) {
          ready = true;
          const url = `${protocol}://${rec.host}:${rec.port}/`;
          console.log(`[IsharaTools] Started in background (PID: ${rec.pid})`);
          console.log(`[IsharaTools] URL: ${url}`);
          if (flags.qr) await printQrUrl(url);
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    if (!ready) {
      throw new Error(
        `Background server did not become ready at ${protocol}://${checkHost}:${port}. Check ${getLogFilePath()}`
      );
    }
    return;
  }

  let tls: { cert: Buffer; key: Buffer } | undefined;
  if (certPath || keyPath) {
    if (!certPath || !keyPath) {
      throw new Error('Both --cert and --key must be provided.');
    }
    tls = {
      cert: fs.readFileSync(path.resolve(certPath)),
      key: fs.readFileSync(path.resolve(keyPath)),
    };
  }

  const sessionManager = new SessionManager({
    metadataPath: getMetadataPath(),
  });
  const initialSession = sessionManager.createSession({
    kind: 'powershell',
    cols: 100,
    rows: 30,
  });

  const server = new IsharaToolsServer({
    sessionManager,
    lanMode,
    host,
    port,
    tls,
    tokenHash: cfg?.tokenHash,
    allowedOrigins: cfg?.allowedOrigins,
  });

  const info = await server.start();
  acquirePidLock(pidFilePath, {
    pid: process.pid,
    host: info.host,
    port: info.port,
    protocol: info.protocol,
    startedAt: new Date().toISOString(),
    app: 'isharatools',
  });

  const url = `${info.protocol}://${info.host}:${info.port}/`;
  console.log(`[IsharaTools] Listening on ${url}`);
  console.log(`[IsharaTools] WebSocket: ${info.wsProtocol}://${info.host}:${info.port}${info.wsPath}`);
  console.log(`[IsharaTools] Initial PowerShell session: ${initialSession.id} (PID: ${initialSession.pid})`);
  if (info.generatedToken) {
    console.log(`[IsharaTools] One-time Access Token: ${info.generatedToken}`);
  }
  if (flags.qr && !flags.foregroundChild) {
    await printQrUrl(url);
  }

  let stopping = false;
  const shutdown = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    await server.stop({ terminateSessions: true });
    releasePidLock(pidFilePath);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  process.on('exit', () => releasePidLock(pidFilePath));
}

async function handleStop(): Promise<void> {
  const result = await stopBackgroundServer(getPidFilePath());
  if (result.stopped) {
    console.log(`[IsharaTools] Stopped server (PID: ${result.pid}).`);
  } else {
    console.log(`[IsharaTools] ${result.reason}`);
  }
}

async function handleStatus(): Promise<void> {
  const pidRecord = readPidFile(getPidFilePath());
  if (!pidRecord || !isProcessAlive(pidRecord.pid)) {
    console.log('[IsharaTools] Status: stopped');
    return;
  }

  const health = await fetchHealth(pidRecord.protocol, pidRecord.host, pidRecord.port);
  console.log(
    JSON.stringify(
      {
        status: health ? 'running' : 'unresponsive',
        pid: pidRecord.pid,
        url: `${pidRecord.protocol}://${pidRecord.host}:${pidRecord.port}/`,
        startedAt: pidRecord.startedAt,
        health,
      },
      null,
      2
    )
  );
}

function handleSessions(): void {
  const manager = new SessionManager({ metadataPath: getMetadataPath() });
  const sessions = manager.readPersistedMetadata();
  if (sessions.length === 0) {
    console.log('No persisted session metadata found.');
    return;
  }
  console.log(JSON.stringify(sessions, null, 2));
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const flags = parseFlags(argv);
  const cmd = argv.find((a) => !a.startsWith('-'));

  if (flags.version || cmd === 'version') {
    console.log(getPackageVersion());
    return;
  }
  if (flags.help || !cmd || cmd === 'help') {
    printHelp();
    return;
  }

  switch (cmd) {
    case 'init':
      await handleInit(flags);
      break;
    case 'config':
      await handleConfig(flags);
      break;
    case 'start':
      await handleStart(flags);
      break;
    case 'stop':
      await handleStop();
      break;
    case 'status':
      await handleStatus();
      break;
    case 'sessions':
      handleSessions();
      break;
    default:
      console.error(`Unknown command: ${cmd}`);
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error('[IsharaTools] Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
