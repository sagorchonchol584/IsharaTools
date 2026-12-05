import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const SCRYPT_KEYLEN = 64;
const SCRYPT_PREFIX = 'scrypt';

/**
 * Generates a cryptographically strong random access token (URL-safe base64).
 */
export function generateAccessToken(byteLength = 32): string {
  return randomBytes(byteLength).toString('base64url');
}

/**
 * Hashes a token or password using scrypt with a random 16-byte salt.
 * Format: `scrypt$<saltBase64>$<hashBase64>`
 */
export function hashSecret(secret: string): string {
  if (!secret || secret.length < 8) {
    throw new Error('Secret must be at least 8 characters long.');
  }
  const salt = randomBytes(16);
  const derived = scryptSync(secret, salt, SCRYPT_KEYLEN);
  return `${SCRYPT_PREFIX}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

/**
 * Verifies a candidate token/password against a stored scrypt hash using constant-time comparison.
 */
export function verifySecret(candidate: string, storedHash: string): boolean {
  if (typeof candidate !== 'string' || candidate.length === 0) {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== SCRYPT_PREFIX) {
    return false;
  }
  const [, saltB64, expectedB64] = parts;
  if (!saltB64 || !expectedB64) {
    return false;
  }
  const salt = Buffer.from(saltB64, 'base64');
  const expected = Buffer.from(expectedB64, 'base64');
  if (salt.length < 16 || expected.length !== SCRYPT_KEYLEN) {
    return false;
  }
  const actual = scryptSync(candidate, salt, SCRYPT_KEYLEN);
  return timingSafeEqual(actual, expected);
}

interface FailureRecord {
  count: number;
  windowStart: number;
  lockedUntil: number;
}

/**
 * Per-IP authentication failure rate limiter.
 */
export class AuthRateLimiter {
  private readonly records = new Map<string, FailureRecord>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly lockoutMs: number;

  constructor(options: { maxFailures?: number; windowMs?: number; lockoutMs?: number } = {}) {
    this.maxFailures = options.maxFailures ?? 5;
    this.windowMs = options.windowMs ?? 60_000;
    this.lockoutMs = options.lockoutMs ?? 60_000;
  }

  public isLocked(ip: string, now = Date.now()): boolean {
    const rec = this.records.get(ip);
    if (!rec) return false;
    if (rec.lockedUntil > now) {
      return true;
    }
    if (now - rec.windowStart > this.windowMs) {
      this.records.delete(ip);
      return false;
    }
    return false;
  }

  public recordFailure(ip: string, now = Date.now()): boolean {
    const rec = this.records.get(ip);
    if (!rec || now - rec.windowStart > this.windowMs) {
      const next: FailureRecord = { count: 1, windowStart: now, lockedUntil: 0 };
      if (this.maxFailures <= 1) {
        next.lockedUntil = now + this.lockoutMs;
      }
      this.records.set(ip, next);
      return next.lockedUntil > now;
    }

    rec.count += 1;
    if (rec.count >= this.maxFailures) {
      rec.lockedUntil = now + this.lockoutMs;
      return true;
    }
    return false;
  }

  public recordSuccess(ip: string): void {
    this.records.delete(ip);
  }
}
