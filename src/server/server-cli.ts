import * as fs from 'node:fs';
import * as path from 'node:path';
import { SessionManager } from '../session-manager.js';
import { IsharaToolsServer } from './isharatools-server.js';
import { listPrivateLanInterfaces } from './network-guard.js';

interface CliFlags {
  lanMode: boolean;
  host?: string;
  port?: number;
  certPath?: string;
  keyPath?: string;
  tokenHash?: string;
  allowedOrigins?: string[];
  listLan: boolean;
}

function parseArgs(argv: string[]): CliFlags {
  const flags: CliFlags = {
    lanMode: process.env.ISHARATOOLS_LAN_MODE === 'true',
    host: process.env.ISHARATOOLS_HOST,
    port: process.env.ISHARATOOLS_PORT ? Number.parseInt(process.env.ISHARATOOLS_PORT, 10) : undefined,
    certPath: process.env.ISHARATOOLS_TLS_CERT,
    keyPath: process.env.ISHARATOOLS_TLS_KEY,
    tokenHash: process.env.ISHARATOOLS_TOKEN_HASH,
    allowedOrigins: process.env.ISHARATOOLS_ALLOWED_ORIGINS
      ? process.env.ISHARATOOLS_ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined,
    listLan: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--lan') {
      flags.lanMode = true;
    } else if (arg === '--list-lan') {
      flags.listLan = true;
    } else if (arg === '--host' && argv[i + 1]) {
      flags.host = argv[++i];
    } else if (arg === '--port' && argv[i + 1]) {
      flags.port = Number.parseInt(argv[++i], 10);
    } else if (arg === '--cert' && argv[i + 1]) {
      flags.certPath = argv[++i];
    } else if (arg === '--key' && argv[i + 1]) {
      flags.keyPath = argv[++i];
    } else if (arg === '--origin' && argv[i + 1]) {
      flags.allowedOrigins = [...(flags.allowedOrigins ?? []), argv[++i]];
    }
  }

  return flags;
}

async function main(): Promise<void> {
  const flags = parseArgs(process.argv.slice(2));

  if (flags.listLan) {
    const interfaces = listPrivateLanInterfaces();
    if (interfaces.length === 0) {
      console.log('No active private IPv4 (RFC 1918) LAN interfaces found.');
    } else {
      console.log('Available private LAN interfaces:');
      for (const iface of interfaces) {
        console.log(`  - ${iface.name}: ${iface.address} (${iface.netmask})`);
      }
    }
    return;
  }

  let tls: { cert: Buffer; key: Buffer } | undefined;
  if (flags.certPath || flags.keyPath) {
    if (!flags.certPath || !flags.keyPath) {
      throw new Error('Both --cert and --key must be provided together.');
    }
    tls = {
      cert: fs.readFileSync(path.resolve(flags.certPath)),
      key: fs.readFileSync(path.resolve(flags.keyPath)),
    };
  }

  const sessionManager = new SessionManager({
    metadataPath: path.resolve(process.cwd(), 'data', 'sessions.json'),
  });
  const initialSession = sessionManager.createSession({
    kind: 'powershell',
    cols: 100,
    rows: 30,
  });

  const server = new IsharaToolsServer({
    sessionManager,
    lanMode: flags.lanMode,
    host: flags.host,
    port: flags.port,
    tls,
    tokenHash: flags.tokenHash,
    allowedOrigins: flags.allowedOrigins,
  });

  const info = await server.start();

  console.log(`\n[IsharaTools Phase 2] Server listening on ${info.protocol}://${info.host}:${info.port}`);
  console.log(`[IsharaTools Phase 2] WebSocket endpoint: ${info.wsProtocol}://${info.host}:${info.port}${info.wsPath}`);
  console.log(`[IsharaTools Phase 2] Allowed Origins: ${info.allowedOrigins.join(', ')}`);
  console.log(`[IsharaTools Phase 2] Initial PowerShell session: ${initialSession.id} (PID: ${initialSession.pid})`);
  if (info.generatedToken) {
    console.log(`[IsharaTools Phase 2] One-time access token (save now, not stored in plaintext): ${info.generatedToken}`);
  }
  console.log('[IsharaTools Phase 2] Press Ctrl+C to stop the server.\n');

  const shutdown = async (): Promise<void> => {
    await server.stop({ terminateSessions: true });
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown();
  });
  process.on('SIGTERM', () => {
    void shutdown();
  });
}

main().catch((err: unknown) => {
  console.error('[IsharaTools Phase 2] Fatal startup error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
