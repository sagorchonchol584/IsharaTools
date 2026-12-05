import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { TerminalManager, TerminalSession } from './terminal-manager.js';
import {
  SessionNotFoundError,
  TerminalError,
  type CreateSessionOptions,
  type TerminalExitEvent,
  type TerminalSessionInfo,
} from './types.js';

export type SessionKind = 'powershell' | 'gemini';
export type SessionAttachMode = 'controller' | 'observer';

export const DEFAULT_SCROLLBACK_BYTES = 128 * 1024; // 128 KiB bounded history

export class SessionAccessDeniedError extends TerminalError {
  constructor(sessionId: string) {
    super(`Access denied for session "${sessionId}".`);
  }
}

export class ReadonlyObserverError extends TerminalError {
  constructor(sessionId: string) {
    super(`Client is a readonly observer on session "${sessionId}" and cannot send input or resize.`);
  }
}

export interface ManagedSessionInfo extends TerminalSessionInfo {
  kind: SessionKind;
  label: string;
  ownerPrincipal: string;
  controllerClientId: string | null;
  observerCount: number;
}

export interface PersistedSessionMetadata {
  id: string;
  pid: number;
  kind: SessionKind;
  label: string;
  ownerPrincipal: string;
  cwd: string;
  cols: number;
  rows: number;
  status: TerminalSessionInfo['status'];
  createdAt: string;
  exitedAt?: string;
  exitCode?: number;
}

export interface CreateManagedSessionOptions extends Omit<CreateSessionOptions, 'id'> {
  kind?: SessionKind;
  label?: string;
  ownerPrincipal?: string;
  /** Command launched inside PowerShell when `kind === 'gemini'`. Defaults to `'gemini'`. */
  geminiCommand?: string;
}

export interface SessionManagerOptions {
  terminalManager?: TerminalManager;
  maxScrollbackBytes?: number;
  /** Optional path to persist safe session metadata (no tokens or terminal output). */
  metadataPath?: string;
  /** Default command to launch Gemini CLI inside PowerShell. Defaults to `'gemini'`. */
  defaultGeminiCommand?: string;
}

class ScrollbackBuffer {
  private chunks: string[] = [];
  private totalBytes = 0;

  constructor(private readonly maxBytes: number) {}

  public append(chunk: string): void {
    if (!chunk) return;
    const chunkBytes = Buffer.byteLength(chunk, 'utf8');
    this.chunks.push(chunk);
    this.totalBytes += chunkBytes;

    while (this.totalBytes > this.maxBytes && this.chunks.length > 1) {
      const removed = this.chunks.shift();
      if (removed) {
        this.totalBytes -= Buffer.byteLength(removed, 'utf8');
      }
    }

    if (this.totalBytes > this.maxBytes && this.chunks.length === 1) {
      const buf = Buffer.from(this.chunks[0], 'utf8');
      const sliced = buf.subarray(buf.byteLength - this.maxBytes).toString('utf8');
      this.chunks[0] = sliced;
      this.totalBytes = Buffer.byteLength(sliced, 'utf8');
    }
  }

  public getText(): string {
    return this.chunks.join('');
  }
}

interface SessionRecord {
  session: TerminalSession;
  kind: SessionKind;
  label: string;
  ownerPrincipal: string;
  controllerClientId: string | null;
  observers: Set<string>;
  scrollback: ScrollbackBuffer;
  detachDataListener: () => void;
}

export class SessionManager extends EventEmitter {
  public readonly terminalManager: TerminalManager;
  private readonly maxScrollbackBytes: number;
  private readonly metadataPath?: string;
  private readonly defaultGeminiCommand: string;
  private readonly records = new Map<string, SessionRecord>();

  constructor(options: SessionManagerOptions = {}) {
    super();
    this.terminalManager = options.terminalManager ?? new TerminalManager();
    this.maxScrollbackBytes = options.maxScrollbackBytes ?? DEFAULT_SCROLLBACK_BYTES;
    this.metadataPath = options.metadataPath;
    this.defaultGeminiCommand = options.defaultGeminiCommand ?? 'gemini';

    for (const info of this.terminalManager.list()) {
      const existing = this.terminalManager.get(info.id);
      if (existing) {
        this.registerSession(existing, 'powershell', 'PowerShell', 'default');
      }
    }
  }

  /**
   * Generates a 24-byte (32-char base64url) unguessable session identifier.
   */
  public static generateSessionId(): string {
    return randomBytes(24).toString('base64url');
  }

  public createSession(options: CreateManagedSessionOptions = {}): ManagedSessionInfo {
    const id = SessionManager.generateSessionId();
    const kind: SessionKind = options.kind ?? 'powershell';
    const ownerPrincipal = options.ownerPrincipal ?? 'default';
    const label = options.label?.trim() || (kind === 'gemini' ? 'Gemini CLI' : 'PowerShell');

    const session = this.terminalManager.create({
      id,
      shell: options.shell,
      args: options.args,
      cwd: options.cwd,
      env: options.env,
      cols: options.cols,
      rows: options.rows,
      name: options.name,
      useConpty: options.useConpty,
    });

    const record = this.registerSession(session, kind, label, ownerPrincipal);

    if (kind === 'gemini') {
      const cmd = (options.geminiCommand ?? this.defaultGeminiCommand).trim();
      if (!cmd || /[\r\n]/.test(cmd)) {
        void session.terminate();
        this.records.delete(id);
        throw new TerminalError('Invalid Gemini CLI launch command.');
      }
      this.launchCommandAfterPrompt(session, cmd);
    }

    this.persistSafeMetadata();
    return this.toManagedInfo(record);
  }

  private registerSession(
    session: TerminalSession,
    kind: SessionKind,
    label: string,
    ownerPrincipal: string
  ): SessionRecord {
    const scrollback = new ScrollbackBuffer(this.maxScrollbackBytes);
    const onData = (data: string): void => {
      scrollback.append(data);
    };
    session.on('data', onData);

    const record: SessionRecord = {
      session,
      kind,
      label,
      ownerPrincipal,
      controllerClientId: null,
      observers: new Set<string>(),
      scrollback,
      detachDataListener: () => {
        session.off('data', onData);
      },
    };

    this.records.set(session.id, record);

    session.once('exit', (event: TerminalExitEvent) => {
      record.detachDataListener();
      this.records.delete(session.id);
      this.persistSafeMetadata();
      this.emit('session.exit', {
        info: this.toManagedInfo(record),
        event,
      });
    });

    return record;
  }

  public listSessions(principalId = 'default'): ManagedSessionInfo[] {
    const results: ManagedSessionInfo[] = [];
    for (const record of this.records.values()) {
      if (record.ownerPrincipal === principalId) {
        results.push(this.toManagedInfo(record));
      }
    }
    return results;
  }

  public getSession(sessionId: string, principalId = 'default'): TerminalSession {
    return this.requireAuthorizedRecord(sessionId, principalId).session;
  }

  public getSessionInfo(sessionId: string, principalId = 'default'): ManagedSessionInfo {
    return this.toManagedInfo(this.requireAuthorizedRecord(sessionId, principalId));
  }

  public attachClient(
    sessionId: string,
    clientId: string,
    principalId = 'default',
    requestedMode: SessionAttachMode = 'controller'
  ): {
    session: TerminalSession;
    info: ManagedSessionInfo;
    history: string;
    role: SessionAttachMode;
    previousControllerId: string | null;
  } {
    const record = this.requireAuthorizedRecord(sessionId, principalId);
    let previousControllerId: string | null = null;

    if (requestedMode === 'controller') {
      if (record.controllerClientId && record.controllerClientId !== clientId) {
        previousControllerId = record.controllerClientId;
        record.observers.add(previousControllerId);
      }
      record.observers.delete(clientId);
      record.controllerClientId = clientId;
    } else {
      if (record.controllerClientId === clientId) {
        record.controllerClientId = null;
      }
      record.observers.add(clientId);
    }

    return {
      session: record.session,
      info: this.toManagedInfo(record),
      history: record.scrollback.getText(),
      role: requestedMode,
      previousControllerId,
    };
  }

  public detachClient(sessionId: string, clientId: string): void {
    const record = this.records.get(sessionId);
    if (!record) return;
    if (record.controllerClientId === clientId) {
      record.controllerClientId = null;
    }
    record.observers.delete(clientId);
  }

  public writeInput(
    sessionId: string,
    clientId: string,
    principalId: string,
    data: string
  ): void {
    const record = this.requireAuthorizedRecord(sessionId, principalId);
    if (record.controllerClientId !== clientId) {
      throw new ReadonlyObserverError(sessionId);
    }
    record.session.write(data);
  }

  public resizeSession(
    sessionId: string,
    clientId: string,
    principalId: string,
    cols: number,
    rows: number
  ): ManagedSessionInfo {
    const record = this.requireAuthorizedRecord(sessionId, principalId);
    if (record.controllerClientId !== clientId) {
      throw new ReadonlyObserverError(sessionId);
    }
    record.session.resize(cols, rows);
    this.persistSafeMetadata();
    return this.toManagedInfo(record);
  }

  public async terminateSession(
    sessionId: string,
    principalId = 'default'
  ): Promise<TerminalExitEvent> {
    const record = this.requireAuthorizedRecord(sessionId, principalId);
    const result = await this.terminalManager.terminate(record.session.id);
    this.records.delete(sessionId);
    this.persistSafeMetadata();
    return result;
  }

  public async terminateAll(): Promise<void> {
    for (const record of this.records.values()) {
      record.detachDataListener();
    }
    await this.terminalManager.terminateAll();
    this.records.clear();
    this.persistSafeMetadata();
  }

  /**
   * Reads previously persisted safe session metadata (contains no credentials or terminal output).
   */
  public readPersistedMetadata(): PersistedSessionMetadata[] {
    if (!this.metadataPath || !fs.existsSync(this.metadataPath)) {
      return [];
    }
    try {
      const raw = fs.readFileSync(this.metadataPath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as PersistedSessionMetadata[]) : [];
    } catch {
      return [];
    }
  }

  private launchCommandAfterPrompt(session: TerminalSession, command: string): void {
    let launched = false;
    let buffer = '';

    const triggerLaunch = (): void => {
      if (launched || session.status !== 'running') return;
      launched = true;
      clearTimeout(fallbackTimer);
      session.off('data', onData);
      session.write(`${command}\r`);
    };

    const onData = (chunk: string): void => {
      buffer += chunk;
      const clean = buffer.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
      if (/PS [^\r\n>]*>\s*$/.test(clean)) {
        triggerLaunch();
      }
    };

    const fallbackTimer = setTimeout(triggerLaunch, 1500);
    session.on('data', onData);
  }

  private requireAuthorizedRecord(sessionId: string, principalId: string): SessionRecord {
    const record = this.records.get(sessionId);
    if (!record) {
      throw new SessionNotFoundError(sessionId);
    }
    if (record.ownerPrincipal !== principalId) {
      throw new SessionAccessDeniedError(sessionId);
    }
    return record;
  }

  private toManagedInfo(record: SessionRecord): ManagedSessionInfo {
    return {
      ...record.session.getInfo(),
      kind: record.kind,
      label: record.label,
      ownerPrincipal: record.ownerPrincipal,
      controllerClientId: record.controllerClientId,
      observerCount: record.observers.size,
    };
  }

  private persistSafeMetadata(): void {
    if (!this.metadataPath) return;
    try {
      const dir = path.dirname(this.metadataPath);
      fs.mkdirSync(dir, { recursive: true });
      const entries: PersistedSessionMetadata[] = Array.from(this.records.values(), (r) => {
        const info = r.session.getInfo();
        return {
          id: info.id,
          pid: info.pid,
          kind: r.kind,
          label: r.label,
          ownerPrincipal: r.ownerPrincipal,
          cwd: info.cwd,
          cols: info.cols,
          rows: info.rows,
          status: info.status,
          createdAt: info.createdAt.toISOString(),
          exitedAt: info.exitedAt?.toISOString(),
          exitCode: info.exitCode,
        };
      });
      fs.writeFileSync(this.metadataPath, JSON.stringify(entries, null, 2), 'utf8');
    } catch {
      // Metadata persistence is best-effort and must not crash active PTYs
    }
  }
}
