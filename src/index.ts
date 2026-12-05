export { TerminalManager, TerminalSession } from './terminal-manager.js';
export {
  DEFAULT_SCROLLBACK_BYTES,
  ReadonlyObserverError,
  SessionAccessDeniedError,
  SessionManager,
  type CreateManagedSessionOptions,
  type ManagedSessionInfo,
  type PersistedSessionMetadata,
  type SessionAttachMode,
  type SessionKind,
  type SessionManagerOptions,
} from './session-manager.js';
export {
  InvalidDimensionsError,
  SessionNotFoundError,
  SessionNotRunningError,
  SessionStartupError,
  TerminalError,
  type CreateSessionOptions,
  type TerminalDataEvent,
  type TerminalErrorEvent,
  type TerminalExitEvent,
  type TerminalSessionInfo,
  type TerminalStatus,
} from './types.js';

export { AuthRateLimiter, generateAccessToken, hashSecret, verifySecret } from './server/auth.js';
export {
  IsharaToolsServer,
  type IsharaToolsServerOptions,
  type IsharaToolsServerStartResult,
  type TlsCredentials,
} from './server/isharatools-server.js';
export { RedactingLogger, type Logger, type LogLevel } from './server/logger.js';
export {
  NetworkBindingError,
  isLoopbackHost,
  isOriginAllowed,
  isPrivateLanIPv4,
  listPrivateLanInterfaces,
  resolveBindHost,
  type LanInterfaceInfo,
} from './server/network-guard.js';
export {
  DEFAULT_MAX_MESSAGE_BYTES,
  PROTOCOL_VERSION,
  SESSION_ID_REGEX,
  parseClientMessage,
  serializeSessionInfo,
  type ClientMessage,
  type SerializedSessionInfo,
  type ServerMessage,
} from './server/protocol.js';
