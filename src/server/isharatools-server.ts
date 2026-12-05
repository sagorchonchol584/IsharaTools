import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as path from 'node:path';
import type { Duplex } from 'node:stream';
import express, { type Express, type Request, type Response } from 'express';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { SessionManager, type SessionAttachMode } from '../session-manager.js';
import { TerminalManager, TerminalSession } from '../terminal-manager.js';
import { TerminalError, type TerminalExitEvent } from '../types.js';
import { AuthRateLimiter, generateAccessToken, hashSecret, verifySecret } from './auth.js';
import { RedactingLogger, type Logger } from './logger.js';
import { isOriginAllowed, resolveBindHost } from './network-guard.js';
import {
  DEFAULT_MAX_MESSAGE_BYTES,
  PROTOCOL_VERSION,
  parseClientMessage,
  serializeSessionInfo,
  type ServerMessage,
} from './protocol.js';

export interface TlsCredentials {
  cert: string | Buffer;
  key: string | Buffer;
}

export interface IsharaToolsServerOptions {
  terminalManager?: TerminalManager;
  sessionManager?: SessionManager;
  port?: number;
  lanMode?: boolean;
  host?: string;
  /** Pre-hashed scrypt credential (`scrypt$<salt>$<hash>`). If omitted, a random token is generated. */
  tokenHash?: string;
  /** Optional map of principalId -> scrypt hash for multi-user per-session authorization. */
  principalHashes?: Record<string, string>;
  /** Explicit list of allowed WebSocket Origin values (e.g. `https://192.168.1.50:8443`). */
  allowedOrigins?: string[];
  /** TLS certificate & key. Mandatory when `lanMode` is `true`. */
  tls?: TlsCredentials;
  wsPath?: string;
  maxConnections?: number;
  maxMessageBytes?: number;
  maxMessagesPerSecond?: number;
  authTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  publicDir?: string;
  logger?: Logger;
}

export interface IsharaToolsServerStartResult {
  host: string;
  port: number;
  protocol: 'http' | 'https';
  wsProtocol: 'ws' | 'wss';
  wsPath: string;
  allowedOrigins: string[];
  /** Present only if the server generated a random one-time access token for this run. */
  generatedToken?: string;
}

interface ClientContext {
  clientId: string;
  principalId: string;
  ws: WebSocket;
  remoteIp: string;
  authenticated: boolean;
  isAlive: boolean;
  attachedSessionId: string | null;
  detachHandlers: (() => void) | null;
  authTimer: NodeJS.Timeout | null;
  msgWindowStart: number;
  msgCountInWindow: number;
}

export class IsharaToolsServer {
  public readonly terminalManager: TerminalManager;
  public readonly sessionManager: SessionManager;
  private readonly app: Express;
  private readonly lanMode: boolean;
  private readonly configuredHost?: string;
  private readonly configuredPort: number;
  private readonly tls?: TlsCredentials;
  private readonly wsPath: string;
  private readonly maxConnections: number;
  private readonly maxMessageBytes: number;
  private readonly maxMessagesPerSecond: number;
  private readonly authTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly publicDir: string;
  private readonly logger: Logger;
  private readonly authRateLimiter = new AuthRateLimiter();

  private readonly principalHashes: Map<string, string>;
  private readonly generatedToken?: string;

  private httpServer: http.Server | https.Server | null = null;
  private wss: WebSocketServer | null = null;
  private readonly contexts = new Map<WebSocket, ClientContext>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private allowedOrigins: string[] = [];
  private boundHost = '';
  private boundPort = 0;

  constructor(options: IsharaToolsServerOptions = {}) {
    if (options.sessionManager) {
      this.sessionManager = options.sessionManager;
      this.terminalManager = options.sessionManager.terminalManager;
    } else {
      this.terminalManager = options.terminalManager ?? new TerminalManager();
      this.sessionManager = new SessionManager({ terminalManager: this.terminalManager });
    }
    this.lanMode = options.lanMode ?? false;
    this.configuredHost = options.host;
    this.configuredPort = options.port ?? (this.lanMode ? 8443 : 3000);
    this.tls = options.tls;
    this.wsPath = options.wsPath ?? '/ws';
    this.maxConnections = options.maxConnections ?? 10;
    this.maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
    this.maxMessagesPerSecond = options.maxMessagesPerSecond ?? 200;
    this.authTimeoutMs = options.authTimeoutMs ?? 5000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000;
    this.publicDir = options.publicDir ?? path.resolve(__dirname, '../../public');
    this.logger = options.logger ?? new RedactingLogger();

    if (this.lanMode && !this.tls) {
      throw new Error(
        'TLS certificate and key are required when LAN mode is enabled (HTTPS/WSS only).'
      );
    }

    this.principalHashes = new Map<string, string>();
    if (options.principalHashes && Object.keys(options.principalHashes).length > 0) {
      for (const [principalId, hash] of Object.entries(options.principalHashes)) {
        this.principalHashes.set(principalId, hash);
      }
    } else if (options.tokenHash) {
      this.principalHashes.set('default', options.tokenHash);
    } else {
      const token = generateAccessToken(32);
      this.generatedToken = token;
      this.principalHashes.set('default', hashSecret(token));
      this.logger.registerSecret(token);
    }

    if (options.allowedOrigins) {
      this.allowedOrigins = [...options.allowedOrigins];
    }

    this.app = this.createExpressApp();
  }

  public async start(): Promise<IsharaToolsServerStartResult> {
    if (this.httpServer) {
      throw new Error('IsharaToolsServer is already running.');
    }

    const bindHost = resolveBindHost({
      lanMode: this.lanMode,
      host: this.configuredHost,
    });

    const server = this.tls
      ? https.createServer({ cert: this.tls.cert, key: this.tls.key }, this.app)
      : http.createServer(this.app);

    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.maxMessageBytes,
    });

    this.httpServer = server;
    this.wss = wss;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.configuredPort, bindHost, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to resolve bound server address.');
    }
    this.boundHost = addr.address;
    this.boundPort = addr.port;

    const protocol: 'http' | 'https' = this.tls ? 'https' : 'http';
    const wsProtocol: 'ws' | 'wss' = this.tls ? 'wss' : 'ws';

    if (this.allowedOrigins.length === 0) {
      this.allowedOrigins = this.buildDefaultAllowedOrigins(protocol, this.boundHost, this.boundPort);
    }

    server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });

    wss.on('connection', (ws, req) => {
      this.handleConnection(ws, req);
    });

    this.startHeartbeat();

    this.logger.info('Server started', {
      protocol,
      wsProtocol,
      host: this.boundHost,
      port: this.boundPort,
      lanMode: this.lanMode,
      wsPath: this.wsPath,
    });

    return {
      host: this.boundHost,
      port: this.boundPort,
      protocol,
      wsProtocol,
      wsPath: this.wsPath,
      allowedOrigins: [...this.allowedOrigins],
      generatedToken: this.generatedToken,
    };
  }

  public async stop(options: { terminateSessions?: boolean } = {}): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    if (this.wss) {
      for (const client of this.wss.clients) {
        try {
          client.close(1001, 'Server shutting down');
        } catch {
          client.terminate();
        }
      }
      await new Promise<void>((resolve) => {
        this.wss?.close(() => resolve());
      });
      this.wss = null;
    }

    if (this.httpServer) {
      await new Promise<void>((resolve) => {
        this.httpServer?.close(() => resolve());
      });
      this.httpServer = null;
    }

    if (options.terminateSessions) {
      await this.sessionManager.terminateAll();
    }

    this.logger.info('Server stopped');
  }

  private createExpressApp(): Express {
    const app = express();
    app.disable('x-powered-by');

    app.use((_req, res, next) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
      );
      next();
    });

    app.get('/health', (_req: Request, res: Response) => {
      res.json({
        status: 'ok',
        protocolVersion: PROTOCOL_VERSION,
        lanMode: this.lanMode,
        tls: Boolean(this.tls),
        activeSessions: this.terminalManager.list().length,
      });
    });

    if (fs.existsSync(path.join(this.publicDir, 'index.html'))) {
      app.use(express.static(this.publicDir));
    }

    app.get('/', (_req: Request, res: Response) => {
      res.json({
        service: 'IsharaTools',
        phase: 3,
        status: 'running',
        wsPath: this.wsPath,
      });
    });

    return app;
  }

  private buildDefaultAllowedOrigins(
    protocol: 'http' | 'https',
    host: string,
    port: number
  ): string[] {
    const origins = new Set<string>([`${protocol}://${host}:${port}`]);
    if (!this.lanMode) {
      origins.add(`${protocol}://localhost:${port}`);
      origins.add(`${protocol}://127.0.0.1:${port}`);
    }
    return Array.from(origins);
  }

  private handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const wss = this.wss;
    if (!wss) {
      socket.destroy();
      return;
    }

    const rawUrl = req.url ?? '/';
    const parsedUrl = new URL(rawUrl, 'http://localhost');
    if (parsedUrl.pathname !== this.wsPath) {
      this.rejectUpgrade(socket, 404, 'Not Found');
      return;
    }

    if (parsedUrl.searchParams.has('token')) {
      this.logger.warn('Rejected WebSocket upgrade containing token in query string');
      this.rejectUpgrade(socket, 400, 'Token must not be passed in URL query string');
      return;
    }

    const origin = req.headers.origin;
    if (!isOriginAllowed(origin, this.allowedOrigins)) {
      this.logger.warn('Rejected WebSocket upgrade from untrusted origin', {
        origin: origin ?? '(missing)',
      });
      this.rejectUpgrade(socket, 403, 'Untrusted Origin');
      return;
    }

    if (wss.clients.size >= this.maxConnections) {
      this.logger.warn('Rejected WebSocket upgrade: connection limit reached', {
        maxConnections: this.maxConnections,
      });
      this.rejectUpgrade(socket, 429, 'Too Many Connections');
      return;
    }

    const remoteIp = req.socket.remoteAddress ?? 'unknown';
    if (this.authRateLimiter.isLocked(remoteIp)) {
      this.logger.warn('Rejected WebSocket upgrade: IP temporarily locked after auth failures', {
        remoteIp,
      });
      this.rejectUpgrade(socket, 429, 'Too Many Failed Authentication Attempts');
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  }

  private rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
    socket.write(`HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }

  private handleConnection(ws: WebSocket, req: http.IncomingMessage): void {
    const remoteIp = req.socket.remoteAddress ?? 'unknown';
    const ctx: ClientContext = {
      clientId: randomUUID(),
      principalId: 'default',
      ws,
      remoteIp,
      authenticated: false,
      isAlive: true,
      attachedSessionId: null,
      detachHandlers: null,
      authTimer: null,
      msgWindowStart: Date.now(),
      msgCountInWindow: 0,
    };
    this.contexts.set(ws, ctx);

    ws.on('pong', () => {
      ctx.isAlive = true;
    });

    ws.on('error', (err) => {
      this.logger.warn('WebSocket error', { remoteIp, error: err.message });
    });

    ws.on('close', () => {
      this.cleanupClient(ctx);
    });

    // Optional Bearer token on WebSocket upgrade header
    const authHeader = req.headers.authorization;
    if (authHeader) {
      const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      const principalId = match ? this.authenticateToken(match[1]) : null;
      if (principalId) {
        this.authRateLimiter.recordSuccess(remoteIp);
        ctx.authenticated = true;
        ctx.principalId = principalId;
        this.send(ws, {
          v: PROTOCOL_VERSION,
          type: 'auth.ok',
          sessionCount: this.sessionManager.listSessions(principalId).length,
        });
      } else {
        this.authRateLimiter.recordFailure(remoteIp);
        this.sendError(ws, 'AUTH_FAILED', 'Invalid authentication token.');
        ws.close(4001, 'Authentication failed');
        return;
      }
    } else {
      this.send(ws, { v: PROTOCOL_VERSION, type: 'auth.required' });
      ctx.authTimer = setTimeout(() => {
        if (!ctx.authenticated && ws.readyState === WebSocket.OPEN) {
          this.sendError(ws, 'AUTH_TIMEOUT', 'Authentication timed out.');
          ws.close(4001, 'Authentication timeout');
        }
      }, this.authTimeoutMs);
    }

    ws.on('message', (raw: RawData) => {
      this.handleMessage(ctx, raw);
    });
  }

  private handleMessage(ctx: ClientContext, raw: RawData): void {
    // Per-connection rate limiting
    const now = Date.now();
    if (now - ctx.msgWindowStart >= 1000) {
      ctx.msgWindowStart = now;
      ctx.msgCountInWindow = 0;
    }
    ctx.msgCountInWindow += 1;
    if (ctx.msgCountInWindow > this.maxMessagesPerSecond) {
      this.sendError(ctx.ws, 'RATE_LIMITED', 'Message rate limit exceeded.');
      return;
    }

    const parsed = parseClientMessage(raw, this.maxMessageBytes);
    if (!parsed.ok) {
      this.sendError(ctx.ws, parsed.code, parsed.error);
      if (parsed.code === 'MESSAGE_TOO_LARGE') {
        ctx.ws.close(1009, 'Message too big');
      }
      return;
    }

    const msg = parsed.message;

    if (!ctx.authenticated) {
      if (msg.type !== 'auth') {
        this.sendError(ctx.ws, 'UNAUTHENTICATED', 'Authenticate before sending commands.');
        ctx.ws.close(4001, 'Unauthenticated');
        return;
      }

      if (this.authRateLimiter.isLocked(ctx.remoteIp)) {
        this.sendError(ctx.ws, 'AUTH_LOCKED', 'Too many failed authentication attempts.');
        ctx.ws.close(4001, 'Too many failed attempts');
        return;
      }

      const principalId = this.authenticateToken(msg.token);
      if (!principalId) {
        this.authRateLimiter.recordFailure(ctx.remoteIp);
        this.logger.warn('Failed WebSocket authentication attempt', { remoteIp: ctx.remoteIp });
        this.sendError(ctx.ws, 'AUTH_FAILED', 'Invalid authentication token.');
        ctx.ws.close(4001, 'Authentication failed');
        return;
      }

      this.authRateLimiter.recordSuccess(ctx.remoteIp);
      ctx.authenticated = true;
      ctx.principalId = principalId;
      if (ctx.authTimer) {
        clearTimeout(ctx.authTimer);
        ctx.authTimer = null;
      }
      this.send(ctx.ws, {
        v: PROTOCOL_VERSION,
        type: 'auth.ok',
        sessionCount: this.sessionManager.listSessions(principalId).length,
      });
      return;
    }

    switch (msg.type) {
      case 'auth':
        this.send(ctx.ws, {
          v: PROTOCOL_VERSION,
          type: 'auth.ok',
          sessionCount: this.sessionManager.listSessions(ctx.principalId).length,
        });
        break;

      case 'ping':
        this.send(ctx.ws, { v: PROTOCOL_VERSION, type: 'pong' });
        break;

      case 'session.list':
        this.send(ctx.ws, {
          v: PROTOCOL_VERSION,
          type: 'session.list',
          sessions: this.sessionManager.listSessions(ctx.principalId).map(serializeSessionInfo),
        });
        break;

      case 'session.create': {
        try {
          const info = this.sessionManager.createSession({
            kind: msg.kind,
            label: msg.label,
            ownerPrincipal: ctx.principalId,
            cols: msg.cols,
            rows: msg.rows,
            cwd: msg.cwd,
          });
          this.attachClientToSession(ctx, info.id, 'controller');
        } catch (err) {
          this.handleTerminalError(ctx.ws, err);
        }
        break;
      }

      case 'session.attach': {
        try {
          this.attachClientToSession(ctx, msg.sessionId, msg.mode ?? 'controller');
        } catch (err) {
          this.handleTerminalError(ctx.ws, err);
        }
        break;
      }

      case 'session.detach': {
        const targetId = msg.sessionId ?? ctx.attachedSessionId;
        if (!targetId || ctx.attachedSessionId !== targetId) {
          this.sendError(ctx.ws, 'NOT_ATTACHED', 'Not attached to the specified session.');
          return;
        }
        this.detachClientFromSession(ctx);
        this.send(ctx.ws, {
          v: PROTOCOL_VERSION,
          type: 'session.detached',
          sessionId: targetId,
        });
        break;
      }

      case 'session.terminate': {
        void this.sessionManager
          .terminateSession(msg.sessionId, ctx.principalId)
          .catch((err) => this.handleTerminalError(ctx.ws, err));
        break;
      }

      case 'terminal.input': {
        if (ctx.attachedSessionId !== msg.sessionId) {
          this.sendError(ctx.ws, 'NOT_ATTACHED', `Attach to session "${msg.sessionId}" first.`);
          return;
        }
        try {
          this.sessionManager.writeInput(msg.sessionId, ctx.clientId, ctx.principalId, msg.data);
        } catch (err) {
          this.handleTerminalError(ctx.ws, err);
        }
        break;
      }

      case 'terminal.resize': {
        if (ctx.attachedSessionId !== msg.sessionId) {
          this.sendError(ctx.ws, 'NOT_ATTACHED', `Attach to session "${msg.sessionId}" first.`);
          return;
        }
        try {
          const info = this.sessionManager.resizeSession(
            msg.sessionId,
            ctx.clientId,
            ctx.principalId,
            msg.cols,
            msg.rows
          );
          this.send(ctx.ws, {
            v: PROTOCOL_VERSION,
            type: 'session.status',
            session: serializeSessionInfo(info),
          });
        } catch (err) {
          this.handleTerminalError(ctx.ws, err);
        }
        break;
      }
    }
  }

  private authenticateToken(token: string): string | null {
    for (const [principalId, hash] of this.principalHashes.entries()) {
      if (verifySecret(token, hash)) {
        return principalId;
      }
    }
    return null;
  }

  private attachClientToSession(
    ctx: ClientContext,
    sessionId: string,
    mode: SessionAttachMode
  ): void {
    this.detachClientFromSession(ctx);

    const { session, info, history, role, previousControllerId } = this.sessionManager.attachClient(
      sessionId,
      ctx.clientId,
      ctx.principalId,
      mode
    );

    if (previousControllerId) {
      for (const other of this.contexts.values()) {
        if (other.clientId === previousControllerId && other.attachedSessionId === sessionId) {
          this.send(other.ws, {
            v: PROTOCOL_VERSION,
            type: 'session.role_changed',
            sessionId,
            role: 'observer',
            reason: 'Another authorized client took controller role.',
          });
        }
      }
    }

    const onData = (data: string): void => {
      this.send(ctx.ws, {
        v: PROTOCOL_VERSION,
        type: 'terminal.output',
        sessionId: session.id,
        data,
      });
    };

    const onExit = (event: TerminalExitEvent): void => {
      this.send(ctx.ws, {
        v: PROTOCOL_VERSION,
        type: 'session.status',
        session: serializeSessionInfo(session.getInfo()),
        unexpected: event.unexpected,
      });
      if (ctx.attachedSessionId === session.id) {
        this.detachClientFromSession(ctx);
      }
    };

    const onError = (err: Error): void => {
      this.sendError(ctx.ws, 'SESSION_ERROR', err.message);
    };

    session.on('data', onData);
    session.on('exit', onExit);
    session.on('error', onError);

    ctx.attachedSessionId = session.id;
    ctx.detachHandlers = () => {
      session.off('data', onData);
      session.off('exit', onExit);
      session.off('error', onError);
    };

    this.send(ctx.ws, {
      v: PROTOCOL_VERSION,
      type: 'session.attached',
      session: serializeSessionInfo(info),
      role,
      history,
    });
  }

  private detachClientFromSession(ctx: ClientContext): void {
    if (ctx.attachedSessionId) {
      this.sessionManager.detachClient(ctx.attachedSessionId, ctx.clientId);
    }
    if (ctx.detachHandlers) {
      ctx.detachHandlers();
      ctx.detachHandlers = null;
    }
    ctx.attachedSessionId = null;
  }

  private cleanupClient(ctx: ClientContext): void {
    this.contexts.delete(ctx.ws);
    if (ctx.authTimer) {
      clearTimeout(ctx.authTimer);
      ctx.authTimer = null;
    }
    // Detach listeners ONLY; never terminate the underlying PTY when a client disconnects.
    this.detachClientFromSession(ctx);
  }

  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => {
      for (const [ws, ctx] of this.contexts) {
        if (ws.readyState !== WebSocket.OPEN) continue;
        if (!ctx.isAlive) {
          this.logger.warn('Terminating stale WebSocket connection (missed heartbeat)', {
            remoteIp: ctx.remoteIp,
          });
          ws.terminate();
          continue;
        }
        ctx.isAlive = false;
        ws.ping();
      }
    }, this.heartbeatIntervalMs);
  }

  private handleTerminalError(ws: WebSocket, err: unknown): void {
    if (err instanceof TerminalError) {
      const codeMap: Record<string, string> = {
        SessionNotFoundError: 'SESSION_NOT_FOUND',
        SessionAccessDeniedError: 'SESSION_ACCESS_DENIED',
        ReadonlyObserverError: 'READONLY_OBSERVER',
        SessionNotRunningError: 'SESSION_NOT_RUNNING',
        SessionStartupError: 'SESSION_STARTUP_ERROR',
        InvalidDimensionsError: 'INVALID_DIMENSIONS',
      };
      this.sendError(ws, codeMap[err.name] ?? err.name, err.message);
    } else if (err instanceof Error) {
      this.sendError(ws, 'TERMINAL_ERROR', err.message);
    } else {
      this.sendError(ws, 'TERMINAL_ERROR', 'Unexpected terminal error.');
    }
  }

  private sendError(ws: WebSocket, code: string, message: string): void {
    this.send(ws, { v: PROTOCOL_VERSION, type: 'error', code, message });
  }

  private send(ws: WebSocket, msg: ServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }
}
