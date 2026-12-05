import * as net from 'node:net';
import * as os from 'node:os';

export class NetworkBindingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NetworkBindingError';
  }
}

export interface LanInterfaceInfo {
  name: string;
  address: string;
  netmask: string;
}

/**
 * Returns true if the IPv4 address is in an RFC 1918 private LAN range:
 * - 10.0.0.0/8
 * - 172.16.0.0/12
 * - 192.168.0.0/16
 */
export function isPrivateLanIPv4(ip: string): boolean {
  if (net.isIPv4(ip) === false) {
    return false;
  }
  const parts = ip.split('.').map((octet) => Number.parseInt(octet, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

/**
 * Lists active local non-internal private IPv4 LAN interfaces on this Windows host.
 */
export function listPrivateLanInterfaces(): LanInterfaceInfo[] {
  const interfaces = os.networkInterfaces();
  const results: LanInterfaceInfo[] = [];

  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal) continue;
      if (entry.family === 'IPv4' && isPrivateLanIPv4(entry.address)) {
        results.push({
          name,
          address: entry.address,
          netmask: entry.netmask,
        });
      }
    }
  }
  return results;
}

/**
 * Validates and resolves the bind host according to localhost-by-default and opt-in LAN rules.
 */
export function resolveBindHost(options: { lanMode: boolean; host?: string }): string {
  const { lanMode, host } = options;

  if (!lanMode) {
    if (!host) {
      return '127.0.0.1';
    }
    if (!isLoopbackHost(host)) {
      throw new NetworkBindingError(
        `Refusing to bind to "${host}" while LAN mode is disabled. Bind to localhost (127.0.0.1) or explicitly enable LAN mode.`
      );
    }
    return host.trim().toLowerCase() === 'localhost' ? '127.0.0.1' : host.trim();
  }

  // LAN mode is explicitly enabled
  const lanInterfaces = listPrivateLanInterfaces();
  if (lanInterfaces.length === 0) {
    throw new NetworkBindingError(
      'LAN mode enabled, but no active private IPv4 (RFC 1918) network interface was found.'
    );
  }

  if (!host) {
    if (lanInterfaces.length > 1) {
      const available = lanInterfaces.map((i) => `${i.name} (${i.address})`).join(', ');
      throw new NetworkBindingError(
        `Multiple private LAN interfaces detected (${available}). Specify a single private LAN IP explicitly.`
      );
    }
    return lanInterfaces[0].address;
  }

  const trimmed = host.trim();
  if (trimmed === '0.0.0.0' || trimmed === '::') {
    throw new NetworkBindingError(
      `Wildcard bind address "${trimmed}" is forbidden. Select a specific private LAN interface.`
    );
  }

  if (!isPrivateLanIPv4(trimmed)) {
    throw new NetworkBindingError(
      `Refusing to bind to "${trimmed}" in LAN mode: only RFC 1918 private IPv4 addresses are allowed.`
    );
  }

  const matchesLocalInterface = lanInterfaces.some((iface) => iface.address === trimmed);
  if (!matchesLocalInterface) {
    throw new NetworkBindingError(
      `Address "${trimmed}" does not match any active local private LAN interface on this host.`
    );
  }

  return trimmed;
}

/**
 * Validates the WebSocket Origin header against a list of allowed local/LAN origins.
 */
export function isOriginAllowed(
  originHeader: string | undefined,
  allowedOrigins: readonly string[]
): boolean {
  if (!originHeader || originHeader === 'null') {
    return false;
  }
  let normalized: string;
  try {
    normalized = new URL(originHeader).origin;
  } catch {
    return false;
  }
  return allowedOrigins.includes(normalized);
}
