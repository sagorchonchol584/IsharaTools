export type TerminalStatus = 'starting' | 'running' | 'exited' | 'terminated' | 'error';

export interface CreateSessionOptions {
  /** Optional custom session identifier. Defaults to a generated UUID. */
  id?: string;
  /** Executable to spawn. Defaults to Windows PowerShell (`powershell.exe`). */
  shell?: string;
  /** Arguments passed directly to the executable (never concatenated into a shell string). */
  args?: string[];
  /** Working directory for the session. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Environment variables merged over `process.env` when provided. */
  env?: Record<string, string | undefined>;
  /** Initial terminal column count. Defaults to 80. */
  cols?: number;
  /** Initial terminal row count. Defaults to 24. */
  rows?: number;
  /** Terminal name exposed via `$TERM`. Defaults to `xterm-256color`. */
  name?: string;
  /** Explicitly enable Windows ConPTY. Defaults to `true` on Windows. */
  useConpty?: boolean;
}

export interface TerminalSessionInfo {
  id: string;
  pid: number;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
  status: TerminalStatus;
  createdAt: Date;
  exitedAt?: Date;
  exitCode?: number;
  signal?: number;
  error?: string;
}

export interface TerminalDataEvent {
  sessionId: string;
  data: string;
}

export interface TerminalExitEvent {
  sessionId: string;
  exitCode: number;
  signal?: number;
  unexpected: boolean;
}

export interface TerminalErrorEvent {
  sessionId: string;
  error: Error;
}

export class TerminalError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class SessionNotFoundError extends TerminalError {
  constructor(sessionId: string) {
    super(`Terminal session not found: ${sessionId}`);
  }
}

export class SessionNotRunningError extends TerminalError {
  constructor(sessionId: string, status: TerminalStatus) {
    super(`Terminal session "${sessionId}" is not running (status: ${status})`);
  }
}

export class SessionStartupError extends TerminalError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export class InvalidDimensionsError extends TerminalError {
  constructor(cols: number, rows: number) {
    super(`Invalid terminal dimensions: cols=${cols}, rows=${rows}. Both must be positive integers.`);
  }
}
