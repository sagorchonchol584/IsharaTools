import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  InvalidDimensionsError,
  SessionNotFoundError,
  SessionNotRunningError,
  SessionStartupError,
  TerminalManager,
  TerminalSession,
} from '../src/index.js';

const ANSI_REGEX = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

function stripAnsi(input: string): string {
  return input.replace(ANSI_REGEX, '');
}

async function waitForOutput(
  session: TerminalSession,
  predicate: (cleanBuffer: string, rawBuffer: string) => boolean,
  timeoutMs = 10000
): Promise<{ clean: string; raw: string }> {
  return new Promise((resolve, reject) => {
    let rawBuffer = '';
    const timer = setTimeout(() => {
      session.off('data', onData);
      reject(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for expected output. Captured:\n${stripAnsi(rawBuffer)}`
        )
      );
    }, timeoutMs);

    const onData = (chunk: string): void => {
      rawBuffer += chunk;
      const cleanBuffer = stripAnsi(rawBuffer);
      if (predicate(cleanBuffer, rawBuffer)) {
        clearTimeout(timer);
        session.off('data', onData);
        resolve({ clean: cleanBuffer, raw: rawBuffer });
      }
    };

    session.on('data', onData);
  });
}

async function waitForPrompt(session: TerminalSession, timeoutMs = 10000): Promise<string> {
  const result = await waitForOutput(
    session,
    (clean) => /PS [^\r\n>]*>\s*$/.test(clean),
    timeoutMs
  );
  return result.clean;
}

describe('Phase 1: Core Terminal Engine (Windows ConPTY + PowerShell)', () => {
  const managers: TerminalManager[] = [];

  function createManager(): TerminalManager {
    const manager = new TerminalManager();
    managers.push(manager);
    return manager;
  }

  afterEach(async () => {
    while (managers.length > 0) {
      const manager = managers.pop();
      if (manager) {
        await manager.terminateAll();
      }
    }
  });

  it('creates, lists, executes harmless PowerShell commands, and terminates cleanly', async () => {
    const manager = createManager();
    const session = manager.create({ cols: 100, rows: 30 });

    assert.equal(session.status, 'running');
    assert.ok(session.pid > 0);
    assert.equal(manager.list().length, 1);
    assert.equal(manager.get(session.id), session);

    await waitForPrompt(session);

    // pwd
    const pwdDone = waitForOutput(
      session,
      (clean) => clean.includes('IsharaTools') && /PS [^\r\n>]*>\s*$/.test(clean)
    );
    manager.write(session.id, 'pwd\r');
    const pwdOut = await pwdDone;
    assert.match(pwdOut.clean, /IsharaTools/);

    // Get-Date
    const dateMarker = '__DATE_DONE__';
    const dateDone = waitForOutput(
      session,
      (clean) => clean.includes(dateMarker) && /PS [^\r\n>]*>\s*$/.test(clean)
    );
    manager.write(session.id, `Get-Date; Write-Output '${dateMarker}'\r`);
    const dateOut = await dateDone;
    assert.match(dateOut.clean, /\d{4}/);

    // Get-Location
    const locMarker = '__LOC_DONE__';
    const locDone = waitForOutput(
      session,
      (clean) => clean.includes(locMarker) && /PS [^\r\n>]*>\s*$/.test(clean)
    );
    manager.write(session.id, `Get-Location; Write-Output '${locMarker}'\r`);
    const locOut = await locDone;
    assert.match(locOut.clean, /Path/);

    // dir
    const dirMarker = '__DIR_DONE__';
    const dirDone = waitForOutput(
      session,
      (clean) => clean.includes(dirMarker) && /PS [^\r\n>]*>\s*$/.test(clean)
    );
    manager.write(session.id, `dir; Write-Output '${dirMarker}'\r`);
    const dirOut = await dirDone;
    assert.match(dirOut.clean, /package\.json/);

    // Graceful termination via manager.terminate
    const exitEvent = await manager.terminate(session.id);
    assert.equal(exitEvent.sessionId, session.id);
    assert.equal(exitEvent.unexpected, false);
    assert.equal(session.status, 'terminated');
    assert.equal(manager.list().length, 0);
  });

  it('supports Unicode output and ANSI escape sequences', async () => {
    const manager = createManager();
    const session = manager.create({ cols: 100, rows: 30 });
    await waitForPrompt(session);

    const unicodeWait = waitForOutput(
      session,
      (clean) => clean.includes('IsharaTools-日本語-✓') && /PS [^\r\n>]*>\s*$/.test(clean)
    );
    manager.write(session.id, 'Write-Output "IsharaTools-日本語-✓"\r');
    const unicodeOut = await unicodeWait;

    assert.ok(unicodeOut.clean.includes('IsharaTools-日本語-✓'));
    // ConPTY emits ANSI/VT sequences in raw output
    assert.match(unicodeOut.raw, /\x1b\[/);
  });

  it('handles interactive prompts via PTY stdin', async () => {
    const manager = createManager();
    const session = manager.create({ cols: 100, rows: 30 });
    await waitForPrompt(session);

    const promptWait = waitForOutput(session, (clean) => clean.includes('Enter IsharaTools token:'));
    manager.write(session.id, '$v = Read-Host "Enter IsharaTools token"; Write-Output "ACK:$v"\r');
    await promptWait;

    const ackWait = waitForOutput(
      session,
      (clean) => clean.includes('ACK:phase1-ok') && /PS [^\r\n>]*>\s*$/.test(clean)
    );
    manager.write(session.id, 'phase1-ok\r');
    const ackOut = await ackWait;
    assert.ok(ackOut.clean.includes('ACK:phase1-ok'));
  });

  it('supports terminal resizing via ConPTY', async () => {
    const manager = createManager();
    const session = manager.create({ cols: 80, rows: 24 });
    await waitForPrompt(session);

    manager.resize(session.id, 132, 42);
    const info = session.getInfo();
    assert.equal(info.cols, 132);
    assert.equal(info.rows, 42);

    const sizeWait = waitForOutput(
      session,
      (clean) => clean.includes('SIZE=132x42') && /PS [^\r\n>]*>\s*$/.test(clean)
    );
    manager.write(
      session.id,
      '$s = $Host.UI.RawUI.WindowSize; Write-Output "SIZE=$($s.Width)x$($s.Height)"\r'
    );
    const sizeOut = await sizeWait;
    assert.ok(sizeOut.clean.includes('SIZE=132x42'));
  });

  it('handles Ctrl+C to interrupt a running command without killing the session', async () => {
    const manager = createManager();
    const session = manager.create({ cols: 100, rows: 30 });
    await waitForPrompt(session);

    const sleepStarted = waitForOutput(session, (clean) => clean.includes('SLEEP_START'));
    manager.write(session.id, 'Write-Output "SLEEP_START"; Start-Sleep -Seconds 30\r');
    await sleepStarted;

    // Give Start-Sleep a brief moment to enter wait state, then send Ctrl+C (\x03)
    await new Promise((r) => setTimeout(r, 250));
    const recovered = waitForPrompt(session, 10000);
    manager.write(session.id, '\x03');
    await recovered;

    assert.equal(session.status, 'running');

    // Verify session is still alive and responsive after Ctrl+C
    const aliveWait = waitForOutput(
      session,
      (clean) => clean.includes('STILL_ALIVE') && /PS [^\r\n>]*>\s*$/.test(clean)
    );
    manager.write(session.id, 'Write-Output "STILL_ALIVE"\r');
    const aliveOut = await aliveWait;
    assert.ok(aliveOut.clean.includes('STILL_ALIVE'));
  });

  it('handles graceful PowerShell exit and startup/validation errors', async () => {
    const manager = createManager();

    // Validation & startup error checks
    assert.throws(() => manager.create({ cols: 0, rows: 24 }), InvalidDimensionsError);
    assert.throws(
      () => manager.create({ cwd: 'K:\\this\\path\\definitely\\does\\not\\exist\\12345' }),
      SessionStartupError
    );
    assert.throws(() => manager.write('non-existent', 'pwd\r'), SessionNotFoundError);

    // Graceful exit via `exit` command
    const session = manager.create({ cols: 80, rows: 24 });
    await waitForPrompt(session);

    const exitPromise = new Promise<{ exitCode: number; unexpected: boolean }>((resolve) => {
      session.once('exit', (ev) => resolve(ev));
    });
    manager.write(session.id, 'exit\r');
    const ev = await exitPromise;

    assert.equal(ev.exitCode, 0);
    assert.equal(ev.unexpected, false);
    assert.equal(session.status, 'exited');
    assert.equal(manager.list().length, 0);
    assert.throws(() => session.write('pwd\r'), SessionNotRunningError);
  });
});
