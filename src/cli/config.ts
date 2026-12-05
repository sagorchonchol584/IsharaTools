import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { generateAccessToken, hashSecret } from '../server/auth.js';
import { resolveBindHost } from '../server/network-guard.js';

export interface IsharaToolsConfig {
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

export function getIsharaToolsHome(overrideHome?: string): string {
  return path.resolve(
    overrideHome ?? process.env.ISHARATOOLS_HOME ?? path.join(os.homedir(), '.isharatools')
  );
}

export function getConfigPath(homeDir?: string): string {
  return path.join(getIsharaToolsHome(homeDir), 'config.json');
}

export function getPidFilePath(homeDir?: string): string {
  return path.join(getIsharaToolsHome(homeDir), 'isharatools.pid');
}

export function getMetadataPath(homeDir?: string): string {
  return path.join(getIsharaToolsHome(homeDir), 'sessions.json');
}

export function getLogFilePath(homeDir?: string): string {
  return path.join(getIsharaToolsHome(homeDir), 'isharatools-server.log');
}

export function loadConfig(homeDir?: string): IsharaToolsConfig | null {
  const cfgPath = getConfigPath(homeDir);
  if (!fs.existsSync(cfgPath)) {
    return null;
  }
  const raw = fs.readFileSync(cfgPath, 'utf8');
  return JSON.parse(raw) as IsharaToolsConfig;
}

export function saveConfig(config: IsharaToolsConfig, homeDir?: string): string {
  const home = getIsharaToolsHome(homeDir);
  fs.mkdirSync(home, { recursive: true });
  const cfgPath = getConfigPath(home);
  fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
  return cfgPath;
}

export function initConfig(options: InitConfigOptions = {}): {
  configPath: string;
  config: IsharaToolsConfig;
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

  const config: IsharaToolsConfig = {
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

export function sanitizeConfigForDisplay(config: IsharaToolsConfig): Record<string, unknown> {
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
