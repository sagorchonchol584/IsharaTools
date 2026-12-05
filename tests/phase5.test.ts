import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { promisify } from 'node:util';
import {
  acquirePidLock,
  readPidFile,
  stopBackgroundServer,
} from '../src/cli/pid-manager.js';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(process.cwd(), 'dist', 'bin', 'isharatools.js');

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to get free port'));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function runCli(
  args: string[],
  homeDir: string
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(process.execPath, [CLI_PATH, ...args], {
    env: {
      ...process.env,
      ISHARATOOLS_HOME: homeDir,
    },
    timeout: 15_000,
  });
}

describe('Phase 5: CLI Packaging, Lifecycle, and E2E Workflow', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await stopBackgroundServer(path.join(dir, 'isharatools.pid')).catch(() => undefined);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('prints help and version', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'isharatools-p5-'));
    tempDirs.push(tmp);

    const help = await runCli(['--help'], tmp);
    assert.match(help.stdout, /Usage:/);
    assert.match(help.stdout, /init/);
    assert.match(help.stdout, /start/);
    assert.match(help.stdout, /stop/);

    const ver = await runCli(['--version'], tmp);
    assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+/);
  });

  it('initializes localhost-only config with scrypt hash and redacts config output', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'isharatools-p5-'));
    tempDirs.push(tmp);

    // Reject LAN init without TLS certs
    await assert.rejects(() => runCli(['init', '--lan'], tmp));

    const initRes = await runCli(['init'], tmp);
    assert.match(initRes.stdout, /Localhost \(127\.0\.0\.1\)/);
    const tokenMatch = /Access Token.*:\s+(\S+)/.exec(initRes.stdout);
    assert.ok(tokenMatch && tokenMatch[1].length >= 20);
    const token = tokenMatch[1];

    const cfgRaw = fs.readFileSync(path.join(tmp, 'config.json'), 'utf8');
    assert.equal(cfgRaw.includes(token), false, 'Plaintext token must never be written to config');
    assert.ok(cfgRaw.includes('scrypt$'));

    const cfgShow = await runCli(['config', '--show'], tmp);
    assert.match(cfgShow.stdout, /"tokenHash": "\[REDACTED\]"/);
    assert.equal(cfgShow.stdout.includes(token), false);
  });

  it('runs full E2E background workflow: init -> start --background --qr -> status -> sessions -> stop', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'isharatools-p5-'));
    tempDirs.push(tmp);

    const initRes = await runCli(['init'], tmp);
    const tokenMatch = /Access Token.*:\s+(\S+)/.exec(initRes.stdout);
    assert.ok(tokenMatch);
    const token = tokenMatch[1];

    const port = await getFreePort();
    const startRes = await runCli(['start', '--background', '--port', String(port), '--qr'], tmp);
    assert.match(startRes.stdout, /Started in background/);
    assert.match(startRes.stdout, new RegExp(`http://127\\.0\\.0\\.1:${port}/`));
    assert.match(startRes.stdout, /Scan QR code/);
    assert.equal(startRes.stdout.includes(token), false, 'QR/start output must not leak token');

    const statusRes = await runCli(['status'], tmp);
    const statusJson = JSON.parse(statusRes.stdout) as {
      status: string;
      pid: number;
      health: { status: string; activeSessions: number };
    };
    assert.equal(statusJson.status, 'running');
    assert.equal(statusJson.health.status, 'ok');
    assert.ok(statusJson.health.activeSessions >= 1);

    const sessionsRes = await runCli(['sessions'], tmp);
    assert.match(sessionsRes.stdout, /"kind": "powershell"/);

    const stopRes = await runCli(['stop'], tmp);
    assert.match(stopRes.stdout, /Stopped server/);

    const afterStopStatus = await runCli(['status'], tmp);
    assert.match(afterStopStatus.stdout, /Status: stopped/);
  });

  it('handles stale PID files safely without killing unrelated processes', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'isharatools-p5-'));
    tempDirs.push(tmp);
    const pidFile = path.join(tmp, 'isharatools.pid');

    acquirePidLock(pidFile, {
      pid: 999999,
      host: '127.0.0.1',
      port: 3000,
      protocol: 'http',
      startedAt: new Date().toISOString(),
      app: 'isharatools',
    });
    assert.ok(readPidFile(pidFile));

    const stopRes = await stopBackgroundServer(pidFile);
    assert.equal(stopRes.stopped, false);
    assert.match(stopRes.reason ?? '', /stale PID/i);
    assert.equal(fs.existsSync(pidFile), false);
  });
});
