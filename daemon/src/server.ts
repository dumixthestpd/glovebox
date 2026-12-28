/**
 * pocket-codexd WebSocket server: hosts real ChatRuntime instances and speaks the
 * wire protocol in src/remote/protocol.ts.
 *
 * Runtimes survive client disconnects: each runtime host buffers its
 * sequence-numbered query events so a reconnecting client can replay from the
 * last sequence it saw (runtime.attach). Orphaned runtimes are disposed after
 * a grace period.
 */

import * as path from 'path';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { ConnectionAccess } from './connectionAccess';
import { PasskeyService } from './passkey';
import { PendingReviews } from './pendingReviews';
import { SessionGrant } from './sessionAccess';
import type { Server } from 'http';
import type { Socket } from 'node:net';
import { type WebSocket, WebSocketServer } from 'ws';

import { version as DAEMON_VERSION } from '../../manifest.json';
import { attachCodexProcess } from '../vendor/remodex/src/codex-transport';
import { createRelayWatchdog } from '../vendor/remodex/src/relay-watchdog';
import { askDevice, disconnectedQuestion } from './deviceQuestion';
import { transcribe } from './dictation';
import { VoiceUploads } from './voiceUpload';
import { accessSocket, startProof } from './access';
import { prepareDelivery, stageDeviceFile } from './delivery';
import { receiveRead } from './receiveRead';
import { approvedFolders, checkGrants, deviceProjects, mobileScope, sessionRoot } from './mobileWorkspace';
import { historyForDevice } from './historyWire';
import { HostManagement } from './hostManagement';
import { authorizeClient } from './config';
import { continuesDeviceTurn, releaseIdleWriter } from './writer';
import { getCodexCatalog } from './catalog';
import { ProviderRegistry } from '../../src/core/providers/ProviderRegistry';
import { CodexModelDiscoveryService } from '../../src/providers/codex/runtime/CodexModelDiscoveryService';
import type { ProviderId } from '../../src/core/providers/types';
import type { ChatRuntime } from '../../src/core/runtime/ChatRuntime';
import type { ChatTurnMetadata } from '../../src/core/runtime/types';
import type { PocketCodexSettings, Conversation } from '../../src/core/types';
import type PocketCodexPlugin from '../../src/main';
import {
  type ClientMessage,
  generateId,
  localChatTitle,
  type HistoryHydrateParams,
  POCKET_CODEX_PROTOCOL_VERSION,
  preparedTurnToWire,
  PROXIED_RUNTIME_METHODS,
  type QueryEvent,
  queryOptionsFromWire,
  type RuntimeAttachParams,
  type RuntimeCallParams,
  type RuntimeCreateParams,
  type RuntimeQueryParams,
  type RuntimeStateSnapshot,
  type ServerMessage,
  type TitleGenerateParams,
  turnRequestFromWire,
  type WireConversationRef,
  type WireConversationState,
} from '../../src/remote/protocol';

const EVENT_BUFFER_CAP = 1000;
const ORPHAN_GRACE_MS = 30 * 60 * 1000;
const GC_INTERVAL_MS = 5 * 60 * 1000;
const HANDSHAKE_TIMEOUT_MS = 10 * 1000;
const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;


interface RuntimeHost {
  vaultName: string;
  grant?: SessionGrant;
  clientId: string;
  runtimeId: string;
  providerId: ProviderId;
  runtime: ChatRuntime;
  turnId?: string;
  seq: number;
  buffer: Array<{ seq: number; ev: QueryEvent }>;
  ownerSocket: WebSocket | null;
  lastSeen: number;
  queryRunning: boolean;
  activeQueryGrant?: string;
  replayOnly?: boolean;
  reviews?: PendingReviews;
  deferReviews?: boolean;
  publishThread?: boolean;
  vaultReadOnly?: boolean;
  askBeforeAdding?: boolean;
  vaultGrant?: string;
  reconnectWaiters?: Set<() => void>;
  stagedFiles: Set<() => Promise<void>>;
  lastConversation: WireConversationState | null;
  lastDeviceTurn?: string;
  deviceEditing?: boolean;
  proof?: Awaited<ReturnType<typeof startProof>>;
  unlocking?: boolean;
  elevated?: { sessionId: string; used: boolean; expires: number };
}

interface PendingCallback {
  question?: boolean;
  socket: WebSocket;
  resolve: (result: unknown) => void;
  timer: NodeJS.Timeout;
}

export interface PocketCodexServerOptions {
  plugin: PocketCodexPlugin;
  settings: PocketCodexSettings;
  vaultPath: string;
  host: string;
  port: number;
  configPath: string;
  log: (message: string) => void;
}

export class PocketCodexServer {
  private approvals = new WeakMap<WebSocket, ConnectionAccess>();
  private keys?: PasskeyService;
  private wss: WebSocketServer | null = null;
  private readonly hosts = new Map<string, RuntimeHost>();
  private readonly pendingCallbacks = new Map<number, PendingCallback>();
  private nextCallbackId = 1;
  private gcTimer: NodeJS.Timeout | null = null;
  private readonly hostManagement: HostManagement;
  private readonly voiceUploads = new VoiceUploads();
  private readonly installers = new WeakMap<WebSocket, HostManagement>();

  private installer(socket: WebSocket) {
    const installer = this.installers.get(socket);
    if (!installer) throw new Error('Start a chat in this Vault before configuring project tools.');
    return installer;
  }

  constructor(private readonly options: PocketCodexServerOptions) {
    this.hostManagement = new HostManagement(options.vaultPath);
  }

  async start(): Promise<void> {
    const { host, port, log } = this.options;
    const dir = path.join(homedir(), '.glovebox', 'passkey');
    if (existsSync(path.join(dir, 'key.pem'))) {
      try {
        const address = existsSync(path.join(dir,'address.txt')) ? readFileSync(path.join(dir,'address.txt'),'utf8').trim() : undefined;
        const keys = new PasskeyService({host, port:18443, rpID:'glovebox.home.arpa', dir, address,
          verifier:accessSocket, record:'/Library/GloveboxAccess/credential.json'});
        await keys.start();
        this.keys = keys;
        log('[Glovebox] Passkeys available on private HTTPS port 18443');
      } catch { log('[Glovebox] Private HTTPS unavailable. Password authorization remains available.'); }
    }
    const wss = new WebSocketServer({ host, port, perMessageDeflate: {
      serverNoContextTakeover:true, clientNoContextTakeover:true, threshold:4096,
    } });
    this.wss = wss;

    wss.on('connection', (socket, request) => this.handleConnection(socket, request.socket));

    this.gcTimer = setInterval(() => this.collectOrphans(), GC_INTERVAL_MS);
    return new Promise((resolve, reject) => {
      wss.once('listening', () => {
        log(`[pocket-codexd] listening on ws://${host}:${port}`);
        resolve();
      });
      wss.once('error', reject);
    });
  }

  async stop(): Promise<void> {
    this.keys?.close();
    if (this.gcTimer) clearInterval(this.gcTimer);
    for (const host of this.hosts.values()) {
      host.grant?.close();
      host.proof?.close();
      try {
        host.runtime.cleanup();
      } catch {
        // best-effort shutdown
      }
    }
    this.hosts.clear();
    await new Promise<void>((resolve) => {
      this.wss?.close(() => resolve());
    });
  }

  // -------------------------------------------------------------------------

  private handleConnection(socket: WebSocket, transport: Socket): void {
    const { log } = this.options;
    socketMeta.set(socket, { authed: false });
    let lastActivity = Date.now();
    const markActive = () => { lastActivity = Date.now(); };
    const watchdog = createRelayWatchdog({ socket, getLastActivityAt: () => lastActivity });
    socket.on('ping', markActive);
    socket.on('pong', markActive);
    socket.on('message', markActive);
    socket.once('close', watchdog.stop);

    // A health probe sits behind the recording on the same TCP stream.
    // ws emits 'message' only after the entire frame has arrived. Report
    // actual inbound progress so both watchdogs stay alive during a slow upload.
    let lastProgress = lastActivity;
    const onData = () => {
      if (!socketMeta.get(socket)?.authed || socket.readyState !== socket.OPEN) return;
      markActive();
      if (lastActivity - lastProgress < 4000 || socket.bufferedAmount) return;
      lastProgress = lastActivity;
      this.send(socket, { t: 'upload.progress' });
    };
    socket.on('message', () => { lastProgress = Date.now(); });
    transport.on('data', onData);
    socket.once('close', () => transport.off('data', onData));

    const handshakeTimer = setTimeout(() => {
      if (!socketMeta.get(socket)?.authed) socket.terminate();
    }, HANDSHAKE_TIMEOUT_MS);

    socket.on('message', (raw) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(String(raw)) as ClientMessage;
      } catch {
        return;
      }

      const meta = socketMeta.get(socket);
      if (!meta) return;

      if (!meta.authed) {
        if (msg.t !== 'hello') {
          socket.close();
          return;
        }
        clearTimeout(handshakeTimer);
        if (msg.proto !== POCKET_CODEX_PROTOCOL_VERSION) {
          this.send(socket, { t: 'hello.err', error: 'protocol version mismatch' });
          socket.close();
          return;
        }

        const authorization = authorizeClient(this.options.configPath, {
          clientId: msg.clientId,
          clientInfo: msg.clientInfo,
          remoteAddress: this.getRemoteAddress(socket),
        });
        if (!authorization.ok) {
          this.send(socket, { t: 'hello.err', error: authorization.reason ?? 'device not paired' });
          socket.close();
          return;
        }

        meta.authed = true;
        meta.clientId = msg.clientId;
        this.send(socket, {
          t: 'hello.ok',
          proto: POCKET_CODEX_PROTOCOL_VERSION,
          daemonVersion: DAEMON_VERSION,
          vaultPath: this.options.vaultPath,
          vaultName: path.basename(this.options.vaultPath),
          providers: ProviderRegistry.getEnabledProviderIds(
            this.options.settings as unknown as Record<string, unknown>,
          ),
        });
        log(authorization.paired ? '[pocket-codexd] paired and connected client' : '[pocket-codexd] client connected');
        return;
      }

      void this.handleAuthedMessage(socket, msg);
    });

    socket.on('close', () => {
      this.approvals.get(socket)?.close();
      this.approvals.delete(socket);
      socketMeta.delete(socket);
      for (const [id, pending] of this.pendingCallbacks) {
        if (pending.socket !== socket) continue;
        clearTimeout(pending.timer);
        this.pendingCallbacks.delete(id);
        pending.resolve(pending.question ? disconnectedQuestion : null);
      }
      for (const host of this.hosts.values()) {
        if (host.ownerSocket === socket) {
          host.proof?.close();
          host.proof = undefined;
          if (!((host.queryRunning || host.replayOnly) && host.grant?.background) &&
              (host.grant || host.elevated || host.unlocking)) this.stopFullAccess(host);
          host.reviews?.detached();
          host.ownerSocket = null;
          host.lastSeen = Date.now();
        }
      }
    });
  }

  private async handleAuthedMessage(socket: WebSocket, msg: ClientMessage): Promise<void> {
    switch (msg.t) {
      case 'rpc': {
        try {
          const result = await this.dispatchRpc(socket, msg.method, msg.params);
          this.send(socket, { t: 'rpc.ok', id: msg.id, result: jsonSafe(result) }, msg.method==='history.hydrate');
        } catch (err) {
          this.send(socket, {
            t: 'rpc.err',
            id: msg.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }
      case 'cb.res': {
        const pending = this.pendingCallbacks.get(msg.cbId);
        if (pending?.socket === socket) {
          this.pendingCallbacks.delete(msg.cbId);
          clearTimeout(pending.timer);
          pending.resolve(msg.result);
        }
        break;
      }
      case 'q.cancel': {
        const host = this.hosts.get(msg.runtimeId);
        try {
          if (host?.ownerSocket === socket) {
            if (host.grant || host.elevated || host.unlocking) this.stopFullAccess(host);
            else {
              host.proof?.close();
              host.proof = undefined;
              host.runtime.cancel();
            }
          }
        } catch {
          // cancel is best-effort
        }
        break;
      }
      case 'hello':
        break;
    }
  }

  private async dispatchRpc(socket: WebSocket, method: string, params: unknown): Promise<unknown> {
    if (method.startsWith('review.')) {
      const clientId = socketMeta.get(socket)!.clientId!;
      const {vaultName, id} = params as {vaultName:string; id:string};
      if (!vaultName || !deviceProjects(clientId, undefined, vaultName).length) {
        if (method === 'review.list') return [];
        throw new Error('No project for this Vault.');
      }
      const scope = mobileScope(this.options.vaultPath, clientId, undefined, vaultName);
      const reviews = new PendingReviews(path.dirname(scope.codexHome),clientId,vaultName);
      if (method === 'review.list') return reviews.list();
      if (method === 'review.get') {
        const {offset} = params as {offset?:number};
        return offset === undefined ? reviews.get(id) : reviews.part(id,offset);
      }
      if (method === 'review.feedback') {
        reviews.submitFeedback(id,(params as {feedback:Parameters<PendingReviews['submitFeedback']>[1]}).feedback);
        return {ok:true};
      }
      if (method === 'review.withdraw') {
        reviews.clearFeedback(id,(params as {key:string}).key);
        return {ok:true};
      }
      if (method === 'review.remove') {
        reviews.dismiss(id,(params as {applied?:boolean}).applied===true);
        return {ok:true};
      }
      throw new Error('Unknown review action.');
    }
    if (method.startsWith('access.')) {
      const clientId = socketMeta.get(socket)!.clientId!;
      let gate = this.approvals.get(socket);
      if (!gate) {
        gate = new ConnectionAccess(clientId, this.options.vaultPath, this.keys, action => {
          const host = this.requireHost(action.runtimeId);
          if (host.ownerSocket !== socket || host.clientId !== clientId || socket.readyState !== socket.OPEN ||
              host.vaultName !== action.vaultName || host.elevated ||
              (action.renew === undefined && (host.queryRunning || host.grant)) ||
              host.unlocking || host.proof || (host.runtime.getSessionId() !== action.sessionId && !(action.renew && action.sessionId === null))) {
            throw new Error('Conversation changed. Unlock the active chat again.');
          }
          if (host.replayOnly) throw new Error('This turn has finished.');
          if (action.renew !== undefined) {
            if (!host.grant || !action.timing) throw new Error('The original grant has ended.');
            return host.grant.changeTiming(action.renew, action.timing);
          }
          host.grant = new SessionGrant(action.sessionId, accessSocket, () => this.stopFullAccess(host),
            undefined, action.turnMinutes, action.timing);
          return host.grant.details();
        });
        this.approvals.set(socket, gate);
      }
      return gate.dispatch(method, params);
    }
    if (method.startsWith('runtime.') && method !== 'runtime.create') {
      const host = this.hosts.get((params as { runtimeId: string }).runtimeId);
      if (host?.replayOnly && method !== 'runtime.attach' && method !== 'runtime.dispose') {
        throw new Error('This turn has finished.');
      }
      const attachingTurn = method === 'runtime.attach' && host?.grant?.background;
      if (host?.grant && !attachingTurn && !['runtime.query','runtime.dispose','runtime.call','runtime.extend','runtime.lock'].includes(method)) {
        throw new Error('Lock this chat before changing the connection.');
      }
      if ((host?.elevated || host?.unlocking) && method !== 'runtime.dispose') {
        throw new Error('Finish or stop the authorized turn first.');
      }
      const disposingTurn = method === 'runtime.dispose' && host?.grant?.background &&
        host.grant.id === (params as {sessionGrant?: string}).sessionGrant;
      if (host && (host.clientId !== socketMeta.get(socket)?.clientId ||
          (method !== 'runtime.attach' && !disposingTurn && host.ownerSocket !== socket))) {
        throw new Error('Runtime belongs to another device');
      }
    }
    switch (method) {
      case 'runtime.create':
        return this.rpcRuntimeCreate(socket, params as RuntimeCreateParams);
      case 'runtime.extend':
      case 'runtime.lock': {
        const { runtimeId, id } = params as {runtimeId: string; id: string};
        const host = this.requireHost(runtimeId);
        if (!host.grant || host.grant.id !== id) throw new Error('Authorization already ended.');
        if (method === 'runtime.extend') return host.grant.extend(id);
        this.stopFullAccess(host);
        return { ok:true };
      }
      case 'runtime.access.start': {
        const { runtimeId, sessionId, startLoginRequest } = params as {
          runtimeId: string; sessionId: string; startLoginRequest: string;
        };
        const host = this.requireHost(runtimeId);
        if (host.queryRunning || !sessionId || host.runtime.getSessionId() !== sessionId) {
          throw new Error('Open an existing idle conversation before authorizing.');
        }
        host.proof?.close();
        host.proof = undefined;
        const proof = await startProof(accessSocket, startLoginRequest);
        if (this.hosts.get(runtimeId) !== host || host.ownerSocket !== socket || host.queryRunning
          || host.proof || host.runtime.getSessionId() !== sessionId) {
          proof.close();
          throw new Error('Conversation changed. Start authorization again.');
        }
        host.proof = proof;
        return { loginResponse: proof.loginResponse };
      }
      case 'runtime.attach':
        return this.rpcRuntimeAttach(socket, params as RuntimeAttachParams);
      case 'runtime.dispose': {
        const { runtimeId } = params as { runtimeId: string };
        const host = this.hosts.get(runtimeId);
        if (host) {
          this.hosts.delete(runtimeId);
          host.grant?.close();
          host.proof?.close();
          try {
            host.runtime.cleanup();
          } catch {
            // disposed anyway
          }
        }
        return { ok: true };
      }
      case 'runtime.call':
        return this.rpcRuntimeCall(params as RuntimeCallParams);
      case 'runtime.query':
        return this.rpcRuntimeQuery(params as RuntimeQueryParams);
      case 'history.hydrate':
        return this.rpcHistoryHydrate(params as HistoryHydrateParams, socketMeta.get(socket)!.clientId!);
      case 'history.delete':
        return { ok: true }; // Device deletion never removes a Mac transcript.
      case 'aux.generateTitle':
        return { title: localChatTitle((params as TitleGenerateParams).userMessage) };
      case 'daemon.status':
        return {
          daemonVersion: DAEMON_VERSION,
          vaultPath: this.options.vaultPath,
          runtimes: this.hosts.size,
        };
      case 'host.workspaces.browse': {
        const options = params == null ? {} : params as { path?: unknown; mode?: string; vaultName?: string };
        if (typeof options !== 'object' || Object.keys(options).some(key => !['path','mode','vaultName'].includes(key))) throw new Error('Invalid folder request.');
        const projects = deviceProjects(socketMeta.get(socket)!.clientId!, undefined, options.vaultName);
        return approvedFolders(projects.map(p => ({
          references: options.mode === 'work' ? [] : p.references,
          workspaces: options.mode === 'link' ? [] : p.workspaces,
        })), options.path);
      }
      case 'host.mcp.install.presets': {
        const name = (params as { vaultName?: string } | null)?.vaultName;
        if (name) {
          const scope = mobileScope(this.options.vaultPath, socketMeta.get(socket)!.clientId!, undefined, name);
          this.installers.set(socket, new HostManagement(this.options.vaultPath, undefined, path.join(scope.codexHome, 'config.toml')));
        }
        return { presets: this.installer(socket).presets() };
      }
      case 'host.mcp.install.prepare': {
        const options = params as { preset?: unknown };
        if (!options || typeof options !== 'object' || Object.keys(options).some(key => key !== 'preset')) throw new Error('Invalid MCP install request.');
        const clientId = socketMeta.get(socket)?.clientId;
        if (!clientId) throw new Error('Paired device required.');
        return this.installer(socket).prepareInstall(options.preset, clientId);
      }
      case 'host.mcp.install.commit': {
        const options = params as { token?: unknown };
        if (!options || typeof options !== 'object' || Object.keys(options).some(key => key !== 'token')) throw new Error('Invalid MCP confirmation.');
        const clientId = socketMeta.get(socket)?.clientId;
        if (!clientId) throw new Error('Paired device required.');
        return this.installer(socket).commitInstall(options.token, clientId);
      }
      case 'voice.media':
      case 'voice.upload':
      case 'voice.transcribe': {
        const client = socketMeta.get(socket)?.clientId;
        if (!client) throw new Error('Paired device required.');
        if (method === 'voice.media') return this.voiceUploads.media(client,params);
        if (method === 'voice.upload') return this.voiceUploads.upload(client, params);
        if (params && typeof params === 'object' && 'data' in params) return transcribe(params.data);
        return this.voiceUploads.finish(client, params);
      }
      case 'codex.catalog': {
        const options = params == null ? {} : params as { refresh?: unknown };
        if (typeof options !== 'object'
          || Object.keys(options).some(key => key !== 'refresh')
          || (options.refresh !== undefined && typeof options.refresh !== 'boolean')) {
          throw new Error('Invalid Codex catalog request');
        }
        return getCodexCatalog(
          this.options.settings,
          options?.refresh === true
            ? () => new CodexModelDiscoveryService(this.options.plugin).discoverModels(AbortSignal.timeout(15000))
            : undefined,
        );
      }
      default:
        throw new Error(`Unknown RPC method: ${method}`);
    }
  }

  private rpcRuntimeCreate(socket: WebSocket, params: RuntimeCreateParams): unknown {
    const providerId = params.providerId;
    const clientId = socketMeta.get(socket)!.clientId!;
    if (providerId !== 'codex' || params.mobileVault !== true || !params.vaultName) {
      throw new Error('Use Glovebox with a named device Vault and Codex.');
    }
    const runtime = ProviderRegistry.createChatRuntime({
      plugin: this.options.plugin,
      providerId,
    });
    if (!runtime.setMobileVaultHandler) throw new Error('Device editing unavailable.');
    const scope = mobileScope(this.options.vaultPath, clientId, undefined, params.vaultName);
    checkGrants(scope.project, params.workspacePath, params.contextPaths);
    const selection = this.hostManagement.validateSelection(params.workspacePath, params.contextPaths);
    const workspace = selection.workspacePath ?? scope.workspace;
    const installer = new HostManagement(this.options.vaultPath, undefined, path.join(scope.codexHome, 'config.toml'));
    this.installers.set(socket, installer);

    const host: RuntimeHost = {
      clientId,
      runtimeId: generateId('rt'),
      vaultName: params.vaultName,
      providerId,
      runtime,
      seq: 0,
      buffer: [],
      ownerSocket: socket,
      lastSeen: Date.now(),
      queryRunning: false,
      stagedFiles: new Set(),
      reviews: params.pendingReviews ? new PendingReviews(path.dirname(scope.codexHome), clientId, params.vaultName) : undefined,
      lastConversation: null,
    };
    {
      host.deviceEditing = true;
      const { codexHome } = scope;
      runtime.setMobileVaultHandler(async request => {
        const args = request as { action: string; filename?: unknown; path?: string; revision?: string; preset?: unknown; folder?: string };
        if (args.action === 'mkdir' && !(params.fileManagement && params.folderCreation === true)) {
          return { ok: false, error: 'Update Glovebox on the device to create folders.' };
        }
        if (params.fileManagement !== true && (['move', 'trash'].includes(args.action) || args.folder !== undefined)) {
          return { ok: false, error: 'Update the device plugin and open a new chat to organize files.' };
        }
        if (!host.queryRunning || this.hosts.get(host.runtimeId) !== host) return null;
        if (args.action==='review') {
          if (!host.reviews) return {ok:false,error:'This device does not support saved reviews.'};
          try {
            const op = request as {operation?:string;id?:string;after?:string};
            const result = host.reviews.manage(op,!!host.vaultReadOnly);
            if (['archive','restore','revise'].includes(op.operation ?? '')) this.sendEvent(host,'reviewsChanged',null);
            return result;
          } catch (error) { return {ok:false,error:error instanceof Error ? error.message : 'Review unavailable.'}; }
        }
        const canQueue = !!host.reviews && ['replace','edit_file','deliver','move','trash','mkdir'].includes(args.action);
        if (host.vaultReadOnly && ['replace','edit_file','deliver','move','trash','mkdir'].includes(args.action)) {
          return {ok:false,status:'read_only',error:'Vault access is read-only for this turn. Do not retry.'};
        }
        if (!host.ownerSocket && ['read','find'].includes(args.action) && host.reviews) {
          this.emit(host, {k:'chunk',chunk:{type:'text',content:'\n\n_Waiting up to 5 minutes for the device Vault…_\n\n'}});
          await this.waitForDevice(host);
        }
        const owner = host.ownerSocket;
        if ((!owner && !canQueue) || !host.queryRunning || this.hosts.get(host.runtimeId) !== host) return null;
        const deviceCall = async (payload: unknown) => {
          const retire = (newId?:string) => {
            try {
              if (host.reviews?.finishRevision(payload as Record<string,unknown>,newId)) this.sendEvent(host,'reviewsChanged',null);
            } catch {
              this.emit(host,{k:'chunk',chunk:{type:'notice',level:'warning',content:'The earlier draft could not be archived. Check Vault reviews.'}});
            }
          };
          const queue = (uncertain = false) => {
            if (!canQueue || !host.queryRunning || this.hosts.get(host.runtimeId) !== host) return null;
            const result = host.reviews!.add(payload as Record<string,unknown>,uncertain,host.vaultGrant);
            if (!uncertain) retire(result.id);
            const label=result.automatic?'Waiting for device sync':'Pending device review';
            this.emit(host, {k:'chunk',chunk:{type:'text',content:'\n\n_'+label+' · ' + result.id.slice(0,8) + '_\n\n'}});
            this.sendEvent(host,'reviewsChanged',null);
            return result;
          };
          // Large device-bound attachments use the resumable review download, including Full sync.
          const encoded = (payload as {base64?:unknown})?.base64;
          if (canQueue && (payload as {patch?:unknown})?.patch && Buffer.byteLength(JSON.stringify(payload))>256*1024) return queue();
          if (canQueue && typeof encoded==='string' && encoded.length>256*1024) return queue();
          if (canQueue && (host.deferReviews || host.reviews?.shouldQueueSource(args) || !owner || owner.readyState !== owner.OPEN || owner !== host.ownerSocket)) return queue();
          // Surface handoffs that can require a decision. Routine reads should
          // never inject status paragraphs into the assistant's Markdown.
          if (['replace', 'edit_file', 'deliver', 'install_mcp', 'move', 'trash', 'mkdir'].includes(args.action)) {
            this.emit(host, { k: 'chunk', chunk: { type: 'text', content: '\n\n_Sending proposal to Obsidian…_\n\n' } });
          }
          const result = await this.bridgeCallback(host, 'mobileVault', canQueue ? { ...(payload as object), canDefer:true, vaultGrant:host.vaultGrant } : payload);
          if (canQueue && (!result || (result as {status?:string}).status === 'defer')) return queue(!result);
          if (canQueue && (result as {status?:string})?.status==='applied') retire();
          if (args.action==='replace' && (result as {status?:string})?.status==='changed') {
            return {ok:false,status:'conflict',saved:false,error:'No write occurred. Reread the current source, preserve user edits and submit a fresh proposal now. Ask only for ambiguous overlap.'};
          }
          if (!result && host.queryRunning && host.ownerSocket === owner) {
            this.emit(host, { k: 'chunk', chunk: { type: 'error', content: 'No device response. Check the note before retrying.' } });
          }
          return result;
        };
        try {
          if (args.action === 'install_mcp') {
            const proposal = installer.prepareInstall(args.preset, host.clientId);
            if (proposal.installed) return { ok: true, status: 'configured', message: proposal.summary };
            const confirmation = await deviceCall({ action: 'confirm_mcp', summary: proposal.summary });
            if (owner !== host.ownerSocket || !host.queryRunning) return null;
            if (!confirmation || typeof confirmation !== 'object'
              || (confirmation as { confirmed?: unknown }).confirmed !== true) {
              return { ok: false, status: 'rejected' };
            }
            const installed = await installer.commitInstall(proposal.token, host.clientId);
            if (owner !== host.ownerSocket || !host.queryRunning) return null;
            return { ok: true, status: 'installed', message: installed.message };
          }
          if (args.action === 'read') {
            const staged = host.stagedFiles;
            const result = await deviceCall({...args,chunked:true});
            const live = () => !!owner && staged === host.stagedFiles && owner === host.ownerSocket && host.queryRunning && this.hosts.get(host.runtimeId) === host;
            if (!live()) return null;
            if (result && typeof result === 'object' && 'transfer' in result) {
              return await receiveRead(workspace,result,staged,async part=>{
                if (!live()) return null;
                const reply = await this.bridgeCallback(host,'mobileVault',part);
                return live() ? reply : null;
              },live);
            }
            host.reviews?.remember(result);
            return await stageDeviceFile(workspace, result, staged, live);
          }
          if (args.action !== 'deliver' && args.action !== 'edit_file') return await deviceCall(request);
          const prepared = await prepareDelivery(workspace, args.filename);
          const payload = args.action==='edit_file' && typeof args.path==='string' && host.reviews?.supportsPatch(args.revision)
            ? host.reviews.textPatch(args.path,args.revision,prepared) : prepared;
          if ((!canQueue && host.ownerSocket !== owner) || !host.queryRunning) return null;
          return await deviceCall({
            ...payload, action: args.action, path: args.path, revision: args.revision, folder: args.folder,
          });
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : 'File unavailable' };
        }
      }, { workspace, codexHome, contextPaths: selection.contextPaths, attach: attachCodexProcess,
        fileManagement: params.fileManagement === true,
        askBeforeAdding: () => host.askBeforeAdding === true,
        folderCreation: params.fileManagement === true && params.folderCreation === true,
        backgroundDeadline: () => host.grant?.backgroundDeadline,
        takeFullAccess: threadId => {
          if (host.grant) {
            if (!host.queryRunning || (!host.ownerSocket && !host.grant.background) || this.hosts.get(host.runtimeId) !== host) {
              throw new Error('Authorization ended.');
            }
            host.grant.bindThread(threadId);
            return true;
          }
          const grant = host.elevated;
          if (!grant) return false;
          if (grant.used || grant.sessionId !== threadId || Date.now() >= grant.expires ||
            !host.ownerSocket || this.hosts.get(host.runtimeId) !== host) {
            throw new Error('Expired or mismatched full access authorization.');
          }
          grant.used = true;
          return true;
        },
      });
    }
    this.hosts.set(host.runtimeId, host);
    this.wireRuntimeCallbacks(host);
    this.options.log(`[pocket-codexd] runtime created: ${host.runtimeId} (${providerId})`);

    return {
      mobileVault: true,
      turnIds: true,
      runtimeId: host.runtimeId,
      workspacePath: workspace,
      contextPaths: selection.contextPaths,
      state: this.snapshot(host, { consume: false }),
    };
  }

  private rpcRuntimeAttach(socket: WebSocket, params: RuntimeAttachParams): unknown {
    const host = this.hosts.get(params.runtimeId);
    if (!host) return { found: false };
    if (host.grant && (!host.grant.background || host.grant.id !== params.sessionGrant ||
        (!host.queryRunning && !host.replayOnly))) throw new Error('Background turn unavailable.');

    host.proof?.close();
    host.proof = undefined;
    if (host.ownerSocket !== socket) host.reviews?.detached();
    host.ownerSocket = socket;
    // The initial list request may have raced a final offline submission.
    if (host.vaultGrant) this.sendEvent(host,'reviewsChanged',null);
    host.reconnectWaiters?.forEach(wake => wake());
    host.lastSeen = Date.now();
    // An interrupted send can leave the previous completed turn in the replay buffer.
    if (params.turnId && params.turnId !== host.turnId) {
      return { found:true, turnMissing:true, queryActive:host.queryRunning };
    }
    for (const entry of host.buffer) {
      if (entry.seq > params.fromSeq) {
        this.send(socket, { t: 'q.ev', runtimeId: host.runtimeId, turnId: host.turnId, seq: entry.seq, ev: entry.ev });
      }
    }
    return {
      found: true,
      state: host.replayOnly ? undefined : this.snapshot(host, { consume: false }),
      queryActive: host.queryRunning,
    };
  }

  private async rpcRuntimeCall(params: RuntimeCallParams): Promise<unknown> {
    const host = this.requireHost(params.runtimeId);
    const method = params.method;
    if (method === 'steer') {
      if (!host.queryRunning || !host.ownerSocket) return false;
      // The owning socket can update only the turn already authorized by runtime.query.
      host.grant?.assertTurn(host.activeQueryGrant, host.runtime.getSessionId());
    }
    if (host.grant) {
      if (method === 'syncConversationState' && (params.args?.[0] as WireConversationState | null)?.sessionId === host.runtime.getSessionId()) return null;
      if (!['ensureReady','isReady','setResumeCheckpoint','steer'].includes(method)) throw new Error('Lock this chat before changing the runtime.');
    }
    if (!PROXIED_RUNTIME_METHODS.has(method) && method !== 'syncConversationState') {
      throw new Error(`Runtime method not allowed: ${method}`);
    }

    if (method === 'syncConversationState') {
      const [conversation, externalContextPaths] = (params.args ?? []) as [
        WireConversationState | null,
        string[] | undefined,
      ];
      host.lastDeviceTurn = undefined;
      host.lastConversation = conversation ?? null;
      host.runtime.syncConversationState(conversation, externalContextPaths);
      return null;
    }

    const runtime = host.runtime as unknown as Record<string, (...args: unknown[]) => unknown>;
    const fn = runtime[method];
    if (typeof fn !== 'function') {
      throw new Error(`Runtime method unavailable: ${method}`);
    }
    const result = fn.apply(host.runtime, params.args ?? []);
    return result instanceof Promise ? await result : result;
  }

  private stopFullAccess(host: RuntimeHost): void {
    if (!this.hosts.delete(host.runtimeId)) return;
    host.reconnectWaiters?.forEach(wake => wake());
    host.grant?.close();
    host.proof?.close();
    if (host.queryRunning || host.unlocking) {
      this.emit(host, { k: 'err', error: 'Full access stopped or expired.' });
    }
    if (host.grant) this.sendEvent(host, 'disposed', null);
    void host.runtime.cleanup();
  }

  private async rpcRuntimeQuery(params: RuntimeQueryParams): Promise<unknown> {
    const host = this.requireHost(params.runtimeId);
    if (host.queryRunning) {
      throw new Error('A query is already running on this runtime');
    }

    const { access, ...signed } = params;
    const wantsFull = params.request.text.startsWith('@full ');
    if (host.grant || params.sessionGrant !== undefined) {
      if (!host.grant || access || !host.ownerSocket) throw new Error('Full access ended. Unlock this chat again.');
      host.grant.assertTurn(params.sessionGrant, params.conversation?.sessionId ?? null);
      host.grant.assertTurn(params.sessionGrant, host.runtime.getSessionId());
    } else if (access || wantsFull) {
      const sessionId = params.conversation?.sessionId;
      const owner = host.ownerSocket;
      const proof = host.proof;
      if (!access || !wantsFull || !proof || !sessionId || host.runtime.getSessionId() !== sessionId ||
          !params.request.text.slice(6).trim() || !owner) {
        throw new Error('Authorize this request from the current Glovebox session.');
      }
      host.unlocking = true;
      try {
        await proof.finish(signed, access, () => this.stopFullAccess(host));
        if (host.ownerSocket !== owner || this.hosts.get(host.runtimeId) !== host ||
            host.runtime.getSessionId() !== sessionId) throw new Error('Session changed.');
        host.elevated = { sessionId, used: false, expires: Date.now() + 900_000 };
      } catch {
        this.stopFullAccess(host);
        throw new Error('Authorization failed.');
      } finally {
        host.unlocking = false;
      }
    } else {
      host.proof?.close();
      host.proof = undefined;
    }
    const request = turnRequestFromWire(params.request);
    if (!host.grant && !host.elevated && params.conversation !== undefined && !continuesDeviceTurn(host.lastDeviceTurn, params.history, params.conversation)) {
      host.lastConversation = params.conversation ?? null;
      host.runtime.syncConversationState(params.conversation ?? null, params.externalContextPaths);
    }

    host.reviews?.reset();
    const missingReview=params.revisesReviewId && !params.vaultReadOnly &&
      host.reviews?.beginRevision(params.revisesReviewId)==='missing';
    const feedback=request.reviewFeedback;
    const reviewId=params.revisesReviewId;
    if (feedback) {
      if (!host.reviews || !reviewId || missingReview || params.vaultReadOnly) throw new Error('Review unavailable.');
      host.reviews.startFeedback(reviewId,feedback.key,feedback.chat);
      this.sendEvent(host,'reviewsChanged',null);
    }
    host.publishThread = host.deviceEditing && !params.conversation?.sessionId;
    host.deferReviews = !!feedback || !!missingReview || params.deferReviews === true;
    host.vaultReadOnly = params.vaultReadOnly === true;
    host.askBeforeAdding = params.askBeforeAdding === true;
    host.vaultGrant = !host.vaultReadOnly && !host.deferReviews && !params.revisesReviewId &&
      typeof params.vaultGrant==='string' && /^[0-9a-f-]{36}$/.test(params.vaultGrant) ? params.vaultGrant : undefined;
    host.queryRunning = true;
    host.activeQueryGrant = params.sessionGrant;
    host.turnId = params.turnId;
    host.buffer = [];
    host.seq = 0;

    void (async () => {
      try {
        await releaseIdleWriter(this.hosts, host);
        if (this.hosts.get(host.runtimeId) !== host) return;
        const prepared = host.runtime.prepareTurn(request);
        if (missingReview) {
          prepared.prompt='The linked proposal is no longer pending. Use the supplied draft and feedback, read the current device source first and submit a fresh proposal if still needed. Preserve newer work. Leave other review entries alone. Ask about ambiguous overlap.\n\n'+prepared.prompt;
          this.sendEvent(host,'reviewsChanged',null);
          this.emit(host,{k:'chunk',chunk:{type:'text',
            content:'\n\n_The previous draft is no longer pending. Checking your feedback against the current note._\n\n'}});
        }
        this.emit(host, { k: 'prepared', prepared: preparedTurnToWire(prepared) });

        const options = queryOptionsFromWire(params.options);
        for await (const chunk of host.runtime.query(prepared, params.history, options)) {
          this.emit(host, { k: 'chunk', chunk: jsonSafe(chunk) as typeof chunk });
        }
        const state = this.snapshot(host, { consume: true });
        host.lastDeviceTurn = host.deviceEditing && state.sessionId && !state.sessionInvalidated
          ? state.turnMetadata?.assistantMessageId ?? state.turnMetadata?.userMessageId : undefined;
        this.emit(host, { k: 'state', state });
        this.emit(host, { k: 'end' });
      } catch (err) {
        this.emit(host, { k: 'err', error: err instanceof Error ? err.message : String(err) });
      } finally {
        host.queryRunning = false;
        if (feedback && reviewId) {
          try { host.reviews?.endFeedback(reviewId,feedback.key); }
          catch { this.options.log('[glovebox] Feedback status needs refresh.'); }
          this.sendEvent(host,'reviewsChanged',null);
        }
        host.reconnectWaiters?.forEach(wake => wake());
        host.activeQueryGrant = undefined;
        if (host.grant?.background && this.hosts.get(host.runtimeId) === host) {
          // Keep only the completed event stream available to a reconnecting client.
          host.grant.close();
          host.replayOnly = true;
          host.lastSeen = Date.now();
          void host.runtime.cleanup();
        }
        if (host.elevated) this.stopFullAccess(host);
        host.reviews?.releaseText();
        const staged = [...host.stagedFiles];
        host.stagedFiles = new Set();
        await Promise.allSettled(staged.map(remove => remove()));
      }
    })();

    return { accepted: true };
  }

  private async rpcHistoryHydrate(params: HistoryHydrateParams, clientId: string): Promise<unknown> {
    if (params.providerId !== 'codex') throw new Error('Codex device sessions only.');
    const conversation = conversationFromRef(params.conversation);
    const state = conversation.providerState ?? {};
    const source = state.forkSource as { sessionId?: string } | undefined;
    const root = sessionRoot(clientId, state.threadId || conversation.sessionId || source?.sessionId, params.vaultName);
    if (!root) return { messages: [] };
    conversation.providerState = {
      ...state, transcriptRootPath: root, sessionFilePath: undefined, forkSourceSessionFilePath: undefined,
      forkSourceTranscriptRootPath: root,
      forkSource: source && sessionRoot(clientId, source.sessionId, params.vaultName) === root ? source : undefined,
    };
    await ProviderRegistry
      .getConversationHistoryService(params.providerId)
      .hydrateConversationHistory(conversation, this.options.vaultPath);

    for (const message of conversation.messages) {
      if (message.images) {
        for (const image of message.images) {
          if (image.data && image.data.length > 1_000_000) image.data = '';
        }
      }
    }

    return jsonSafe({
      messages: historyForDevice(conversation.messages),
      usage: conversation.usage,
      providerState: conversation.providerState,
    });
  }

  // -------------------------------------------------------------------------

  private wireRuntimeCallbacks(host: RuntimeHost): void {
    const { runtime } = host;

    runtime.setApprovalCallback(async (toolName, input, description, options) => {
      const result = await this.bridgeCallback(host, 'approval', {
        toolName,
        input,
        description,
        options: jsonSafe(options),
      });
      return (result ?? 'deny') as Awaited<ReturnType<NonNullable<Parameters<ChatRuntime['setApprovalCallback']>[0]>>>;
    });

    runtime.setAskUserQuestionCallback(async (input, signal) => {
      const turn = host.turnId;
      const result = await askDevice({
        active: () => !signal?.aborted && host.queryRunning && host.turnId===turn &&
          this.hosts.get(host.runtimeId)===host,
        online: () => !!host.ownerSocket && host.ownerSocket.readyState===host.ownerSocket.OPEN,
        wait: ms => this.waitForDevice(host,ms,signal),
        send: ms => this.bridgeCallback(host,'askUser',{input:jsonSafe(input)},signal,ms),
      },CALLBACK_TIMEOUT_MS);
      return (result ?? null) as Record<string, string | string[]> | null;
    });

    runtime.setExitPlanModeCallback((async (...args: unknown[]) => {
      return this.bridgeCallback(host, 'exitPlanMode', { args: jsonSafe(args) });
    }) as Parameters<ChatRuntime['setExitPlanModeCallback']>[0]);

    runtime.setPermissionModeSyncCallback((mode) => {
      this.sendEvent(host, 'permissionModeSync', mode);
    });

    runtime.setAutoTurnCallback((result) => {
      this.sendEvent(host, 'autoTurn', jsonSafe(result));
    });

    runtime.onReadyStateChange((ready) => {
      this.sendEvent(host, 'ready', ready);
    });
  }

  private waitForDevice(host: RuntimeHost, timeout=CALLBACK_TIMEOUT_MS, signal?:AbortSignal): Promise<void> {
    const waiters = host.reconnectWaiters ??= new Set();
    return new Promise(resolve => {
      const wake = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort',wake);
        waiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, timeout);
      signal?.addEventListener('abort',wake,{once:true});
      timer.unref();
      waiters.add(wake);
    });
  }

  private bridgeCallback(host: RuntimeHost, kind: 'approval' | 'askUser' | 'exitPlanMode' | 'mobileVault', payload: unknown, signal?: AbortSignal, timeout=CALLBACK_TIMEOUT_MS): Promise<unknown> {
    const socket = host.ownerSocket;
    if (!socket || socket.readyState !== socket.OPEN) {
      return Promise.resolve(null);
    }
    if (signal?.aborted) return Promise.resolve(null);
    const cbId = this.nextCallbackId++;
    return new Promise((resolve) => {
      const finish = (value: unknown) => {
        signal?.removeEventListener('abort', dismiss);
        resolve(value);
      };
      const dismiss = () => {
        if (!this.pendingCallbacks.delete(cbId)) return;
        clearTimeout(timer);
        finish(null);
        if (kind === 'askUser') this.sendEvent(host, 'questionClosed', cbId);
      };
      const timer = setTimeout(dismiss, timeout);
      this.pendingCallbacks.set(cbId, { socket, resolve: finish, timer, question: kind==='askUser' });
      signal?.addEventListener('abort', dismiss, { once: true });
      if (kind === 'askUser') payload = { ...payload as object, questionId: cbId };
      this.send(socket, { t: 'cb', cbId, runtimeId: host.runtimeId, kind, payload });
    });
  }

  private emit(host: RuntimeHost, ev: QueryEvent): void {
    // Persist the new thread on the device before an offline review can outlive the app.
    if (host.publishThread && ev.k === 'chunk' && host.runtime.getSessionId()) {
      host.publishThread = false;
      this.emit(host, {k:'state',state:this.snapshot(host,{consume:false})});
    }
    host.seq++;
    host.buffer.push({ seq: host.seq, ev });
    if (host.buffer.length > EVENT_BUFFER_CAP) {
      host.buffer.splice(0, host.buffer.length - EVENT_BUFFER_CAP);
    }
    const socket = host.ownerSocket;
    if (socket && socket.readyState === socket.OPEN) {
      this.send(socket, { t: 'q.ev', runtimeId: host.runtimeId, turnId: host.turnId, seq: host.seq, ev });
    }
  }

  private sendEvent(host: RuntimeHost, kind: 'ready' | 'permissionModeSync' | 'autoTurn' | 'disposed' | 'reviewsChanged' | 'questionClosed', payload: unknown): void {
    const socket = host.ownerSocket;
    if (socket && socket.readyState === socket.OPEN) {
      this.send(socket, { t: 'ev', runtimeId: host.runtimeId, kind, payload });
    }
  }

  private snapshot(host: RuntimeHost, opts: { consume: boolean }): RuntimeStateSnapshot {
    const { runtime } = host;
    let turnMetadata: ChatTurnMetadata | undefined;
    let sessionUpdates: Partial<Conversation> | undefined;
    let sessionInvalidated = false;

    if (opts.consume) {
      sessionInvalidated = safeCall(() => runtime.consumeSessionInvalidation()) ?? false;
      turnMetadata = safeCall(() => runtime.consumeTurnMetadata());
      sessionUpdates = safeCall(() => {
        const conversation = host.lastConversation
          ? (conversationFromRef({
            id: 'remote',
            providerId: host.providerId,
            sessionId: host.lastConversation.sessionId,
            providerState: host.lastConversation.providerState,
          }))
          : null;
        return runtime.buildSessionUpdates({ conversation, sessionInvalidated }).updates;
      });
    }

    return {
      sessionId: safeCall(() => runtime.getSessionId()) ?? null,
      isReady: safeCall(() => runtime.isReady()) ?? false,
      sessionInvalidated,
      turnMetadata: turnMetadata ? (jsonSafe(turnMetadata) as ChatTurnMetadata) : undefined,
      sessionUpdates: sessionUpdates ? (jsonSafe(sessionUpdates) as Partial<Conversation>) : undefined,
    };
  }

  private requireHost(runtimeId: string): RuntimeHost {
    const host = this.hosts.get(runtimeId);
    if (!host) {
      throw new Error(`Unknown runtime: ${runtimeId}`);
    }
    host.lastSeen = Date.now();
    return host;
  }

  private collectOrphans(): void {
    const now = Date.now();
    for (const [runtimeId, host] of this.hosts) {
      const orphaned = !host.ownerSocket || host.ownerSocket.readyState !== host.ownerSocket.OPEN;
      if ((orphaned || host.replayOnly) && !host.queryRunning && now - host.lastSeen > ORPHAN_GRACE_MS) {
        this.hosts.delete(runtimeId);
        try {
          host.runtime.cleanup();
        } catch {
          // disposed anyway
        }
        this.options.log(`[pocket-codexd] disposed orphaned runtime ${runtimeId}`);
      }
    }
  }

  private send(socket: WebSocket, msg: ServerMessage, compress=false): void {
    try {
      socket.send(JSON.stringify(msg), { compress });
    } catch {
      // socket raced shut; reattach replays from the buffer
    }
  }

  private getRemoteAddress(socket: WebSocket): string | undefined {
    return (socket as unknown as { _socket?: { remoteAddress?: string } })._socket?.remoteAddress;
  }
}

const socketMeta = new WeakMap<WebSocket, { authed: boolean; clientId?: string }>();

function conversationFromRef(ref: WireConversationRef): Conversation {
  return {
    id: ref.id,
    providerId: ref.providerId,
    title: '',
    createdAt: ref.createdAt ?? Date.now(),
    updatedAt: Date.now(),
    sessionId: ref.sessionId,
    providerState: ref.providerState,
    messages: [],
  };
}

function safeCall<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/** Strip functions/cycles so every payload survives JSON.stringify. */
function jsonSafe<T>(value: T): T {
  if (value === undefined || value === null) return value;
  try {
    return JSON.parse(JSON.stringify(value, (_key, v: unknown) => {
      if (typeof v === 'function') return undefined;
      if (v instanceof Set) return [...v];
      if (v instanceof Map) return Object.fromEntries(v);
      return v;
    })) as T;
  } catch {
    return value;
  }
}

export type { Server };
