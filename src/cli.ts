import { TerminalManager } from './terminal-manager.js';

function parseCliArgs(argv: string[]): { cwd?: string; cols?: number; rows?: number } {
  const result: { cwd?: string; cols?: number; rows?: number } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--cwd' && argv[i + 1]) {
      result.cwd = argv[++i];
    } else if (arg === '--cols' && argv[i + 1]) {
      result.cols = Number.parseInt(argv[++i], 10);
    } else if (arg === '--rows' && argv[i + 1]) {
      result.rows = Number.parseInt(argv[++i], 10);
    }
  }
  return result;
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const manager = new TerminalManager();

  const cols = args.cols ?? process.stdout.columns ?? 80;
  const rows = args.rows ?? process.stdout.rows ?? 24;

  const session = manager.create({
    cwd: args.cwd,
    cols,
    rows,
  });

  console.error(
    `[IsharaTools Phase 1] Started PowerShell session ${session.id} (PID: ${session.pid}, ${cols}x${rows})`
  );
  console.error('[IsharaTools Phase 1] Type "exit" inside PowerShell to close the session.\n');

  const cleanup = (): void => {
    if (process.stdin.isTTY && process.stdin.isRaw) {
      process.stdin.setRawMode(false);
    }
    process.stdin.pause();
  };

  session.on('data', (data: string) => {
    process.stdout.write(data);
  });

  session.on('error', (err: Error) => {
    console.error(`\n[IsharaTools Phase 1] Session error: ${err.message}`);
  });

  session.on('exit', (event) => {
    cleanup();
    console.error(
      `\n[IsharaTools Phase 1] Session ${event.sessionId} exited (code=${event.exitCode}, unexpected=${event.unexpected}).`
    );
    process.exit(event.exitCode ?? 0);
  });

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
  }
  process.stdin.setEncoding('utf8');
  process.stdin.resume();

  process.stdin.on('data', (chunk: string) => {
    if (session.status === 'running') {
      manager.write(session.id, chunk);
    }
  });

  if (process.stdout.isTTY) {
    process.stdout.on('resize', () => {
      if (session.status === 'running' && process.stdout.columns && process.stdout.rows) {
        manager.resize(session.id, process.stdout.columns, process.stdout.rows);
      }
    });
  }

  const handleShutdownSignal = async (): Promise<void> => {
    cleanup();
    await manager.terminateAll();
    process.exit(0);
  };

  process.on('SIGTERM', () => {
    void handleShutdownSignal();
  });
  process.on('SIGHUP', () => {
    void handleShutdownSignal();
  });
}

main().catch((err: unknown) => {
  console.error('[IsharaTools Phase 1] Fatal error:', err);
  process.exit(1);
});
