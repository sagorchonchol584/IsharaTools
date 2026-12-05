import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as pty from 'node-pty';
import type { IDisposable, IPty } from 'node-pty';
import {
  CreateSessionOptions,
  InvalidDimensionsError,
  SessionNotFoundError,
  SessionNotRunningError,
  SessionStartupError,
  TerminalDataEvent,
  TerminalError,
  TerminalErrorEvent,
  TerminalExitEvent,
  TerminalSessionInfo,
  TerminalStatus,
} from './types.js';

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const DEFAULT_TERM_NAME = 'xterm-256color';
const DEFAULT_WINDOWS_SHELL = 'powershell.exe';
const DEFAULT_WINDOWS_ARGS = ['-NoLogo'];
const TERMINATE_TIMEOUT_MS = 3000;

function validateDimensions(cols: number, rows: number): { cols: number; rows: number } {
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) {
    throw new InvalidDimensionsError(cols, rows);
  }
  return { cols, rows };
}

function resolveWorkingDirectory(cwd?: string): string {
  const target = path.resolve(cwd ?? process.cwd());
  let stats: fs.Stats;
  try {
    stats = fs.statSync(target);
  } catch (err) {
    throw new SessionStartupError(`Working directory does not exist: ${target}`, { cause: err });
  }
  if (!stats.isDirectory()) {
    throw new SessionStartupError(`Working directory is not a directory: ${target}`);
  }
  return target;
}

function buildEnvironment(overrides?: Record<string, string | undefined>): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) {
        delete merged[key];
      } else {
        merged[key] = value;
      }
    }
  }
  return merged;
}

export class TerminalSession extends EventEmitter {
  public readonly id: string;
  public readonly shell: string;
  public readonly cwd: string;
  public readonly createdAt: Date;

  private readonly ptyProcess: IPty;
  private readonly disposables: IDisposable[] = [];
  private _cols: number;
  private _rows: number;
  private _status: TerminalStatus = 'running';
  private _exitedAt?: Date;
  private _exitCode?: number;
  private _signal?: number;
  private _error?: string;
  private _terminatingExplicitly = false;
  private _exitPromise: Promise<TerminalExitEvent>;
  private _resolveExit!: (event: TerminalExitEvent) => void;

  constructor(
    id: string,
    shell: string,
    cwd: string,
    cols: number,
    rows: number,
    ptyProcess: IPty
  ) {
    super();
    this.id = id;
    this.shell = shell;
    this.cwd = cwd;
    this._cols = cols;
    this._rows = rows;
    this.createdAt = new Date();
    this.ptyProcess = ptyProcess;

    this._exitPromise = new Promise<TerminalExitEvent>((resolve) => {
      this._resolveExit = resolve;
    });

    this.disposables.push(
      this.ptyProcess.onData((data: string) => {
        this.emit('data', data);
      })
    );

    this.disposables.push(
      this.ptyProcess.onExit(({ exitCode, signal }) => {
        this._exitedAt = new Date();
        this._exitCode = exitCode;
        this._signal = signal;

        const unexpected = !this._terminatingExplicitly && exitCode !== 0;
        if (this._terminatingExplicitly) {
          this._status = 'terminated';
        } else {
          this._status = 'exited';
        }

        this.disposeListeners();

        const event: TerminalExitEvent = {
          sessionId: this.id,
          exitCode,
          signal,
          unexpected,
        };
        this._resolveExit(event);
        this.emit('exit', event);
      })
    );
  }

  public get pid(): number {
    return this.ptyProcess.pid;
  }

  public get cols(): number {
    return this._cols;
  }

  public get rows(): number {
    return this._rows;
  }

  public get status(): TerminalStatus {
    return this._status;
  }

  public getInfo(): TerminalSessionInfo {
    return {
      id: this.id,
      pid: this.ptyProcess.pid,
      shell: this.shell,
      cwd: this.cwd,
      cols: this._cols,
      rows: this._rows,
      status: this._status,
      createdAt: this.createdAt,
      exitedAt: this._exitedAt,
      exitCode: this._exitCode,
      signal: this._signal,
      error: this._error,
    };
  }

  /**
   * Passes raw user input directly to the PTY's standard input.
   */
  public write(data: string): void {
    if (this._status !== 'running') {
      throw new SessionNotRunningError(this.id, this._status);
    }
    try {
      this.ptyProcess.write(data);
    } catch (err) {
      const error = new TerminalError(`Failed to write to session "${this.id}"`, { cause: err });
      this._error = error.message;
      this.emit('error', error);
      throw error;
    }
  }

  /**
   * Resizes the underlying ConPTY pseudo-console.
   */
  public resize(cols: number, rows: number): void {
    const validated = validateDimensions(cols, rows);
    if (this._status !== 'running') {
      throw new SessionNotRunningError(this.id, this._status);
    }
    try {
      this.ptyProcess.resize(validated.cols, validated.rows);
      this._cols = validated.cols;
      this._rows = validated.rows;
    } catch (err) {
      const error = new TerminalError(`Failed to resize session "${this.id}"`, { cause: err });
      this._error = error.message;
      this.emit('error', error);
      throw error;
    }
  }

  /**
   * Explicitly terminates the PowerShell session and cleans up PTY resources.
   */
  public async terminate(timeoutMs: number = TERMINATE_TIMEOUT_MS): Promise<TerminalExitEvent> {
    if (this._status !== 'running') {
      return this._exitPromise;
    }

    this._terminatingExplicitly = true;

    try {
      this.ptyProcess.kill();
    } catch (err) {
      this._status = 'error';
      const error = new TerminalError(`Failed to terminate session "${this.id}"`, { cause: err });
      this._error = error.message;
      this.disposeListeners();
      this.emit('error', error);
      throw error;
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this._exitPromise,
        new Promise<TerminalExitEvent>((resolve) => {
          timer = setTimeout(() => {
            if (this._status === 'running') {
              this._status = 'terminated';
              this._exitedAt = new Date();
              this.disposeListeners();
              const fallbackEvent: TerminalExitEvent = {
                sessionId: this.id,
                exitCode: -1,
                unexpected: false,
              };
              this._resolveExit(fallbackEvent);
              resolve(fallbackEvent);
            }
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private disposeListeners(): void {
    while (this.disposables.length > 0) {
      const disposable = this.disposables.pop();
      try {
        disposable?.dispose();
      } catch {
        // Ignore disposal errors during teardown
      }
    }
  }
}

export class TerminalManager extends EventEmitter {
  private readonly sessions = new Map<string, TerminalSession>();

  /**
   * Creates and starts a new interactive PowerShell PTY session as the current user.
   */
  public create(options: CreateSessionOptions = {}): TerminalSession {
    const id = options.id?.trim() || randomUUID();
    if (this.sessions.has(id)) {
      throw new SessionStartupError(`Terminal session with id "${id}" already exists`);
    }

    const shell = (options.shell ?? DEFAULT_WINDOWS_SHELL).trim();
    if (!shell) {
      throw new SessionStartupError('Shell executable cannot be empty');
    }

    const args = options.args ? [...options.args] : [...DEFAULT_WINDOWS_ARGS];
    const cwd = resolveWorkingDirectory(options.cwd);
    const { cols, rows } = validateDimensions(
      options.cols ?? DEFAULT_COLS,
      options.rows ?? DEFAULT_ROWS
    );
    const env = buildEnvironment(options.env);

    let ptyProcess: IPty;
    try {
      const spawnOptions: pty.IWindowsPtyForkOptions = {
        name: options.name ?? DEFAULT_TERM_NAME,
        cols,
        rows,
        cwd,
        env,
        useConpty: options.useConpty ?? process.platform === 'win32',
      };
      if (process.platform !== 'win32') {
        spawnOptions.encoding = 'utf8';
      }
      ptyProcess = pty.spawn(shell, args, spawnOptions);
    } catch (err) {
      throw new SessionStartupError(`Failed to spawn shell "${shell}" in "${cwd}"`, {
        cause: err,
      });
    }

    const session = new TerminalSession(id, shell, cwd, cols, rows, ptyProcess);
    this.sessions.set(id, session);

    session.on('data', (data: string) => {
      const event: TerminalDataEvent = { sessionId: id, data };
      this.emit('data', event);
    });

    session.on('error', (error: Error) => {
      const event: TerminalErrorEvent = { sessionId: id, error };
      this.emit('error', event);
    });

    session.on('exit', (event: TerminalExitEvent) => {
      this.sessions.delete(id);
      this.emit('exit', event);
    });

    this.emit('created', session.getInfo());
    return session;
  }

  /**
   * Lists all currently active terminal sessions.
   */
  public list(): TerminalSessionInfo[] {
    return Array.from(this.sessions.values(), (session) => session.getInfo());
  }

  /**
   * Retrieves an active terminal session by ID.
   */
  public get(sessionId: string): TerminalSession | undefined {
    return this.sessions.get(sessionId);
  }

  /**
   * Writes raw input to an active terminal session's PTY stdin.
   */
  public write(sessionId: string, data: string): void {
    const session = this.requireSession(sessionId);
    session.write(data);
  }

  /**
   * Resizes an active terminal session.
   */
  public resize(sessionId: string, cols: number, rows: number): void {
    const session = this.requireSession(sessionId);
    session.resize(cols, rows);
    this.emit('resized', session.getInfo());
  }

  /**
   * Explicitly terminates an active terminal session.
   */
  public async terminate(sessionId: string): Promise<TerminalExitEvent> {
    const session = this.requireSession(sessionId);
    const result = await session.terminate();
    this.sessions.delete(sessionId);
    return result;
  }

  /**
   * Terminates all active terminal sessions cleanly.
   */
  public async terminateAll(): Promise<void> {
    const active = Array.from(this.sessions.values());
    await Promise.allSettled(active.map((session) => session.terminate()));
    this.sessions.clear();
  }

  private requireSession(sessionId: string): TerminalSession {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new SessionNotFoundError(sessionId);
    }
    return session;
  }
}
