import { z } from 'zod';
import type { ManagedSessionInfo, SessionAttachMode, SessionKind } from '../session-manager.js';
import type { TerminalSessionInfo } from '../types.js';

export const PROTOCOL_VERSION = 1 as const;
export const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024; // 64 KiB
export const SESSION_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

export const sessionIdSchema = z
  .string()
  .regex(SESSION_ID_REGEX, 'Session ID must be 1-64 alphanumeric, dash, or underscore characters');

export const clientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    v: z.literal(PROTOCOL_VERSION),
    type: z.literal('auth'),
    token: z.string().min(1).max(512),
  }),
  z.object({
    v: z.literal(PROTOCOL_VERSION),
    type: z.literal('session.list'),
  }),
  z.object({
    v: z.literal(PROTOCOL_VERSION),
    type: z.literal('session.create'),
    kind: z.enum(['powershell', 'gemini']).optional(),
    label: z.string().min(1).max(64).optional(),
    cols: z.number().int().min(1).max(500).optional(),
    rows: z.number().int().min(1).max(500).optional(),
    cwd: z.string().min(1).max(512).optional(),
  }),
  z.object({
    v: z.literal(PROTOCOL_VERSION),
    type: z.literal('session.attach'),
    sessionId: sessionIdSchema,
    mode: z.enum(['controller', 'observer']).optional(),
  }),
  z.object({
    v: z.literal(PROTOCOL_VERSION),
    type: z.literal('session.detach'),
    sessionId: sessionIdSchema.optional(),
  }),
  z.object({
    v: z.literal(PROTOCOL_VERSION),
    type: z.literal('session.terminate'),
    sessionId: sessionIdSchema,
  }),
  z.object({
    v: z.literal(PROTOCOL_VERSION),
    type: z.literal('terminal.input'),
    sessionId: sessionIdSchema,
    data: z.string().min(1).max(16384),
  }),
  z.object({
    v: z.literal(PROTOCOL_VERSION),
    type: z.literal('terminal.resize'),
    sessionId: sessionIdSchema,
    cols: z.number().int().min(1).max(500),
    rows: z.number().int().min(1).max(500),
  }),
  z.object({
    v: z.literal(PROTOCOL_VERSION),
    type: z.literal('ping'),
  }),
]);

export type ClientMessage = z.infer<typeof clientMessageSchema>;

export interface SerializedSessionInfo {
  id: string;
  pid: number;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
  status: TerminalSessionInfo['status'];
  createdAt: string;
  exitedAt?: string;
  exitCode?: number;
  signal?: number;
  error?: string;
  kind?: SessionKind;
  label?: string;
  hasController?: boolean;
  observerCount?: number;
}

export type ServerMessage =
  | { v: typeof PROTOCOL_VERSION; type: 'auth.required' }
  | { v: typeof PROTOCOL_VERSION; type: 'auth.ok'; sessionCount: number }
  | { v: typeof PROTOCOL_VERSION; type: 'session.list'; sessions: SerializedSessionInfo[] }
  | {
      v: typeof PROTOCOL_VERSION;
      type: 'session.attached';
      session: SerializedSessionInfo;
      role: SessionAttachMode;
      history?: string;
    }
  | { v: typeof PROTOCOL_VERSION; type: 'session.detached'; sessionId: string }
  | {
      v: typeof PROTOCOL_VERSION;
      type: 'session.role_changed';
      sessionId: string;
      role: SessionAttachMode;
      reason: string;
    }
  | {
      v: typeof PROTOCOL_VERSION;
      type: 'session.status';
      session: SerializedSessionInfo;
      unexpected?: boolean;
    }
  | { v: typeof PROTOCOL_VERSION; type: 'terminal.output'; sessionId: string; data: string }
  | { v: typeof PROTOCOL_VERSION; type: 'error'; code: string; message: string }
  | { v: typeof PROTOCOL_VERSION; type: 'pong' };

export function serializeSessionInfo(
  info: TerminalSessionInfo | ManagedSessionInfo
): SerializedSessionInfo {
  const base: SerializedSessionInfo = {
    id: info.id,
    pid: info.pid,
    shell: info.shell,
    cwd: info.cwd,
    cols: info.cols,
    rows: info.rows,
    status: info.status,
    createdAt: info.createdAt.toISOString(),
    exitedAt: info.exitedAt?.toISOString(),
    exitCode: info.exitCode,
    signal: info.signal,
    error: info.error,
  };
  if ('kind' in info) {
    base.kind = info.kind;
    base.label = info.label;
    base.hasController = info.controllerClientId !== null;
    base.observerCount = info.observerCount;
  }
  return base;
}

export type ParseResult =
  | { ok: true; message: ClientMessage }
  | { ok: false; code: 'MESSAGE_TOO_LARGE' | 'INVALID_JSON' | 'INVALID_SCHEMA'; error: string };

export function parseClientMessage(
  raw: Buffer | ArrayBuffer | Buffer[] | string,
  maxBytes: number = DEFAULT_MAX_MESSAGE_BYTES
): ParseResult {
  let byteLength: number;
  let text: string;

  if (typeof raw === 'string') {
    byteLength = Buffer.byteLength(raw, 'utf8');
    text = raw;
  } else if (Buffer.isBuffer(raw)) {
    byteLength = raw.byteLength;
    text = raw.toString('utf8');
  } else if (Array.isArray(raw)) {
    const joined = Buffer.concat(raw);
    byteLength = joined.byteLength;
    text = joined.toString('utf8');
  } else {
    const buf = Buffer.from(raw);
    byteLength = buf.byteLength;
    text = buf.toString('utf8');
  }

  if (byteLength > maxBytes) {
    return {
      ok: false,
      code: 'MESSAGE_TOO_LARGE',
      error: `Message size ${byteLength} bytes exceeds maximum allowed ${maxBytes} bytes.`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      code: 'INVALID_JSON',
      error: 'Malformed JSON payload.',
    };
  }

  const result = clientMessageSchema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue?.path?.join('.') || 'payload';
    return {
      ok: false,
      code: 'INVALID_SCHEMA',
      error: `Invalid protocol message at "${path}": ${issue?.message ?? 'schema mismatch'}`,
    };
  }

  return { ok: true, message: result.data };
}
