export type LogLevel = 'info' | 'warn' | 'error' | 'debug';

export interface Logger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
  debug(message: string, meta?: Record<string, unknown>): void;
  registerSecret(secret: string): void;
}

const SENSITIVE_KEY_PATTERN = /^(token|password|secret|authorization|cookie|tokenhash|key)$/i;

export class RedactingLogger implements Logger {
  private readonly secrets = new Set<string>();
  private readonly silent: boolean;

  constructor(options: { silent?: boolean } = {}) {
    this.silent = options.silent ?? false;
  }

  public registerSecret(secret: string): void {
    if (secret && secret.length >= 6) {
      this.secrets.add(secret);
    }
  }

  public redactString(input: string): string {
    let out = input
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
      .replace(/("?(?:token|password|secret|authorization)"?\s*[:=]\s*"?)([^"\s,}]+)/gi, '$1[REDACTED]')
      .replace(/scrypt\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+/g, '[REDACTED_HASH]');

    for (const secret of this.secrets) {
      if (out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    return out;
  }

  public sanitizeMeta(meta?: Record<string, unknown>): Record<string, unknown> | undefined {
    if (!meta) return undefined;
    const sanitized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(meta)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        sanitized[key] = '[REDACTED]';
      } else if (typeof value === 'string') {
        sanitized[key] = this.redactString(value);
      } else if (value instanceof Error) {
        sanitized[key] = this.redactString(value.message);
      } else {
        sanitized[key] = value;
      }
    }
    return sanitized;
  }

  public info(message: string, meta?: Record<string, unknown>): void {
    this.write('info', message, meta);
  }

  public warn(message: string, meta?: Record<string, unknown>): void {
    this.write('warn', message, meta);
  }

  public error(message: string, meta?: Record<string, unknown>): void {
    this.write('error', message, meta);
  }

  public debug(message: string, meta?: Record<string, unknown>): void {
    this.write('debug', message, meta);
  }

  private write(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
    if (this.silent) return;
    const cleanMsg = this.redactString(message);
    const cleanMeta = this.sanitizeMeta(meta);
    const line = cleanMeta
      ? `[IsharaTools][${level.toUpperCase()}] ${cleanMsg} ${JSON.stringify(cleanMeta)}`
      : `[IsharaTools][${level.toUpperCase()}] ${cleanMsg}`;

    if (level === 'error') {
      console.error(line);
    } else if (level === 'warn') {
      console.warn(line);
    } else {
      console.log(line);
    }
  }
}
