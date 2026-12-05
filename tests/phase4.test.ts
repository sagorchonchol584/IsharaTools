import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import {
  IsharaToolsServer,
  PROTOCOL_VERSION,
  RedactingLogger,
  SessionManager,
  generateAccessToken,
  hashSecret,
  type ServerMessage,
} from '../src/index.js';

interface TestClient {
  ws: WebSocket;
  nextMessage(timeoutMs?: number): Promise<ServerMessage>;
  waitFor(predicate: (msg: ServerMessage) => boolean, timeoutMs?: number): Promise<ServerMessage>;
  sendJson(payload: unknown): void;
  close(): Promise<void>;
}

async function connectAndAuth(
  url: string,
  origin: string,
  token: string
): Promise<{ client: TestClient; authOk: Extract<ServerMessage, { type: 'auth.ok' }> }> {
  const ws = new WebSocket(url, { headers: { Origin: origin } });
  const queue: ServerMessage[] = [];
  const waiters: Array<(msg: ServerMessage) => void> = [];

  ws.on('message', (raw) => {
    const parsed = JSON.parse(raw.toString('utf8')) as ServerMessage;
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
    else queue.push(parsed);
  });

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  const nextMessage = (timeoutMs = 5000): Promise<ServerMessage> => {
    const buffered = queue.shift();
    if (buffered) return Promise.resolve(buffered);
    return new Promise<ServerMessage>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS message timeout')), timeoutMs);
      waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  };

  const waitFor = async (
    predicate: (msg: ServerMessage) => boolean,
    timeoutMs = 10000
  ): Promise<ServerMessage> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const msg = await nextMessage(Math.max(100, deadline - Date.now()));
      if (predicate(msg)) return msg;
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

  const reqMsg = await nextMessage();
  assert.equal(reqMsg.type, 'auth.required');
  sendJson({ v: PROTOCOL_VERSION, type: 'auth', token });
  const authOk = await nextMessage();
  assert.equal(authOk.type, 'auth.ok');

  return {
    client: { ws, nextMessage, waitFor, sendJson, close },
    authOk: authOk as Extract<ServerMessage, { type: 'auth.ok' }>,
  };
}

describe('Phase 4: Persistent Sessions, Scrollback, Authorization, and Interactive Agent', () => {
  const servers: IsharaToolsServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) await srv.stop({ terminateSessions: true });
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps an interactive AI agent session alive across disconnect, restores history, and preserves approval prompts', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isharatools-p4-'));
    tempDirs.push(tmpDir);

    // Simulated interactive agent launched inside managed PowerShell PTY
    const agentScriptPath = path.join(tmpDir, 'mock-gemini.cjs');
    fs.writeFileSync(
      agentScriptPath,
      [
        'const rl = require("node:readline").createInterface({ input: process.stdin, output: process.stdout });',
        'console.log("AGENT_READY");',
        'rl.once("line", (prompt) => {',
        '  console.log("WORKING_ON:" + prompt.trim());',
        '  setTimeout(() => {',
        '    console.log("APPROVAL_REQUIRED: Run tool? [y/N]");',
        '    rl.once("line", (ans) => {',
        '      console.log(ans.trim().toLowerCase() === "y" ? "AGENT_COMPLETED" : "AGENT_DENIED");',
        '    });',
        '  }, 400);',
        '});',
      ].join('\n'),
      'utf8'
    );

    const metadataPath = path.join(tmpDir, 'sessions.json');
    const sessionManager = new SessionManager({
      metadataPath,
      maxScrollbackBytes: 64 * 1024,
      defaultGeminiCommand: `node "${agentScriptPath}"`,
    });

    const server = new IsharaToolsServer({
      sessionManager,
      port: 0,
      logger: new RedactingLogger({ silent: true }),
    });
    servers.push(server);
    const info = await server.start();
    assert.ok(info.generatedToken);

    const wsUrl = `${info.wsProtocol}://${info.host}:${info.port}${info.wsPath}`;
    const origin = `${info.protocol}://${info.host}:${info.port}`;

    // 1. Connect client 1 and create an interactive Gemini session
    const { client: client1 } = await connectAndAuth(wsUrl, origin, info.generatedToken);
    client1.sendJson({
      v: PROTOCOL_VERSION,
      type: 'session.create',
      kind: 'gemini',
      cols: 100,
      rows: 30,
    });

    const attached1 = (await client1.waitFor(
      (m) => m.type === 'session.attached'
    )) as Extract<ServerMessage, { type: 'session.attached' }>;
    const sessionId = attached1.session.id;
    assert.equal(attached1.session.kind, 'gemini');
    assert.equal(attached1.role, 'controller');

    await client1.waitFor((m) => m.type === 'terminal.output' && m.data.includes('AGENT_READY'));

    // Send prompt and disconnect while the agent is working
    client1.sendJson({
      v: PROTOCOL_VERSION,
      type: 'terminal.input',
      sessionId,
      data: 'summarize status\r',
    });
    await client1.waitFor((m) => m.type === 'terminal.output' && m.data.includes('WORKING_ON:'));
    await client1.close();

    // Wait for agent to reach approval prompt while no browser is connected
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(sessionManager.listSessions().length, 1);

    // 2. Reconnect client 2, attach to the SAME session, verify history is restored
    const { client: client2 } = await connectAndAuth(wsUrl, origin, info.generatedToken);
    client2.sendJson({ v: PROTOCOL_VERSION, type: 'session.attach', sessionId });

    const attached2 = (await client2.waitFor(
      (m) => m.type === 'session.attached'
    )) as Extract<ServerMessage, { type: 'session.attached' }>;
    assert.equal(attached2.session.id, sessionId);
    assert.ok(attached2.history && attached2.history.includes('WORKING_ON:'));
    assert.ok(attached2.history.includes('APPROVAL_REQUIRED'));

    // Approve the interactive prompt (never bypassed)
    client2.sendJson({
      v: PROTOCOL_VERSION,
      type: 'terminal.input',
      sessionId,
      data: 'y\r',
    });
    await client2.waitFor((m) => m.type === 'terminal.output' && m.data.includes('AGENT_COMPLETED'));

    // Verify safe metadata file contains no token and no terminal output
    const persistedRaw = fs.readFileSync(metadataPath, 'utf8');
    assert.equal(persistedRaw.includes(info.generatedToken), false);
    assert.equal(persistedRaw.includes('AGENT_COMPLETED'), false);
    assert.ok(persistedRaw.includes(sessionId));

    await client2.close();
  });

  it('enforces per-session authorization, readonly observers, and explicit termination', async () => {
    const aliceToken = generateAccessToken(24);
    const bobToken = generateAccessToken(24);

    const server = new IsharaToolsServer({
      port: 0,
      principalHashes: {
        alice: hashSecret(aliceToken),
        bob: hashSecret(bobToken),
      },
      logger: new RedactingLogger({ silent: true }),
    });
    servers.push(server);
    const info = await server.start();

    const wsUrl = `${info.wsProtocol}://${info.host}:${info.port}${info.wsPath}`;
    const origin = `${info.protocol}://${info.host}:${info.port}`;

    // Alice creates a session
    const { client: alice1 } = await connectAndAuth(wsUrl, origin, aliceToken);
    alice1.sendJson({ v: PROTOCOL_VERSION, type: 'session.create', kind: 'powershell' });
    const aliceAttached = (await alice1.waitFor(
      (m) => m.type === 'session.attached'
    )) as Extract<ServerMessage, { type: 'session.attached' }>;
    const aliceSessionId = aliceAttached.session.id;

    // Bob cannot list, attach, or terminate Alice's session
    const { client: bob } = await connectAndAuth(wsUrl, origin, bobToken);
    bob.sendJson({ v: PROTOCOL_VERSION, type: 'session.list' });
    const bobList = (await bob.nextMessage()) as Extract<ServerMessage, { type: 'session.list' }>;
    assert.equal(bobList.sessions.length, 0);

    bob.sendJson({ v: PROTOCOL_VERSION, type: 'session.attach', sessionId: aliceSessionId });
    const bobAttachErr = (await bob.nextMessage()) as Extract<ServerMessage, { type: 'error' }>;
    assert.equal(bobAttachErr.code, 'SESSION_ACCESS_DENIED');

    bob.sendJson({ v: PROTOCOL_VERSION, type: 'session.terminate', sessionId: aliceSessionId });
    const bobTermErr = (await bob.nextMessage()) as Extract<ServerMessage, { type: 'error' }>;
    assert.equal(bobTermErr.code, 'SESSION_ACCESS_DENIED');
    await bob.close();

    // Alice's second client attaches as readonly observer -> input rejected
    const { client: aliceObserver } = await connectAndAuth(wsUrl, origin, aliceToken);
    aliceObserver.sendJson({
      v: PROTOCOL_VERSION,
      type: 'session.attach',
      sessionId: aliceSessionId,
      mode: 'observer',
    });
    const obsAttached = (await aliceObserver.waitFor(
      (m) => m.type === 'session.attached'
    )) as Extract<ServerMessage, { type: 'session.attached' }>;
    assert.equal(obsAttached.role, 'observer');

    aliceObserver.sendJson({
      v: PROTOCOL_VERSION,
      type: 'terminal.input',
      sessionId: aliceSessionId,
      data: 'pwd\r',
    });
    const obsErr = (await aliceObserver.waitFor(
      (m) => m.type === 'error'
    )) as Extract<ServerMessage, { type: 'error' }>;
    assert.equal(obsErr.code, 'READONLY_OBSERVER');
    await aliceObserver.close();

    // Explicit termination by Alice
    alice1.sendJson({
      v: PROTOCOL_VERSION,
      type: 'session.terminate',
      sessionId: aliceSessionId,
    });
    const statusMsg = (await alice1.waitFor(
      (m) => m.type === 'session.status' && m.session.status === 'terminated'
    )) as Extract<ServerMessage, { type: 'session.status' }>;
    assert.equal(statusMsg.session.id, aliceSessionId);

    await alice1.close();
  });
});
