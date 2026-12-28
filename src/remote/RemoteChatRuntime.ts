/**
 * ChatRuntime implementation that proxies a real provider runtime hosted by
 * the Pocket Codex daemon on the user's desktop machine.
 *
 * Synchronous ChatRuntime methods are served from a local mirror of the
 * server-side runtime state; the mirror is updated by sequence-numbered
 * stream events, so brief disconnects (screen lock, network blips) replay
 * losslessly via `runtime.attach`.
 *
 * Remote transport and per-turn mobile authorization.
 */

import type { App } from 'obsidian';

import type { ProviderCapabilities, ProviderId } from '../core/providers/types';
import type { ChatRuntime, HostWorkspace } from '../core/runtime/ChatRuntime';
import type {
  ApprovalCallback,
  ApprovalCallbackOptions,
  AskUserQuestionCallback,
  AutoTurnCallback,
  AutoTurnResult,
  ChatRewindMode,
  ChatRewindResult,
  ChatRuntimeConversationState,
  ChatRuntimeEnsureReadyOptions,
  ChatRuntimeQueryOptions,
  ChatTurnMetadata,
  ChatTurnRequest,
  ExitPlanModeCallback,
  PreparedChatTurn,
  SessionUpdateResult,
} from '../core/runtime/types';
import type {
  ChatMessage,
  Conversation,
  SlashCommand,
  StreamChunk,
  ToolCallInfo,
} from '../core/types';
import type { GrantInfo } from './AccessActions';
import { authorize, fullAccessPrompt } from './FullAccess';
import { deferReviewKey } from './pendingTypes';
import {
  type ApprovalCallbackPayload,
  type CallbackKind,
  generateId,
  type QueryEvent,
  queryOptionsToWire,
  type RuntimeAttachParams,
  type RuntimeAttachResult,
  type RuntimeCallParams,
  type RuntimeCreateParams,
  type RuntimeCreateResult,
  type RuntimeQueryParams,
  type RuntimeStateSnapshot,
  turnRequestToWire,
} from './protocol';
import type { RemoteClient } from './RemoteClient';
import { askBeforeAdding, vaultGrant, vaultMode, type VaultPermission } from './VaultAccess';

interface QueryQueueItem {
  ev: QueryEvent;
}

class AsyncEventQueue {
  private items: QueryQueueItem[] = [];
  private waiter: ((item: QueryQueueItem | null) => void) | null = null;
  private closed = false;

  push(ev: QueryEvent): void {
    if (this.closed) return;
    const item = { ev };
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter(item);
    } else {
      this.items.push(item);
    }
  }

  close(): void {
    this.closed = true;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter(null);
    }
  }

  async next(): Promise<QueryQueueItem | null> {
    if (this.items.length > 0) {
      return this.items.shift() ?? null;
    }
    if (this.closed) return null;
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }
}

const COMPACT_COMMAND_PATTERN = /^\/compact(\s|$)/i;

export class RemoteChatRuntime implements ChatRuntime {
  readonly providerId: ProviderId;

  private readonly app?: App;
  private canceledGeneration = 0;
  private grant?: Omit<GrantInfo, 'remaining'> & {expires:number};
  private accessListeners = new Set<(expires:number, background:boolean, adjustable?:boolean, resettable?:boolean) => void>();
  private stopWatching?: () => void;
  private authorizing = false;
  private stopPending = false;

  onAccessChange(listener: (expires:number, background:boolean, adjustable?:boolean, resettable?:boolean) => void) {
    this.accessListeners.add(listener);
    listener(this.grant?.expires ?? 0, !!(this.grant?.background || this.grant?.turnMinutes), !!this.grant?.timing, !!this.grant?.timing?.minutes);
    return () => { this.accessListeners.delete(listener); };
  }

  private updateGrant(result?: GrantInfo) {
    this.grant = result ? {...result, expires:result.unlimited ? Infinity : Date.now()+result.remaining} : undefined;
    this.accessListeners.forEach(f => f(this.grant?.expires ?? 0, !!(this.grant?.background || this.grant?.turnMinutes), !!this.grant?.timing, !!this.grant?.timing?.minutes));
  }

  async unlockAccess() {
    if (!this.app || !this.mobileVault?.vaultName || this.authorizing || this.grant) throw new Error('Full access unavailable.');
    this.authorizing = true;
    const generation = this.canceledGeneration;
    try {
      const runtimeId = await this.ensureRuntime();
      const conversation = this.conversationState;
      const result = await authorize(this.app, this.client, {
        kind:'session', vaultName:this.mobileVault.vaultName, runtimeId, sessionId:conversation?.sessionId ?? null,
      });
      if (generation !== this.canceledGeneration || this.disposed || this.runtimeId !== runtimeId ||
          this.conversationState !== conversation || this.workspaceKey !== JSON.stringify(this.workspaceSource?.() ?? null)) {
        void this.client.rpc('runtime.lock', {runtimeId,id:result.id}).catch(() => undefined);
        throw new Error('Chat changed during authorization.');
      }
      this.updateGrant(result);
    } finally { this.authorizing = false; }
  }

  isBackgroundTurn() {
    return !!(this.grant?.background || this.grant?.turnMinutes) && this.queryActive;
  }

  async extendAccess() {
    const grant = this.grant;
    if (!grant || grant.expires <= Date.now() || !this.runtimeId) throw new Error('Unlock this chat again.');
    const result = grant.timing && !grant.timing.minutes
      ? await this.changeAccessTime()
      : await this.client.rpc<GrantInfo>('runtime.extend', {runtimeId:this.runtimeId,id:grant.id});
    if (this.grant === grant && result.id === grant.id) this.updateGrant(result);
  }

  async changeAccessTime(): Promise<GrantInfo> {
    const grant = this.grant;
    if (!this.app || !grant?.timing || !this.mobileVault?.vaultName || !this.runtimeId || this.authorizing) {
      throw new Error('Unlock this chat again.');
    }
    this.authorizing = true;
    try {
      const next = await authorize(this.app, this.client, {
        kind:'session', vaultName:this.mobileVault.vaultName, runtimeId:this.runtimeId,
        sessionId:this.conversationState?.sessionId ?? null, renew:grant.id, timing:grant.timing,
      });
      if (this.grant !== grant || next.id !== grant.id) throw new Error('The original grant has ended.');
      this.updateGrant(next);
      return next;
    } finally { this.authorizing = false; }
  }

  lockAccess() {
    if (this.authorizing) this.canceledGeneration++;
    if (!this.grant) return;
    const offline = this.isBackgroundTurn() && this.client.getState?.() !== 'connected';
    this.activeQueue?.push({k:'err',error: offline
      ? 'Stop queued. The Mac may keep running until this device reconnects or access expires.'
      : Date.now() >= this.grant.expires
      ? 'Full access expired. Returned to workspace permissions.'
      : 'Full access ended. Returned to workspace permissions.'});
    this.cancel();
    this.activeQueue?.close();
    this.releaseRuntime();
    this.setReady(false);
  }
  private readonly mobileVault?: { readonly vaultName?: string; call: (payload: unknown, permission?:VaultPermission) => Promise<unknown>; cancel: () => void };
  private readonly client: RemoteClient;
  private readonly capabilities: ProviderCapabilities;

  private runtimeId: string | null = null;
  private workspaceSource?: () => HostWorkspace;
  private workspaceKey = '';

  bindWorkspace(source: () => HostWorkspace) {
    this.workspaceSource = source;
  }

  private creating: Promise<string> | null = null;
  private disposed = false;

  // Mirror of server-side state
  private sessionId: string | null = null;
  private ready = false;
  private sessionInvalidated = false;
  private turnMetadata: ChatTurnMetadata = {};
  private sessionUpdates: Partial<Conversation> | null = null;
  private lastEventSeq = 0;
  private turnIds = false;
  private turnId?: string;

  private activeQueue: AsyncEventQueue | null = null;
  private question?: { id?: number; controller: AbortController };
  private queryActive = false;

  private conversationState: ChatRuntimeConversationState | null = null;
  private externalContextPaths: string[] | undefined;

  private readyListeners = new Set<(ready: boolean) => void>();
  private approvalCallback: ApprovalCallback | null = null;
  private approvalDismisser: (() => void) | null = null;
  private askUserQuestionCallback: AskUserQuestionCallback | null = null;
  private exitPlanModeCallback: ExitPlanModeCallback | null = null;
  private permissionModeSyncCallback: ((sdkMode: string) => void) | null = null;
  private autoTurnCallback: AutoTurnCallback | null = null;

  private readonly onDisposed: ((self: RemoteChatRuntime) => void) | null;

  constructor(options: {
    app?: App;
    mobileVault?: RemoteChatRuntime['mobileVault'];
    client: RemoteClient;
    providerId: ProviderId;
    capabilities: ProviderCapabilities;
    onDisposed?: (self: RemoteChatRuntime) => void;
  }) {
    this.app = options.app;
    this.mobileVault = options.mobileVault;
    this.client = options.client;
    this.providerId = options.providerId;
    this.capabilities = options.capabilities;
    this.onDisposed = options.onDisposed ?? null;
    this.stopWatching = this.client.onConnectionChange?.(state => {
      if (state === 'disconnected' || state === 'offline') this.question?.controller.abort();
      if (state === 'offline') {
        this.activeQueue?.push({k:'err',error:'Mac connection unavailable. The turn may still be running. Check history and reviews before sending again.'});
        this.activeQueue?.close();
      }
      if ((state === 'disconnected' || state === 'offline') && !this.isBackgroundTurn() && (this.grant || this.authorizing)) {
        this.canceledGeneration++;
        this.activeQueue?.close();
        this.releaseRuntime(false);
        this.setReady(false);
      }
    });
  }

  getCapabilities(): Readonly<ProviderCapabilities> {
    return this.capabilities;
  }

  prepareTurn(request: ChatTurnRequest): PreparedChatTurn {
    // Optimistic client-side prepare; the daemon re-prepares authoritatively
    // and streams back a 'prepared' event that patches this object in place.
    return {
      request,
      persistedContent: request.text,
      prompt: request.text,
      isCompact: COMPACT_COMMAND_PATTERN.test(request.text),
      mcpMentions: new Set<string>(),
    };
  }

  onReadyStateChange(listener: (ready: boolean) => void): () => void {
    this.readyListeners.add(listener);
    try {
      listener(this.ready);
    } catch {
      // listener errors are not ours to surface
    }
    return () => this.readyListeners.delete(listener);
  }

  setResumeCheckpoint(checkpointId: string | undefined): void {
    void this.call('setResumeCheckpoint', [checkpointId]).catch(() => undefined);
  }

  syncConversationState(
    conversation: ChatRuntimeConversationState | null,
    externalContextPaths?: string[],
  ): void {
    if (this.grant && (conversation?.sessionId ?? null) !== (this.conversationState?.sessionId ?? null)) this.lockAccess();
    this.conversationState = conversation
      ? { sessionId: conversation.sessionId, providerState: conversation.providerState }
      : null;
    this.externalContextPaths = externalContextPaths;
    this.sessionId = conversation?.sessionId ?? null;
    void this.call('syncConversationState', [this.conversationState, externalContextPaths])
      .catch(() => undefined);
  }

  async reloadMcpServers(): Promise<void> {
    await this.call('reloadMcpServers', []);
  }

  async ensureReady(options?: ChatRuntimeEnsureReadyOptions): Promise<boolean> {
    const result = await this.call<boolean>('ensureReady', [options]);
    return result === true;
  }

  async *query(
    turn: PreparedChatTurn,
    conversationHistory?: ChatMessage[],
    queryOptions?: ChatRuntimeQueryOptions,
  ): AsyncGenerator<StreamChunk> {
    let runtimeId: string;
    try {
      runtimeId = await this.ensureRuntime();
    } catch (e) {
      yield { type: 'error', content: e instanceof Error ? e.message : String(e) };
      return;
    }

    const queue = new AsyncEventQueue();
    // The daemon restarts its event sequence for each runtime.query. Reset
    // before sending since events can arrive before the RPC acknowledgement.
    this.lastEventSeq = 0;
    this.turnId = this.turnIds ? generateId('turn') : undefined;
    this.activeQueue = queue;
    this.queryActive = true;

    const params: RuntimeQueryParams = {
      ...(this.turnId ? {turnId:this.turnId} : {}),
      ...(turn.request.revisesReviewId ? {revisesReviewId:turn.request.revisesReviewId} : {}),
      ...(askBeforeAdding(this) ? {askBeforeAdding:true} : {}),
      ...(vaultGrant(this) ? {vaultGrant:vaultGrant(this)} : {}),
      ...(vaultMode(this) === 'read' ? {vaultReadOnly:true} : {}),
      ...(vaultMode(this) === 'write' && this.app?.loadLocalStorage?.(deferReviewKey) === true ? {deferReviews: true} : {}),
      runtimeId,
      request: turnRequestToWire(turn.request),
      // Codex resumes a saved thread on the Mac. Only an unbound or forked session needs local history.
      history: this.mobileVault && this.providerId==='codex' && this.conversationState?.sessionId &&
        !this.conversationState.providerState?.forkSource ? undefined : conversationHistory,
      options: queryOptionsToWire(queryOptions),
      conversation: this.conversationState,
      externalContextPaths: this.externalContextPaths,
    };

    const generation = this.canceledGeneration;
    try {
      if (this.mobileVault && !this.grant && fullAccessPrompt(turn.request.text)) {
        await this.unlockAccess();
        if (generation !== this.canceledGeneration || this.disposed || this.runtimeId !== runtimeId ||
            params.conversation !== this.conversationState) throw new Error('Authorization canceled.');
      }
      if (this.grant) {
        if (Date.now() >= this.grant.expires) throw new Error('Full access expired. Send again in workspace mode.');
        params.sessionGrant = this.grant.id;
      }
      try {
        await this.client.rpc('runtime.query', params);
      } catch (error) {
        // A lost acknowledgement does not mean the Mac rejected the turn.
        // Never resubmit. The reconnect hook will attach to the original runtime.
        const state = this.client.getState?.();
        if (this.runtimeId !== runtimeId || (state !== 'disconnected' && state !== 'connecting')) throw error;
      }

      for (;;) {
        const item = await queue.next();
        if (!item) {
          // Queue closed without an end event: connection died and reattach failed.
          yield { type: 'error', content: "Lost connection to the Glovebox daemon and could not resume the stream." };
          return;
        }

        const ev = item.ev;
        switch (ev.k) {
          case 'prepared': {
            // Patch the shared turn object so post-stream consumers persist
            // the authoritative provider encoding.
            turn.persistedContent = ev.prepared.persistedContent;
            turn.prompt = ev.prepared.prompt;
            turn.isCompact = ev.prepared.isCompact;
            turn.mcpMentions = new Set(ev.prepared.mcpMentions);
            break;
          }
          case 'chunk':
            if (this.app && typeof window !== 'undefined' && ev.chunk.type === 'text' &&
                ev.chunk.content.startsWith('\n\n_Pending device review · ')) {
              window.dispatchEvent(new Event('glovebox-reviews'));
            }
            yield ev.chunk;
            break;
          case 'state':
            this.applyState(ev.state);
            break;
          case 'end':
            return;
          case 'err':
            yield { type: 'error', content: ev.error };
            return;
          case 'accepted':
            break;
        }
      }
    } catch (e) {
      yield { type: 'error', content: e instanceof Error ? e.message : String(e) };
    } finally {
      this.question?.controller.abort();
      this.mobileVault?.cancel();
      if (this.app && typeof window !== 'undefined') window.dispatchEvent(new Event('glovebox-reviews'));
      if (this.isBackgroundTurn() && this.runtimeId === runtimeId) {
        this.releaseRuntime();
        this.setReady(false);
      }
      this.queryActive = false;
      if (this.activeQueue === queue) {
        this.activeQueue = null;
      }
      queue.close();
    }
  }

  async steer(turn: PreparedChatTurn): Promise<boolean> {
    const result = await this.call<boolean>('steer', [
      { ...turn, request: turnRequestToWire(turn.request), mcpMentions: [...turn.mcpMentions] },
    ]);
    return result === true;
  }

  cancel(): void {
    this.question?.controller.abort();
    this.canceledGeneration++;
    this.mobileVault?.cancel();
    if (this.runtimeId) {
      if (this.isBackgroundTurn()) this.stopPending = true;
      this.client.notify({ t: 'q.cancel', runtimeId: this.runtimeId });
    }
  }

  resetSession(): void {
    this.lockAccess();
    this.conversationState = null;
    this.sessionId = null;
    this.sessionUpdates = null;
    void this.call('resetSession', []).catch(() => undefined);
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  consumeSessionInvalidation(): boolean {
    const value = this.sessionInvalidated;
    this.sessionInvalidated = false;
    return value;
  }

  isReady(): boolean {
    return this.ready;
  }

  async getSupportedCommands(): Promise<SlashCommand[]> {
    const result = await this.call<SlashCommand[]>('getSupportedCommands', []);
    return Array.isArray(result) ? result : [];
  }

  getAuxiliaryModel(): string | null {
    return null;
  }

  cleanup(): void {
    this.mobileVault?.cancel();
    this.disposed = true;
    this.stopWatching?.();
    this.releaseRuntime();
    this.accessListeners.clear();
    this.onDisposed?.(this);
    this.activeQueue?.close();
    this.activeQueue = null;
    this.readyListeners.clear();
  }

  private releaseRuntime(notify = true) {
    this.question?.controller.abort();
    const background = (this.grant?.background || this.grant?.turnMinutes) ? this.grant : undefined;
    if (this.grant) this.updateGrant();
    const runtimeId = this.runtimeId;
    this.runtimeId = null;
    this.stopPending = false;
    this.lastEventSeq = 0;
    if (runtimeId) {
      this.client.setQueryEventHandler(runtimeId, null);
      this.client.setRuntimeEventHandler(runtimeId, null);
      this.client.setCallbackHandler(runtimeId, null);
      if (notify && background && this.client.disposeBackground) {
        this.client.disposeBackground(runtimeId, background.id, background.expires);
      } else if (notify) void this.client.rpc('runtime.dispose', { runtimeId }).catch(() => undefined);
    }
  }

  async rewind(
    userMessageId: string,
    assistantMessageId: string,
    mode?: ChatRewindMode,
  ): Promise<ChatRewindResult> {
    try {
      const result = await this.call<ChatRewindResult>('rewind', [userMessageId, assistantMessageId, mode]);
      return result ?? { canRewind: false, error: 'Remote rewind returned no result' };
    } catch (err) {
      return { canRewind: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  setApprovalCallback(callback: ApprovalCallback | null): void {
    this.approvalCallback = callback;
  }

  setApprovalDismisser(dismisser: (() => void) | null): void {
    this.approvalDismisser = dismisser;
  }

  setAskUserQuestionCallback(callback: AskUserQuestionCallback | null): void {
    this.askUserQuestionCallback = callback;
  }

  setExitPlanModeCallback(callback: ExitPlanModeCallback | null): void {
    this.exitPlanModeCallback = callback;
  }

  setPermissionModeSyncCallback(callback: ((sdkMode: string) => void) | null): void {
    this.permissionModeSyncCallback = callback;
  }

  setAutoTurnCallback(callback: AutoTurnCallback | null): void {
    this.autoTurnCallback = callback;
  }

  consumeTurnMetadata(): ChatTurnMetadata {
    const metadata = this.turnMetadata;
    this.turnMetadata = {};
    return metadata;
  }

  buildSessionUpdates(params: {
    conversation: Conversation | null;
    sessionInvalidated: boolean;
  }): SessionUpdateResult {
    if (this.sessionUpdates) {
      const updates = this.sessionUpdates;
      this.sessionUpdates = null;
      return { updates };
    }
    if (params.sessionInvalidated) {
      return { updates: { sessionId: null } };
    }
    return { updates: this.sessionId ? { sessionId: this.sessionId } : {} };
  }

  resolveSessionIdForFork(conversation: Conversation | null): string | null {
    return conversation?.sessionId ?? this.sessionId;
  }

  async loadSubagentToolCalls(agentId: string): Promise<ToolCallInfo[]> {
    const result = await this.call<ToolCallInfo[]>('loadSubagentToolCalls', [agentId]);
    return Array.isArray(result) ? result : [];
  }

  async loadSubagentFinalResult(agentId: string): Promise<string | null> {
    const result = await this.call<string | null>('loadSubagentFinalResult', [agentId]);
    return typeof result === 'string' ? result : null;
  }

  // -------------------------------------------------------------------------

  private reconnecting?: Promise<void>;

  private async ensureRuntime(): Promise<string> {
    if (this.runtimeId && !this.disposed) {
      await this.client.ensureConnected?.();
      await this.reconnecting;
    }
    if (this.disposed) {
      throw new Error('Runtime has been disposed');
    }
    const selected = this.mobileVault && this.workspaceSource?.();
    const key = JSON.stringify(selected ?? null);
    if (this.creating) {
      await this.creating;
      return this.ensureRuntime();
    }
    if (this.runtimeId && this.workspaceKey !== key) {
      if (this.queryActive) throw new Error('Wait for this turn before changing workspace.');
      this.releaseRuntime();
      this.setReady(false);
    }
    if (this.runtimeId) return this.runtimeId;
    this.workspaceKey = key;

    this.creating = (async () => {
      const params: RuntimeCreateParams = {
        ...(this.mobileVault ? { fileManagement: true, folderCreation: true, pendingReviews: true } : {}),
        ...(selected?.workspacePath ? { workspacePath: selected.workspacePath } : {}),
        ...(selected?.contextPaths.length ? { contextPaths: selected.contextPaths } : {}),
        providerId: this.providerId, mobileVault: !!this.mobileVault, vaultName: this.mobileVault?.vaultName,
      };
      const result = await this.client.rpc<RuntimeCreateResult>('runtime.create', params);
      if (this.mobileVault && !result.mobileVault) {
        void this.client.rpc('runtime.dispose', { runtimeId: result.runtimeId }).catch(() => undefined);
        throw new Error('This Mac daemon does not support device editing. No request was sent.');
      }
      if (this.disposed || (selected?.workspacePath && selected.workspacePath !== result.workspacePath)
          || JSON.stringify(selected?.contextPaths ?? []) !== JSON.stringify(result.contextPaths ?? [])
          || key !== JSON.stringify((this.mobileVault && this.workspaceSource?.()) ?? null)) {
        void this.client.rpc('runtime.dispose', { runtimeId: result.runtimeId }).catch(() => undefined);
        throw new Error('Mac workspace could not be verified. Check your selection and host version.');
      }
      this.turnIds = result.turnIds===true;
      this.runtimeId = result.runtimeId;
      this.applyState(result.state);
      this.client.setQueryEventHandler(result.runtimeId, (seq, ev, id) => {
        if (this.runtimeId!==result.runtimeId || (this.turnIds && (!this.activeQueue || !id || this.turnId!==id))) return;
        this.handleQueryEvent(seq,ev);
      });
      this.client.setRuntimeEventHandler(result.runtimeId, (kind, payload) => this.handleRuntimeEvent(kind, payload));
      this.client.setCallbackHandler(result.runtimeId, (kind, payload) => this.handleCallback(kind, payload));
      // Push current conversation state so resumes work after reconnects.
      if (this.conversationState) {
        await this.client.rpc('runtime.call', {
          runtimeId: result.runtimeId,
          method: 'syncConversationState',
          args: [this.conversationState, this.externalContextPaths],
        } satisfies RuntimeCallParams).catch(() => undefined);
      }
      return result.runtimeId;
    })();

    try {
      return await this.creating;
    } finally {
      this.creating = null;
    }
  }

  /** Re-attach to the server-side runtime after a reconnect. */
  reattach(): Promise<void> {
    const current = this.attachRuntime();
    this.reconnecting = current;
    return current;
  }

  private attachGeneration = 0;

  private async attachRuntime(): Promise<void> {
    const attempt = ++this.attachGeneration;
    const runtimeId = this.runtimeId;
    if (!runtimeId || this.disposed) return;
    try {
      const waiting=this.activeQueue;
      const result = await this.client.rpc<RuntimeAttachResult>('runtime.attach', {
        runtimeId,
        fromSeq: this.lastEventSeq,
        ...(waiting && this.turnId ? {turnId:this.turnId} : {}),
        ...(this.grant && (this.grant.background || this.grant.turnMinutes) ? { sessionGrant: this.grant.id } : {}),
      } satisfies RuntimeAttachParams);

      if (attempt !== this.attachGeneration || this.runtimeId !== runtimeId) return;
      if (!result.found) {
        // Daemon restarted: server runtime is gone. Surface as a closed stream.
        this.releaseRuntime();
        this.setReady(false);
        this.activeQueue?.close();
        this.activeQueue = null;
        return;
      }
      if (result.turnMissing) {
        if (waiting && this.activeQueue===waiting) waiting.push({k:'err',
          error:'The Mac could not match this message to a turn. Check history before retrying. No message was resent.'});
        return;
      }
      // Replay arrives before the attach response. A replayed end wins over this fallback.
      if (result.queryActive===false && waiting && this.activeQueue===waiting) {
        waiting.push({k:'err',error:'The Mac is idle. Check chat history and Vault reviews before retrying. Your next message can be sent now.'});
      }
      if (this.stopPending && result.queryActive) this.client.notify({t: 'q.cancel', runtimeId});
      if (result.state) this.applyState(result.state);
    } catch {
      if (attempt !== this.attachGeneration || this.runtimeId !== runtimeId) return;
      if (this.client.getState && this.client.getState() !== 'connected') return;
      this.activeQueue?.close();
      this.activeQueue = null;
    }
  }

  private handleQueryEvent(seq: number, ev: QueryEvent): void {
    if (seq <= this.lastEventSeq) return; // duplicate from replay
    if (seq > this.lastEventSeq + 1) {
      this.activeQueue?.push({k: 'chunk', chunk: {type: 'notice', level: 'info',
        content: 'Reconnected. Some earlier output from this turn is missing here. Check chat history for the full reply.'}});
    }
    this.lastEventSeq = seq;
    if (ev.k === 'state') this.applyState(ev.state);
    this.activeQueue?.push(ev);
  }

  private handleRuntimeEvent(kind: string, payload: unknown): void {
    switch (kind) {
      case 'questionClosed':
        if (this.question && this.question.id === payload) this.question.controller.abort();
        break;
      case 'reviewsChanged':
        if (this.app && typeof window!=='undefined') window.dispatchEvent(new Event('glovebox-reviews'));
        break;
      case 'ready':
        this.setReady(payload === true);
        break;
      case 'permissionModeSync':
        if (typeof payload === 'string') this.permissionModeSyncCallback?.(payload);
        break;
      case 'autoTurn':
        if (payload && typeof payload === 'object') {
          void this.autoTurnCallback?.(payload as AutoTurnResult);
        }
        break;
      case 'disposed':
        this.releaseRuntime(false);
        this.setReady(false);
        this.activeQueue?.close();
        break;
    }
  }

  private async handleCallback(kind: CallbackKind, payload: unknown): Promise<unknown> {
    switch (kind) {
      case 'mobileVault': {
        if (!this.queryActive || this.disposed) return null;
        const expected=(payload as {vaultGrant?:string} | null)?.vaultGrant;
        return this.mobileVault?.call(payload,()=>expected && expected!==vaultGrant(this) ? 'read' : vaultMode(this)) ?? null;
      }
      case 'approval': {
        const p = payload as ApprovalCallbackPayload;
        if (!this.approvalCallback) return 'deny';
        return this.approvalCallback(
          p.toolName,
          p.input ?? {},
          p.description ?? '',
          p.options as ApprovalCallbackOptions | undefined,
        );
      }
      case 'askUser': {
        const p = payload as { input: Record<string, unknown>; questionId?: number };
        if (this.disposed || !this.askUserQuestionCallback) return null;
        this.question?.controller.abort();
        const question = { id: p.questionId, controller: new AbortController() };
        this.question = question;
        try {
          return await this.askUserQuestionCallback(p.input ?? {}, question.controller.signal);
        } finally {
          if (this.question === question) this.question = undefined;
        }
      }
      case 'exitPlanMode': {
        const p = payload as { args: unknown[] };
        const callback = this.exitPlanModeCallback as ((...args: unknown[]) => unknown) | null;
        if (!callback) return null;
        return callback(...(Array.isArray(p.args) ? p.args : []));
      }
    }
  }

  private applyState(state: RuntimeStateSnapshot): void {
    this.sessionId = state.sessionId;
    if (state.sessionInvalidated) this.sessionInvalidated = true;
    if (state.turnMetadata) this.turnMetadata = state.turnMetadata;
    if (state.sessionUpdates) this.sessionUpdates = state.sessionUpdates;
    if (this.mobileVault && state.sessionInvalidated) this.conversationState = null;
    else if (this.mobileVault && state.sessionUpdates && state.sessionId) {
      this.conversationState = { sessionId: state.sessionId, providerState: state.sessionUpdates.providerState };
    }
    this.setReady(state.isReady);
  }

  private setReady(ready: boolean): void {
    if (this.ready === ready) return;
    this.ready = ready;
    if (!ready) this.approvalDismisser?.();
    for (const listener of this.readyListeners) {
      try {
        listener(ready);
      } catch {
        // listener errors must not break the runtime
      }
    }
  }

  /** Identifier used by the manager to route reconnect hooks. */
  readonly instanceId = generateId('rrt');

  private async call<T>(method: string, args: unknown[]): Promise<T> {
    const runtimeId = await this.ensureRuntime();
    const params: RuntimeCallParams = { runtimeId, method, args };
    return this.client.rpc<T>('runtime.call', params);
  }
}
