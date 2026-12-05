import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { Terminal } from '@xterm/xterm';

const PROTOCOL_VERSION = 1;
const MAX_RECONNECT_DELAY_MS = 30_000;
const BASE_RECONNECT_DELAY_MS = 1000;

type ConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'authenticating'
  | 'connected'
  | 'reconnecting';

interface SerializedSessionInfo {
  id: string;
  pid: number;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
  status: string;
  exitCode?: number;
  kind?: 'powershell' | 'gemini';
  label?: string;
}

type ServerMessage =
  | { v: number; type: 'auth.required' }
  | { v: number; type: 'auth.ok'; sessionCount: number }
  | { v: number; type: 'session.list'; sessions: SerializedSessionInfo[] }
  | {
      v: number;
      type: 'session.attached';
      session: SerializedSessionInfo;
      role: 'controller' | 'observer';
      history?: string;
    }
  | { v: number; type: 'session.detached'; sessionId: string }
  | {
      v: number;
      type: 'session.role_changed';
      sessionId: string;
      role: 'controller' | 'observer';
      reason: string;
    }
  | { v: number; type: 'session.status'; session: SerializedSessionInfo; unexpected?: boolean }
  | { v: number; type: 'terminal.output'; sessionId: string; data: string }
  | { v: number; type: 'error'; code: string; message: string }
  | { v: number; type: 'pong' };

const statusBadge = document.getElementById('status-badge') as HTMLSpanElement;
const sessionSelect = document.getElementById('session-select') as HTMLSelectElement;
const sessionKindSelect = document.getElementById('session-kind-select') as HTMLSelectElement;
const newSessionBtn = document.getElementById('new-session-btn') as HTMLButtonElement;
const terminateSessionBtn = document.getElementById('terminate-session-btn') as HTMLButtonElement;
const disconnectBtn = document.getElementById('disconnect-btn') as HTMLButtonElement;
const errorBanner = document.getElementById('error-banner') as HTMLDivElement;
const errorText = document.getElementById('error-text') as HTMLSpanElement;
const errorDismiss = document.getElementById('error-dismiss') as HTMLButtonElement;
const terminalContainer = document.getElementById('terminal-container') as HTMLDivElement;
const authOverlay = document.getElementById('auth-overlay') as HTMLElement;
const authForm = document.getElementById('auth-form') as HTMLFormElement;
const tokenInput = document.getElementById('token-input') as HTMLInputElement;
const authError = document.getElementById('auth-error') as HTMLDivElement;
const connectBtn = document.getElementById('connect-btn') as HTMLButtonElement;
const sessionMeta = document.getElementById('session-meta') as HTMLDivElement;
const copyBtn = document.getElementById('copy-btn') as HTMLButtonElement;
const pasteBtn = document.getElementById('paste-btn') as HTMLButtonElement;
const pasteModal = document.getElementById('paste-modal') as HTMLElement;
const pasteTextarea = document.getElementById('paste-textarea') as HTMLTextAreaElement;
const pasteCancel = document.getElementById('paste-cancel') as HTMLButtonElement;
const pasteSend = document.getElementById('paste-send') as HTMLButtonElement;

const term = new Terminal({
  cursorBlink: true,
  scrollback: 5000,
  allowProposedApi: true,
  fontSize: window.innerWidth < 600 ? 13 : 14,
  fontFamily: "'Cascadia Mono', 'Consolas', 'DejaVu Sans Mono', monospace",
  theme: {
    background: '#0d1117',
    foreground: '#e6edf3',
    cursor: '#2f81f7',
    selectionBackground: 'rgba(47, 129, 247, 0.35)',
  },
});

const fitAddon = new FitAddon();
const unicode11Addon = new Unicode11Addon();
term.loadAddon(fitAddon);
term.loadAddon(unicode11Addon);
term.unicode.activeVersion = '11';
term.open(terminalContainer);
fitAddon.fit();

let ws: WebSocket | null = null;
let inMemoryToken: string | null = null;
let attachedSessionId: string | null = null;
let currentRole: 'controller' | 'observer' = 'controller';
let userDisconnected = false;
let reconnectAttempts = 0;
let reconnectTimer: number | null = null;
let ctrlActive = false;
let altActive = false;
let lastSentCols = 0;
let lastSentRows = 0;

function setConnectionState(state: ConnectionState): void {
  const labels: Record<ConnectionState, string> = {
    disconnected: 'Disconnected',
    connecting: 'Connecting...',
    authenticating: 'Authenticating...',
    connected: 'Connected',
    reconnecting: 'Reconnecting...',
  };
  statusBadge.textContent = labels[state];
  statusBadge.className = `status-badge status-${state}`;

  const isConnected = state === 'connected';
  sessionSelect.disabled = !isConnected;
  sessionKindSelect.disabled = !isConnected;
  newSessionBtn.disabled = !isConnected;
  terminateSessionBtn.disabled = !isConnected || !attachedSessionId;
  disconnectBtn.hidden = state === 'disconnected';
  connectBtn.disabled = state === 'connecting' || state === 'authenticating';
}

function showBannerError(message: string): void {
  errorText.textContent = message;
  errorBanner.hidden = false;
}

function hideBannerError(): void {
  errorBanner.hidden = true;
  errorText.textContent = '';
}

function showAuthError(message: string): void {
  authError.textContent = message;
  authError.hidden = false;
}

function hideAuthError(): void {
  authError.hidden = true;
  authError.textContent = '';
}

function sendProtocol(payload: Record<string, unknown>): void {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ v: PROTOCOL_VERSION, ...payload }));
  }
}

function sendTerminalInput(raw: string): void {
  if (!attachedSessionId || !ws || ws.readyState !== WebSocket.OPEN) {
    return;
  }

  let data = raw;
  if (ctrlActive && data.length === 1) {
    const code = data.toUpperCase().charCodeAt(0);
    if (code >= 64 && code <= 95) {
      data = String.fromCharCode(code - 64);
    }
    setModifier('ctrl', false);
  }
  if (altActive && data.length > 0) {
    data = `\x1b${data}`;
    setModifier('alt', false);
  }

  sendProtocol({
    type: 'terminal.input',
    sessionId: attachedSessionId,
    data,
  });
}

function setModifier(mod: 'ctrl' | 'alt', active: boolean): void {
  if (mod === 'ctrl') {
    ctrlActive = active;
  } else {
    altActive = active;
  }
  const btn = document.querySelector<HTMLButtonElement>(`.key-mod[data-mod="${mod}"]`);
  if (btn) {
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
}

function syncResize(): void {
  fitAddon.fit();
  const cols = term.cols;
  const rows = term.rows;
  if (!attachedSessionId || cols < 1 || rows < 1) {
    return;
  }
  if (cols === lastSentCols && rows === lastSentRows) {
    return;
  }
  lastSentCols = cols;
  lastSentRows = rows;
  sendProtocol({
    type: 'terminal.resize',
    sessionId: attachedSessionId,
    cols,
    rows,
  });
}

function updateSessionList(sessions: SerializedSessionInfo[]): void {
  sessionSelect.innerHTML = '';
  if (sessions.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'No active sessions';
    sessionSelect.appendChild(opt);
    return;
  }

  for (const s of sessions) {
    const opt = document.createElement('option');
    opt.value = s.id;
    const tag = s.label ?? (s.kind === 'gemini' ? 'Gemini CLI' : 'PowerShell');
    opt.textContent = `${tag} (${s.pid}) ${s.cols}x${s.rows}`;
    if (s.id === attachedSessionId) {
      opt.selected = true;
    }
    sessionSelect.appendChild(opt);
  }
}

function updateSessionMeta(session: SerializedSessionInfo | null): void {
  terminateSessionBtn.disabled = !session;
  if (!session) {
    sessionMeta.textContent = 'Not attached';
    return;
  }
  const tag = session.label ?? (session.kind === 'gemini' ? 'Gemini CLI' : 'PowerShell');
  sessionMeta.textContent = `${tag} • ${session.id.slice(0, 8)} • PID ${session.pid} • ${session.cols}x${session.rows} • ${currentRole} • ${session.status}`;
}

function scheduleReconnect(): void {
  if (userDisconnected || !inMemoryToken) {
    setConnectionState('disconnected');
    return;
  }
  if (reconnectTimer !== null) {
    return;
  }

  const delay = Math.min(
    MAX_RECONNECT_DELAY_MS,
    BASE_RECONNECT_DELAY_MS * Math.pow(2, reconnectAttempts)
  );
  const jitter = Math.floor(Math.random() * 400);
  reconnectAttempts += 1;
  setConnectionState('reconnecting');
  showBannerError(`Connection lost. Reconnecting in ${Math.round((delay + jitter) / 1000)}s...`);

  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    connectWebSocket();
  }, delay + jitter);
}

function connectWebSocket(): void {
  if (!inMemoryToken) {
    setConnectionState('disconnected');
    authOverlay.hidden = false;
    return;
  }

  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsProto}//${window.location.host}/ws`;

  setConnectionState(reconnectAttempts > 0 ? 'reconnecting' : 'connecting');
  ws = new WebSocket(wsUrl);

  ws.addEventListener('open', () => {
    setConnectionState('authenticating');
  });

  ws.addEventListener('message', (event) => {
    let msg: ServerMessage;
    try {
      msg = JSON.parse(String(event.data)) as ServerMessage;
    } catch {
      showBannerError('Received malformed message from server.');
      return;
    }

    switch (msg.type) {
      case 'auth.required':
        if (inMemoryToken) {
          sendProtocol({ type: 'auth', token: inMemoryToken });
        }
        break;

      case 'auth.ok':
        reconnectAttempts = 0;
        hideAuthError();
        hideBannerError();
        authOverlay.hidden = true;
        setConnectionState('connected');
        term.focus();
        sendProtocol({ type: 'session.list' });
        if (attachedSessionId) {
          // Re-attach to the exact same session on reconnect; never silently create a new one.
          sendProtocol({ type: 'session.attach', sessionId: attachedSessionId });
        }
        break;

      case 'session.list':
        updateSessionList(msg.sessions);
        if (!attachedSessionId && msg.sessions.length > 0) {
          sendProtocol({ type: 'session.attach', sessionId: msg.sessions[0].id });
        }
        break;

      case 'session.attached':
        attachedSessionId = msg.session.id;
        currentRole = msg.role;
        lastSentCols = 0;
        lastSentRows = 0;
        term.reset();
        if (msg.history) {
          term.write(msg.history);
        }
        updateSessionMeta(msg.session);
        sendProtocol({ type: 'session.list' });
        syncResize();
        term.focus();
        break;

      case 'session.role_changed':
        if (msg.sessionId === attachedSessionId) {
          currentRole = msg.role;
          showBannerError(msg.reason);
        }
        break;

      case 'session.detached':
        if (attachedSessionId === msg.sessionId) {
          attachedSessionId = null;
          updateSessionMeta(null);
        }
        break;

      case 'session.status':
        if (msg.session.id === attachedSessionId) {
          updateSessionMeta(msg.session);
          if (msg.session.status === 'exited' || msg.session.status === 'terminated') {
            showBannerError(
              `PowerShell session ended (code=${msg.session.exitCode ?? 'unknown'}).`
            );
            attachedSessionId = null;
            sendProtocol({ type: 'session.list' });
          }
        }
        break;

      case 'terminal.output':
        if (msg.sessionId === attachedSessionId) {
          term.write(msg.data);
        }
        break;

      case 'error':
        if (
          msg.code === 'AUTH_FAILED' ||
          msg.code === 'AUTH_TIMEOUT' ||
          msg.code === 'AUTH_LOCKED'
        ) {
          inMemoryToken = null;
          userDisconnected = true;
          authOverlay.hidden = false;
          showAuthError(msg.message);
          setConnectionState('disconnected');
        } else if (msg.code === 'SESSION_NOT_FOUND' && attachedSessionId) {
          showBannerError('Previous session no longer exists. Select or create a session.');
          attachedSessionId = null;
          updateSessionMeta(null);
          sendProtocol({ type: 'session.list' });
        } else {
          showBannerError(`${msg.code}: ${msg.message}`);
        }
        break;

      case 'pong':
        break;
    }
  });

  ws.addEventListener('close', (ev) => {
    ws = null;
    if (ev.code === 4001) {
      inMemoryToken = null;
      authOverlay.hidden = false;
      setConnectionState('disconnected');
      return;
    }
    if (userDisconnected) {
      setConnectionState('disconnected');
      return;
    }
    scheduleReconnect();
  });

  ws.addEventListener('error', () => {
    if (authOverlay.hidden === false) {
      showAuthError('Unable to reach WebSocket server. Check TLS certificate and URL.');
    }
  });
}

// Terminal user input -> PTY stdin
term.onData((data) => {
  sendTerminalInput(data);
});

// Auth form submit
authForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const candidate = tokenInput.value.trim();
  if (!candidate) {
    showAuthError('Access token is required.');
    return;
  }
  hideAuthError();
  hideBannerError();
  inMemoryToken = candidate;
  tokenInput.value = '';
  userDisconnected = false;
  reconnectAttempts = 0;
  connectWebSocket();
});

// Session switch
sessionSelect.addEventListener('change', () => {
  const targetId = sessionSelect.value;
  if (targetId && targetId !== attachedSessionId) {
    sendProtocol({ type: 'session.attach', sessionId: targetId });
  }
});

// Explicit new session button
newSessionBtn.addEventListener('click', () => {
  fitAddon.fit();
  const kind = sessionKindSelect.value === 'gemini' ? 'gemini' : 'powershell';
  sendProtocol({
    type: 'session.create',
    kind,
    cols: term.cols,
    rows: term.rows,
  });
});

// Explicit terminate session button
terminateSessionBtn.addEventListener('click', () => {
  if (attachedSessionId) {
    sendProtocol({
      type: 'session.terminate',
      sessionId: attachedSessionId,
    });
  }
});

// Explicit disconnect
disconnectBtn.addEventListener('click', () => {
  userDisconnected = true;
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    ws.close(1000, 'User disconnected');
    ws = null;
  }
  inMemoryToken = null;
  attachedSessionId = null;
  updateSessionMeta(null);
  setConnectionState('disconnected');
  authOverlay.hidden = false;
});

errorDismiss.addEventListener('click', () => {
  hideBannerError();
});

// Mobile accessory key bar (prevent focus theft from xterm.js)
document.querySelectorAll<HTMLButtonElement>('.key-btn[data-mod]').forEach((btn) => {
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const mod = btn.dataset.mod as 'ctrl' | 'alt';
    setModifier(mod, mod === 'ctrl' ? !ctrlActive : !altActive);
    term.focus();
  });
});

document.querySelectorAll<HTMLButtonElement>('.key-btn[data-seq]').forEach((btn) => {
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const seq = btn.dataset.seq;
    if (seq) {
      sendTerminalInput(seq);
    }
    term.focus();
  });
});

copyBtn.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  const selection = term.getSelection();
  if (!selection) {
    showBannerError('Select text in the terminal first to copy.');
    return;
  }
  void navigator.clipboard.writeText(selection).catch(() => {
    showBannerError('Clipboard write failed. Use browser selection menu.');
  });
});

pasteBtn.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  if (navigator.clipboard && navigator.clipboard.readText) {
    void navigator.clipboard
      .readText()
      .then((text) => {
        if (text) {
          sendTerminalInput(text);
        }
        term.focus();
      })
      .catch(() => {
        pasteTextarea.value = '';
        pasteModal.hidden = false;
        pasteTextarea.focus();
      });
  } else {
    pasteTextarea.value = '';
    pasteModal.hidden = false;
    pasteTextarea.focus();
  }
});

pasteCancel.addEventListener('click', () => {
  pasteModal.hidden = true;
  term.focus();
});

pasteSend.addEventListener('click', () => {
  const text = pasteTextarea.value;
  pasteModal.hidden = true;
  if (text) {
    sendTerminalInput(text);
  }
  term.focus();
});

// Responsive resize handling (including Android virtual keyboard resize)
let resizeTimer: number | null = null;
const scheduleResize = (): void => {
  if (resizeTimer !== null) {
    clearTimeout(resizeTimer);
  }
  resizeTimer = window.setTimeout(() => {
    resizeTimer = null;
    syncResize();
  }, 80);
};

const resizeObserver = new ResizeObserver(() => {
  scheduleResize();
});
resizeObserver.observe(terminalContainer);

if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', scheduleResize);
}
window.addEventListener('resize', scheduleResize);

setConnectionState('disconnected');
