/**
 * WebSocket client for the Pocket Codex daemon. Platform-pure: relies on the
 * global WebSocket available in Obsidian's webview (and Node >= 22 for tests).
 *
 * One client is shared by all remote runtimes; it owns reconnection, RPC
 * correlation, and fan-out of per-runtime stream events and callbacks.
 */

import {
  type CallbackKind,
  type ClientMessage,
  generateId,
  POCKET_CODEX_PROTOCOL_VERSION,
  type QueryEvent,
  type ServerMessage,
} from './protocol';
import { voiceTimeoutMs } from './voiceProtocol';

export interface RemoteClientConfig {
  url: string;
}

export interface DaemonInfo {
  daemonVersion: string;
  vaultPath: string;
  vaultName: string;
  providers: string[];
}

type QueryEventHandler = (seq: number, ev: QueryEvent, turnId?: string) => void;
type RuntimeEventHandler = (kind: string, payload: unknown) => void;
type CallbackHandler = (kind: CallbackKind, payload: unknown) => Promise<unknown>;
type ConnectionListener = (state: RemoteConnectionState) => void;

export type RemoteConnectionState = 'disconnected' | 'connecting' | 'connected' | 'offline';

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

const RECONNECT_BASE_MS = 800;
const MAX_RETRIES = 3;
const HANDSHAKE_MS = 4000;
const UNREACHABLE = 'Cannot reach the Mac after 3 retries. Check EasyTier and Glovebox on the Mac, then try again.';
const RPC_TIMEOUT_MS = 120_000;
// Deadline for a health probe on an established socket.
const CONNECT_TIMEOUT_MS = 12_000;
const CLIENT_ID_STORAGE_KEY = 'claudian-praetor.remoteClientId';

function rpcTimeoutMs(method: string, params: unknown) {
  switch (method) {
    case 'host.mcp.install.commit': return 330_000;
    case 'codex.catalog': return 20_000;
    case 'voice.media':
    case 'voice.upload': return 30_000;
    case 'voice.transcribe': {
      const clip=params as {media?:boolean;total?:number}|null;
      // Compressed size cannot determine the decoded duration. The Mac enforces
      // the precise deadline after decoding. WebSocket health checks stay active.
      return clip?.media ? 850_000 : voiceTimeoutMs(clip?.total) + 15_000;
    }
    case 'runtime.attach': return 8_000;
    case 'daemon.status': return CONNECT_TIMEOUT_MS;
    default: return RPC_TIMEOUT_MS;
  }
}

function getPersistentClientId(): string {
  if (typeof window === 'undefined') return generateId('client');

  try {
    const stored = window.localStorage?.getItem(CLIENT_ID_STORAGE_KEY);
    if (stored) return stored;

    const next = typeof window.crypto?.randomUUID === 'function' ? 'client-' + crypto.randomUUID() : generateId('client');
    window.localStorage?.setItem(CLIENT_ID_STORAGE_KEY, next);
    return next;
  } catch {
    return generateId('client');
  }
}

export class RemoteClient {
  readonly clientId = getPersistentClientId();

  private config: RemoteClientConfig | null = null;
  private ws: WebSocket | null = null;
  private state: RemoteConnectionState = 'disconnected';
  private helloDone = false;
  private handshakeTimer: number | null = null;
  private checking?: WebSocket;
  private idleTimer?: number;
  private stableTimer?: number;
  private received = 0;

  private scheduleHealthCheck(): void {
    if (!this.ws) return;
    window.clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(() => {
      if (this.state !== 'connected') return;
      this.scheduleHealthCheck();
      if (!document.hidden) this.checkConnection();
    }, 15000);
  }

  private daemonInfo: DaemonInfo | null = null;

  private readonly pendingDisposals = new Map<string, { sessionGrant: string; expires: number }>();
  private nextRpcId = 1;
  private pendingRpcs = new Map<number, PendingRpc>();

  private queryHandlers = new Map<string, QueryEventHandler>();
  private runtimeEventHandlers = new Map<string, RuntimeEventHandler>();
  private callbackHandlers = new Map<string, CallbackHandler>();
  private connectionListeners = new Set<ConnectionListener>();
  private onReconnected: (() => void) | null = null;

  private reconnectAttempt = 0;
  private needsReattach = false;
  private reconnectTimer: number | null = null;
  private closedByUser = false;
  private connectWaiters: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];

  configure(config: RemoteClientConfig): void {
    const changed = !this.config
      || this.config.url !== config.url;
    if (changed) this.pendingDisposals.clear();
    this.config = config;
    if (changed && (this.ws || this.reconnectTimer !== null)) {
      this.close();
      if (config.url) void this.ensureConnected().catch(() => undefined);
    }
  }

  getDaemonInfo(): DaemonInfo | null {
    return this.daemonInfo;
  }

  getState(): RemoteConnectionState {
    return this.state;
  }

  onConnectionChange(listener: ConnectionListener): () => void {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  }

  /** Invoked after a successful re-handshake so runtimes can re-attach. */
  setReconnectedHook(hook: (() => void) | null): void {
    this.onReconnected = hook;
  }

  setQueryEventHandler(runtimeId: string, handler: QueryEventHandler | null): void {
    if (handler) this.queryHandlers.set(runtimeId, handler);
    else this.queryHandlers.delete(runtimeId);
  }

  setRuntimeEventHandler(runtimeId: string, handler: RuntimeEventHandler | null): void {
    if (handler) this.runtimeEventHandlers.set(runtimeId, handler);
    else this.runtimeEventHandlers.delete(runtimeId);
  }

  setCallbackHandler(runtimeId: string, handler: CallbackHandler | null): void {
    if (handler) this.callbackHandlers.set(runtimeId, handler);
    else this.callbackHandlers.delete(runtimeId);
  }

  // A suspended WebView may retain an OPEN socket after the tunnel has disappeared.
  checkConnection(): void {
    if (!this.config?.url || this.closedByUser) return;
    if (this.state !== 'connected') {
      if (this.state === 'disconnected' || this.state === 'offline') void this.ensureConnected().catch(() => undefined);
      return;
    }
    const socket = this.ws;
    if (!socket || this.checking === socket) return;
    this.checking = socket;
    const received = this.received;
    void this.rpc('daemon.status', {}).catch(() => {
      if (socket === this.ws && received === this.received && !this.closedByUser) this.handleDisconnect();
    }).finally(() => {
      if (this.checking === socket) this.checking = undefined;
    });
  }

  async ensureConnected(): Promise<void> {
    if (this.state === 'connected' && this.helloDone) {
      if (this.ws?.readyState === WebSocket.OPEN) return;
      this.handleDisconnect();
    }
    if (!this.config?.url) {
      throw new Error("Remote daemon is not configured. Pair this device from Glovebox settings on your Mac.");
    }

    this.closedByUser = false;
    await new Promise<void>((resolve,reject) => {
      this.connectWaiters.push({resolve,reject});
      // All callers share one connection cycle, including its backoff and limit.
      if (!this.ws && this.reconnectTimer === null && this.state !== 'connecting') {
        this.reconnectAttempt = 0;
        this.openSocket();
      }
    });
  }

  async rpc<TResult>(method: string, params: unknown): Promise<TResult> {
    await this.ensureConnected();
    if (this.ws?.readyState !== WebSocket.OPEN) {
      if (this.state === 'connected') this.handleDisconnect();
      throw new Error('Mac disconnected before sending the request.');
    }
    const id = this.nextRpcId++;
    const msg: ClientMessage = { t: 'rpc', id, method, params };

    return new Promise<TResult>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pendingRpcs.delete(id);
        if ((method === 'runtime.query' || method === 'runtime.attach') && this.state === 'connected') {
          // Reconnect to reconcile an uncertain acknowledgement without running a second turn.
          this.handleDisconnect();
        }
        reject(new Error(`Remote call ${method} timed out`));
      }, rpcTimeoutMs(method, params));

      this.pendingRpcs.set(id, {
        resolve: (result) => {
          window.clearTimeout(timer);
          resolve(result as TResult);
        },
        reject: (error) => {
          window.clearTimeout(timer);
          reject(error);
        },
      });
      this.send(msg);
    });
  }

  // A tab may close while offline. Keep the cancellation in the shared client
  // until the same daemon acknowledges it, without retaining the tab or its text.
  disposeBackground(runtimeId: string, sessionGrant: string, expires: number) {
    this.pendingDisposals.set(runtimeId, { sessionGrant, expires });
    if (this.state === 'connected') this.flushDisposals();
  }

  private flushDisposals() {
    for (const [runtimeId, entry] of this.pendingDisposals) {
      if (entry.expires <= Date.now()) {
        this.pendingDisposals.delete(runtimeId);
        continue;
      }
      void this.rpc('runtime.dispose', { runtimeId, sessionGrant: entry.sessionGrant })
        .then(() => this.pendingDisposals.delete(runtimeId))
        .catch(() => { /* retry on the next handshake */ });
    }
  }

  /** Fire-and-forget message (e.g. q.cancel). */
  notify(msg: ClientMessage): void {
    this.send(msg);
  }

  close(): void {
    this.closedByUser = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.handleDisconnect();
  }

  // -------------------------------------------------------------------------

  private openSocket(): void {
    if (!this.config) return;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.setState('connecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.config.url);
    } catch (err) {
      this.setState('offline');
      this.failWaiters(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    this.ws = ws;
    this.handshakeTimer = window.setTimeout(() => {
      if (ws === this.ws && !this.helloDone) this.handleDisconnect();
    }, HANDSHAKE_MS);
    ws.onopen = () => {
      if (!this.config || ws !== this.ws) return;
      const hello: ClientMessage = {
        t: 'hello',
        proto: POCKET_CODEX_PROTOCOL_VERSION,
        clientId: this.clientId,
        clientInfo: this.getClientInfo(),
      };
      try { ws.send(JSON.stringify(hello)); } catch { this.handleDisconnect(); }
    };
    ws.onmessage = (event) => {
      if (ws === this.ws) this.handleMessage(String(event.data));
    };
    ws.onclose = () => {
      if (ws === this.ws) this.handleDisconnect();
    };
    ws.onerror = () => {
      // onclose follows; nothing to do here
    };
  }

  private handleMessage(raw: string): void {
    let msg: ServerMessage;
    try {
      msg = JSON.parse(raw) as ServerMessage;
    } catch {
      return;
    }

    this.received++;
    if (this.helloDone) this.scheduleHealthCheck();
    switch (msg.t) {
      case 'hello.ok': {
        this.clearHandshake();
        this.helloDone = true;
        this.daemonInfo = {
          daemonVersion: msg.daemonVersion,
          vaultPath: msg.vaultPath,
          vaultName: msg.vaultName,
          providers: msg.providers,
        };
        const wasReconnect = this.needsReattach || this.reconnectAttempt > 0;
        this.needsReattach = false;
        // A handshake alone does not prove that a runtime can be reattached.
        this.stableTimer = window.setTimeout(() => { this.reconnectAttempt = 0; }, 15_000);
        this.scheduleHealthCheck();
        this.setState('connected');
        this.flushDisposals();
        for (const waiter of this.connectWaiters.splice(0)) waiter.resolve();
        if (wasReconnect) this.onReconnected?.();
        break;
      }
      case 'hello.err': {
        this.closedByUser = true; // not paired/protocol mismatch: don't retry-loop
        this.failWaiters(new Error(`Daemon rejected connection: ${msg.error}`));
        this.teardownSocket();
        this.setState('offline');
        break;
      }
      case 'rpc.ok': {
        const pending = this.pendingRpcs.get(msg.id);
        this.pendingRpcs.delete(msg.id);
        pending?.resolve(msg.result);
        break;
      }
      case 'rpc.err': {
        const pending = this.pendingRpcs.get(msg.id);
        this.pendingRpcs.delete(msg.id);
        pending?.reject(new Error(msg.error));
        break;
      }
      case 'q.ev': {
        this.queryHandlers.get(msg.runtimeId)?.(msg.seq, msg.ev, msg.turnId);
        break;
      }
      case 'cb': {
        void this.dispatchCallback(msg.cbId, msg.runtimeId, msg.kind, msg.payload);
        break;
      }
      case 'ev': {
        this.runtimeEventHandlers.get(msg.runtimeId)?.(msg.kind, msg.payload);
        break;
      }
    }
  }

  private async dispatchCallback(
    cbId: number,
    runtimeId: string,
    kind: CallbackKind,
    payload: unknown,
  ): Promise<void> {
    const socket = this.ws;
    const handler = this.callbackHandlers.get(runtimeId);
    let result: unknown = null;
    if (handler) {
      try {
        result = await handler(kind, payload);
      } catch {
        result = null;
      }
    }
    if (!socket || socket !== this.ws) return;
    this.send({ t: 'cb.res', cbId, result });
  }

  private handleDisconnect(): void {
    if (this.helloDone) this.needsReattach = true;
    this.teardownSocket();
    const error = new Error("Connection to the Glovebox daemon was lost");
    for (const pending of this.pendingRpcs.values()) pending.reject(error);
    this.pendingRpcs.clear();
    if (this.closedByUser) {
      this.setState('disconnected');
      this.failWaiters(error);
      return;
    }
    if (this.reconnectAttempt >= MAX_RETRIES) {
      this.setState('offline');
      this.failWaiters(new Error(UNREACHABLE));
      return;
    }
    this.scheduleReconnect();
    this.setState('disconnected');
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return;
    const delay = RECONNECT_BASE_MS * 2 ** this.reconnectAttempt;
    this.reconnectAttempt++;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closedByUser) this.openSocket();
    }, delay);
  }

  private clearHandshake(): void {
    if (this.handshakeTimer !== null) window.clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
  }

  private teardownSocket(): void {
    window.clearTimeout(this.idleTimer);
    window.clearTimeout(this.stableTimer);
    this.clearHandshake();
    this.helloDone = false;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      try {
        ws.close();
      } catch {
        // already closed
      }
    }
  }

  private setState(state: RemoteConnectionState): void {
    if (this.state === state) return;
    this.state = state;
    for (const listener of this.connectionListeners) {
      try {
        listener(state);
      } catch {
        // listener errors must not break the client
      }
    }
  }

  private failWaiters(error: Error): void {
    for (const waiter of this.connectWaiters.splice(0)) waiter.reject(error);
  }

  private send(msg: ClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const payload = JSON.stringify(msg);
      try { this.ws.send(payload); } catch { this.handleDisconnect(); }
    }
  }

  private getClientInfo(): string {
    try {
      return navigator.userAgent || 'Obsidian mobile';
    } catch {
      return 'Obsidian mobile';
    }
  }
}
