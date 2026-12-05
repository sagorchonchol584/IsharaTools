import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import {
  IsharaToolsServer,
  NetworkBindingError,
  PROTOCOL_VERSION,
  RedactingLogger,
  TerminalManager,
  generateAccessToken,
  hashSecret,
  isPrivateLanIPv4,
  resolveBindHost,
  verifySecret,
  type ServerMessage,
} from '../src/index.js';

interface TestClient {
  ws: WebSocket;
  nextMessage(timeoutMs?: number): Promise<ServerMessage>;
  waitFor(predicate: (msg: ServerMessage) => boolean, timeoutMs?: number): Promise<ServerMessage>;
  sendJson(payload: unknown): void;
  close(): Promise<void>;
}

async function connectClient(
  url: string,
  origin: string,
  headers: Record<string, string> = {}
): Promise<TestClient> {
  const ws = new WebSocket(url, {
    headers: {
      Origin: origin,
      ...headers,
    },
  });

  const queue: ServerMessage[] = [];
  const waiters: Array<(msg: ServerMessage) => void> = [];

  ws.on('message', (raw) => {
    const parsed = JSON.parse(raw.toString('utf8')) as ServerMessage;
    const waiter = waiters.shift();
    if (waiter) {
      waiter(parsed);
    } else {
      queue.push(parsed);
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  const nextMessage = (timeoutMs = 5000): Promise<ServerMessage> => {
    const buffered = queue.shift();
    if (buffered) return Promise.resolve(buffered);
    return new Promise<ServerMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for WebSocket message after ${timeoutMs}ms`));
      }, timeoutMs);
      waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  };

  const waitFor = async (
    predicate: (msg: ServerMessage) => boolean,
    timeoutMs = 8000
  ): Promise<ServerMessage> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = Math.max(100, deadline - Date.now());
      const msg = await nextMessage(remaining);
      if (predicate(msg)) {
        return msg;
      }
    }
    throw new Error('Timed out waiting for matching WebSocket message');
  };

  const sendJson = (payload: unknown): void => {
    ws.send(JSON.stringify(payload));
  };

  const close = (): Promise<void> => {
    if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      ws.close();
    });
  };

  return { ws, nextMessage, waitFor, sendJson, close };
}

describe('Phase 2: Secure WebSocket Server', () => {
  const servers: IsharaToolsServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) {
        await srv.stop({ terminateSessions: true });
      }
    }
  });

  it('enforces localhost default, private LAN IP validation, and mandatory TLS in LAN mode', () => {
    assert.equal(resolveBindHost({ lanMode: false }), '127.0.0.1');
    assert.throws(
      () => resolveBindHost({ lanMode: false, host: '192.168.1.50' }),
      NetworkBindingError
    );
    assert.throws(
      () => resolveBindHost({ lanMode: true, host: '0.0.0.0' }),
      NetworkBindingError
    );
    assert.throws(
      () => resolveBindHost({ lanMode: true, host: '8.8.8.8' }),
      NetworkBindingError
    );

    assert.equal(isPrivateLanIPv4('192.168.1.25'), true);
    assert.equal(isPrivateLanIPv4('10.0.0.5'), true);
    assert.equal(isPrivateLanIPv4('172.16.0.1'), true);
    assert.equal(isPrivateLanIPv4('172.32.0.1'), false);
    assert.equal(isPrivateLanIPv4('8.8.8.8'), false);
    assert.equal(isPrivateLanIPv4('127.0.0.1'), false);

    assert.throws(() => new IsharaToolsServer({ lanMode: true }), /TLS certificate and key/);
  });

  it('hashes and verifies tokens with scrypt and redacts secrets in logs', () => {
    const token = generateAccessToken(32);
    const hash = hashSecret(token);
    assert.ok(hash.startsWith('scrypt$'));
    assert.equal(verifySecret(token, hash), true);
    assert.equal(verifySecret('wrong-token', hash), false);

    const logger = new RedactingLogger({ silent: true });
    logger.registerSecret(token);
    const redacted = logger.redactString(`Authorization: Bearer ${token} hash=${hash}`);
    assert.equal(redacted.includes(token), false);
    assert.equal(redacted.includes(hash), false);
    assert.ok(redacted.includes('[REDACTED]'));
  });

  it('rejects missing or incorrect tokens and untrusted origins', async () => {
    const server = new IsharaToolsServer({
      port: 0,
      logger: new RedactingLogger({ silent: true }),
    });
    servers.push(server);
    const info = await server.start();

    const wsUrl = `${info.wsProtocol}://${info.host}:${info.port}${info.wsPath}`;
    const trustedOrigin = `${info.protocol}://${info.host}:${info.port}`;

    // 1. Untrusted origin must be rejected at HTTP upgrade (403)
    await assert.rejects(
      () => connectClient(wsUrl, 'https://evil.example'),
      (err: Error) => /403/.test(err.message)
    );

    // 2. Missing auth (sending command before auth) must be rejected
    const unauthClient = await connectClient(wsUrl, trustedOrigin);
    const authReqMsg = await unauthClient.nextMessage();
    assert.equal(authReqMsg.type, 'auth.required');

    unauthClient.sendJson({ v: PROTOCOL_VERSION, type: 'session.list' });
    const unauthErr = await unauthClient.nextMessage();
    assert.equal(unauthErr.type, 'error');
    if (unauthErr.type === 'error') {
      assert.equal(unauthErr.code, 'UNAUTHENTICATED');
    }
    await unauthClient.close();

    // 3. Incorrect token must be rejected
    const badClient = await connectClient(wsUrl, trustedOrigin);
    await badClient.nextMessage(); // auth.required
    badClient.sendJson({ v: PROTOCOL_VERSION, type: 'auth', token: 'incorrect-token-value' });
    const badErr = await badClient.nextMessage();
    assert.equal(badErr.type, 'error');
    if (badErr.type === 'error') {
      assert.equal(badErr.code, 'AUTH_FAILED');
    }
    await badClient.close();
  });

  it('connects with a valid token, streams PTY output, and keeps PTY alive on disconnect', async () => {
    const manager = new TerminalManager();
    const existingSession = manager.create({ cols: 100, rows: 30 });

    const server = new IsharaToolsServer({
      terminalManager: manager,
      port: 0,
      logger: new RedactingLogger({ silent: true }),
    });
    servers.push(server);
    const info = await server.start();
    assert.ok(info.generatedToken);

    const wsUrl = `${info.wsProtocol}://${info.host}:${info.port}${info.wsPath}`;
    const trustedOrigin = `${info.protocol}://${info.host}:${info.port}`;

    const client1 = await connectClient(wsUrl, trustedOrigin);
    assert.equal((await client1.nextMessage()).type, 'auth.required');

    client1.sendJson({ v: PROTOCOL_VERSION, type: 'auth', token: info.generatedToken });
    const authOk = await client1.nextMessage();
    assert.equal(authOk.type, 'auth.ok');
    if (authOk.type === 'auth.ok') {
      assert.equal(authOk.sessionCount, 1);
    }

    // List existing sessions (do not create a new PTY per connection)
    client1.sendJson({ v: PROTOCOL_VERSION, type: 'session.list' });
    const listMsg = await client1.nextMessage();
    assert.equal(listMsg.type, 'session.list');
    if (listMsg.type === 'session.list') {
      assert.equal(listMsg.sessions.length, 1);
      assert.equal(listMsg.sessions[0].id, existingSession.id);
    }

    // Attach to existing session
    client1.sendJson({
      v: PROTOCOL_VERSION,
      type: 'session.attach',
      sessionId: existingSession.id,
    });
    const attached = await client1.nextMessage();
    assert.equal(attached.type, 'session.attached');
    assert.equal(manager.list().length, 1);

    // Send command through PTY stdin and verify output reaches client
    client1.sendJson({
      v: PROTOCOL_VERSION,
      type: 'terminal.input',
      sessionId: existingSession.id,
      data: 'Write-Output "PHASE2_CONNECTED_OK"\r',
    });
    const outMsg = await client1.waitFor(
      (m) => m.type === 'terminal.output' && m.data.includes('PHASE2_CONNECTED_OK')
    );
    assert.equal(outMsg.type, 'terminal.output');

    // Disconnect client1 and verify PTY stays alive
    await client1.close();
    assert.equal(manager.list().length, 1);
    assert.equal(existingSession.status, 'running');

    // Reconnect client2 and verify it can still use the same PTY session
    const client2 = await connectClient(wsUrl, trustedOrigin);
    await client2.nextMessage(); // auth.required
    client2.sendJson({ v: PROTOCOL_VERSION, type: 'auth', token: info.generatedToken });
    assert.equal((await client2.nextMessage()).type, 'auth.ok');

    client2.sendJson({
      v: PROTOCOL_VERSION,
      type: 'session.attach',
      sessionId: existingSession.id,
    });
    assert.equal((await client2.nextMessage()).type, 'session.attached');

    client2.sendJson({
      v: PROTOCOL_VERSION,
      type: 'terminal.input',
      sessionId: existingSession.id,
      data: 'Write-Output "RECONNECTED_OK"\r',
    });
    const outMsg2 = await client2.waitFor(
      (m) => m.type === 'terminal.output' && m.data.includes('RECONNECTED_OK')
    );
    assert.equal(outMsg2.type, 'terminal.output');
    await client2.close();
  });

  it('rejects oversized messages and invalid schemas/session IDs', async () => {
    const server = new IsharaToolsServer({
      port: 0,
      maxMessageBytes: 1024,
      logger: new RedactingLogger({ silent: true }),
    });
    servers.push(server);
    const info = await server.start();

    const wsUrl = `${info.wsProtocol}://${info.host}:${info.port}${info.wsPath}`;
    const trustedOrigin = `${info.protocol}://${info.host}:${info.port}`;

    const client = await connectClient(wsUrl, trustedOrigin);
    await client.nextMessage(); // auth.required
    client.sendJson({ v: PROTOCOL_VERSION, type: 'auth', token: info.generatedToken });
    assert.equal((await client.nextMessage()).type, 'auth.ok');

    // Invalid session ID schema
    client.sendJson({
      v: PROTOCOL_VERSION,
      type: 'session.attach',
      sessionId: '../bad/id',
    });
    const schemaErr = await client.nextMessage();
    assert.equal(schemaErr.type, 'error');
    if (schemaErr.type === 'error') {
      assert.equal(schemaErr.code, 'INVALID_SCHEMA');
    }

    // Oversized message (> 1024 bytes) must be rejected and close connection with 1009
    const closed = new Promise<number>((resolve) => {
      client.ws.once('close', (code) => resolve(code));
    });
    client.sendJson({
      v: PROTOCOL_VERSION,
      type: 'terminal.input',
      sessionId: 'abc-123',
      data: 'A'.repeat(2048),
    });
    const closeCode = await closed;
    assert.equal(closeCode, 1009);
  });
});
