import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { generateAccessToken, hashSecret } from '../server/auth.js';
import { resolveBindHost } from '../server/network-guard.js';

export interface LanTermConfig {
  lanMode: boolean;
  host: string;
  port: number;
  tokenHash: string;
  certPath?: string;
  keyPath?: string;
  allowedOrigins?: string[];
  updatedAt: string;
}

export interface InitConfigOptions {
  homeDir?: string;
  lanMode?: boolean;
  host?: string;
  port?: number;
  certPath?: string;
  keyPath?: string;
  allowedOrigins?: string[];
  /** Optional user-supplied password/token; if omitted, a 32-byte random token is generated. */
  secret?: string;
}

export function getLanTermHome(overrideHome?: string): string {
  return path.resolve(
    overrideHome ?? process.env.LANTERM_HOME ?? path.join(os.homedir(), '.lanterm')
  );
}

export function getConfigPath(homeDir?: string): string {
  return path.join(getLanTermHome(homeDir), 'config.json');
}

export function getPidFilePath(homeDir?: string): string {
  return path.join(getLanTermHome(homeDir), 'lanterm.pid');
}

export function getMetadataPath(homeDir?: string): string {
  return path.join(getLanTermHome(homeDir), 'sessions.json');
}

export function getLogFilePath(homeDir?: string): string {
  return path.join(getLanTermHome(homeDir), 'lanterm-server.log');
}

export function loadConfig(homeDir?: string): LanTermConfig | null {
  const cfgPath = getConfigPath(homeDir);
  if (!fs.existsSync(cfgPath)) {
    return null;
  }
  const raw = fs.readFileSync(cfgPath, 'utf8');
  return JSON.parse(raw) as LanTermConfig;
}

export function saveConfig(config: LanTermConfig, homeDir?: string): string {
  const home = getLanTermHome(homeDir);
  fs.mkdirSync(home, { recursive: true });
  const cfgPath = getConfigPath(home);
  fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
  return cfgPath;
}

export function initConfig(options: InitConfigOptions = {}): {
  configPath: string;
  config: LanTermConfig;
  generatedToken?: string;
} {
  const lanMode = options.lanMode ?? false;
  const host = resolveBindHost({ lanMode, host: options.host });
  const port = options.port ?? (lanMode ? 8443 : 3000);

  if (lanMode && (!options.certPath || !options.keyPath)) {
    throw new Error('LAN mode requires both --cert and --key paths for HTTPS/WSS.');
  }

  let generatedToken: string | undefined;
  let secretToHash = options.secret;
  if (!secretToHash) {
    generatedToken = generateAccessToken(32);
    secretToHash = generatedToken;
  }

  const config: LanTermConfig = {
    lanMode,
    host,
    port,
    tokenHash: hashSecret(secretToHash),
    certPath: options.certPath ? path.resolve(options.certPath) : undefined,
    keyPath: options.keyPath ? path.resolve(options.keyPath) : undefined,
    allowedOrigins: options.allowedOrigins,
    updatedAt: new Date().toISOString(),
  };

  const configPath = saveConfig(config, options.homeDir);
  return { configPath, config, generatedToken };
}

export function sanitizeConfigForDisplay(config: LanTermConfig): Record<string, unknown> {
  return {
    lanMode: config.lanMode,
    host: config.host,
    port: config.port,
    tokenHash: '[REDACTED]',
    certPath: config.certPath ?? null,
    keyPath: config.keyPath ?? null,
    allowedOrigins: config.allowedOrigins ?? null,
    updatedAt: config.updatedAt,
  };
}
