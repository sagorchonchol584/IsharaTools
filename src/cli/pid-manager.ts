import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface PidRecord {
  pid: number;
  host: string;
  port: number;
  protocol: 'http' | 'https';
  startedAt: string;
  app: 'isharatools';
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

export function isNodeProcessOnWindows(pid: number): boolean {
  if (process.platform !== 'win32') return true;
  try {
    const out = execFileSync(
      'tasklist',
      ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    );
    return /"node\.exe"/i.test(out);
  } catch {
    return false;
  }
}

export function readPidFile(pidFilePath: string): PidRecord | null {
  if (!fs.existsSync(pidFilePath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(pidFilePath, 'utf8')) as PidRecord;
    if (parsed && parsed.app === 'isharatools' && Number.isInteger(parsed.pid)) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function acquirePidLock(pidFilePath: string, record: PidRecord): void {
  const existing = readPidFile(pidFilePath);
  if (existing && isProcessAlive(existing.pid) && isNodeProcessOnWindows(existing.pid)) {
    throw new Error(`IsharaTools server is already running (PID: ${existing.pid}).`);
  }

  fs.mkdirSync(path.dirname(pidFilePath), { recursive: true });
  if (fs.existsSync(pidFilePath)) {
    fs.unlinkSync(pidFilePath);
  }
  fs.writeFileSync(pidFilePath, JSON.stringify(record, null, 2), { encoding: 'utf8', flag: 'wx' });
}

export function releasePidLock(pidFilePath: string, expectedPid = process.pid): void {
  const existing = readPidFile(pidFilePath);
  if (!existing || existing.pid === expectedPid) {
    try {
      fs.unlinkSync(pidFilePath);
    } catch {
      // Ignore if already removed
    }
  }
}

export async function stopBackgroundServer(
  pidFilePath: string,
  timeoutMs = 5000
): Promise<{ stopped: boolean; pid?: number; reason?: string }> {
  const record = readPidFile(pidFilePath);
  if (!record) {
    return { stopped: false, reason: 'No active IsharaTools PID file found.' };
  }

  if (!isProcessAlive(record.pid)) {
    releasePidLock(pidFilePath, record.pid);
    return { stopped: false, pid: record.pid, reason: 'Removed stale PID file (process not running).' };
  }

  if (!isNodeProcessOnWindows(record.pid)) {
    releasePidLock(pidFilePath, record.pid);
    return {
      stopped: false,
      pid: record.pid,
      reason: `Refusing to terminate PID ${record.pid}: process is not node.exe.`,
    };
  }

  try {
    process.kill(record.pid, 'SIGTERM');
  } catch (err) {
    return {
      stopped: false,
      pid: record.pid,
      reason: `Failed to signal PID ${record.pid}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(record.pid)) {
      releasePidLock(pidFilePath, record.pid);
      return { stopped: true, pid: record.pid };
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  return {
    stopped: false,
    pid: record.pid,
    reason: `Process ${record.pid} did not exit within ${timeoutMs}ms.`,
  };
}
