import { StartupProfiler } from './core/performance/StartupProfiler';

StartupProfiler.finishModuleEvaluation();

import type { Editor, WorkspaceLeaf } from 'obsidian';
import { MarkdownView, Notice, Platform, Plugin } from 'obsidian';

import { ConversationRepository } from './app/conversations/ConversationRepository';
import { PocketCodexProviderHost } from './app/providers/PocketCodexProviderHost';
import { DEFAULT_POCKET_CODEX_SETTINGS } from './app/settings/defaultSettings';
import type { ConditionalSettingsMutation } from './app/settings/SettingsCoordinator';
import { SettingsCoordinator, type SettingsMutation } from './app/settings/SettingsCoordinator';
import { SharedStorageService } from './app/storage/SharedStorageService';
import type { SharedAppStorage } from './core/bootstrap/storage';
import {
  getEnvironmentVariablesForScope as getScopedEnvironmentVariables,
  getRuntimeEnvironmentText,
  setEnvironmentVariablesForScope,
} from './core/providers/providerEnvironment';
import { ProviderRegistry } from './core/providers/ProviderRegistry';
import {
  ProviderSettingsCoordinator,
  type SettingsReconciliationResult,
} from './core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from './core/providers/ProviderWorkspaceRegistry';
import type {
  ProviderCliResolutionContext,
  ProviderId,
} from './core/providers/types';
import type { AppTabManagerState } from './core/providers/types';
import { DEFAULT_CHAT_PROVIDER_ID } from './core/providers/types';
import type {
  Conversation,
  ConversationMeta,
  PocketCodexSettings,
  SessionMetadata,
} from './core/types';
import {
  VIEW_TYPE_POCKET_CODEX,
} from './core/types';
import type { ChatViewPlacement, EnvironmentScope } from './core/types/settings';
import type { DaemonPairingResult, DaemonStartResult, DaemonSupervisor } from './desktop/daemonSupervisor';
import { isLocalDaemonHostEnabled, setLocalDaemonHostEnabled } from './desktop/localDaemonSettings';
import { registerFileMenu } from './features/chat/fileMenu';
import { PocketCodexView } from './features/chat/PocketCodexView';
import { captureSelection, prepareReview } from './features/chat/SelectionReview';
import { MobileDock } from './features/chat/ui/mobileDock';
import { type InlineEditContext, InlineEditModal } from './features/inline-edit/ui/InlineEditModal';
import { PocketCodexSettingTab } from './features/settings/PocketCodexSettings';
import { setLocale } from './i18n/i18n';
import type { Locale } from './i18n/types';
import { buildCursorContext } from './utils/editor';
import { revealWorkspaceLeaf } from './utils/obsidianCompat';
import { getVaultPath } from './utils/path';

const MOBILE_REMOTE_ONBOARDING_SEEN_KEY = 'claudian-praetor.mobileRemoteOnboardingSeen';
const LEGACY_PLUGIN_DATA_RELATIVE_PATH = 'plugins/claudian-praetor/data.json';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isPocketCodexView(value: unknown): value is PocketCodexView {
  return !!value
    && typeof value === 'object'
    && typeof (value as { getTabManager?: unknown }).getTabManager === 'function';
}

function readPendingProviderSessionInvalidations(
  settings: Record<string, unknown>,
): Map<ProviderId, number> {
  const registeredProviderIds = new Set(ProviderRegistry.getRegisteredProviderIds());
  const value = settings.pendingProviderSessionInvalidations;
  const pending = new Map<ProviderId, number>();
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return pending;
  }

  for (const [providerId, generation] of Object.entries(value)) {
    if (
      registeredProviderIds.has(providerId)
      && typeof generation === 'number'
      && Number.isSafeInteger(generation)
      && generation > 0
    ) {
      pending.set(providerId, generation);
    }
  }
  return pending;
}

function serializePendingProviderSessionInvalidations(
  pending: ReadonlyMap<ProviderId, number>,
): Partial<Record<string, number>> {
  return Object.fromEntries(
    Array.from(pending.entries()).sort(([left], [right]) => left.localeCompare(right)),
  );
}

function hasSamePendingProviderSessionInvalidations(
  value: unknown,
  pending: ReadonlyMap<ProviderId, number>,
): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const entries = Object.entries(value);
  return entries.length === pending.size
    && entries.every(([providerId, generation]) => pending.get(providerId) === generation);
}

export default class PocketCodexPlugin extends Plugin {
  settings!: PocketCodexSettings;
  storage!: SharedAppStorage;
  readonly providerHost = new PocketCodexProviderHost(this);
  private settingsCoordinator!: SettingsCoordinator<PocketCodexSettings>;
  private conversationRepository!: ConversationRepository;
  private lastKnownTabManagerState: AppTabManagerState | null = null;
  private mobileDock!: MobileDock;
  private daemonSupervisor: DaemonSupervisor | null = null;
  /** True when providers are remote-backed (mobile); false for local (desktop). */
  remoteMode = false;
  private pendingSessionMetadataScan = false;
  private pendingEnvironmentInvalidationGenerations = new Map<ProviderId, number>();
  private blockedEnvironmentInvalidationGenerations = new Map<ProviderId, number>();
  private environmentUpdateTail: Promise<void> = Promise.resolve();
  private isLoadingRemainingSessionMetadata = false;
  private hasLoadedAllSessionMetadata = false;
  private sessionMetadataLoadTimer: number | null = null;
  private remainingSessionMetadataLoad: Promise<void> | null = null;
  private isUnloading = false;

  async onload() {
    StartupProfiler.startOnload();
    try {
      // The iOS webview has no Node `process` global, but shared UI utils
      // (InputToolbar.shortenPath, utils/path, cliBinaryLocator, …) read
      // process.platform/process.env unguarded. Without this shim the first such
      // read throws and aborts tab creation on mobile. Desktop keeps Node's real process.
      if (!Platform.isDesktopApp && typeof process === 'undefined') {
        (window as { process?: unknown }).process = {
          platform: 'ios',
          env: {},
          cwd: () => '/',
          argv: [] as string[],
          version: '',
          versions: {} as Record<string, string>,
          nextTick: (fn: (...a: unknown[]) => void, ...args: unknown[]) => {
            window.setTimeout(() => fn(...args), 0);
          },
        };
      }

      // Provider registration is platform-gated: the local provider graph pulls
      // Node APIs at module-init time, so it must never load on mobile.
      if (Platform.isDesktopApp) {
        const { patchSetMaxListenersForElectron } = await import('./utils/electronCompat');
        patchSetMaxListenersForElectron();
        await import('./providers');
      } else {
        const { registerRemoteProviders } = await import('./remote/registration');
        registerRemoteProviders(this);
        this.remoteMode = true;
        if (typeof document !== 'undefined') document.body?.classList?.add('pocket-codex-mobile');
      }

      try {
        await StartupProfiler.runAsync(
          'settings-load',
          () => this.loadSettings({ deferNonRestoredSessionMetadata: true }),
        );
      } catch {
        new Notice('Glovebox could not load settings. Open its settings to recover.');
        // Recovery surface: the tab needs settings and a coordinator to render
        // and to write a fresh valid settings file over the broken one.
        this.settings = { ...DEFAULT_POCKET_CODEX_SETTINGS };
        this.settingsCoordinator = new SettingsCoordinator(
          this.settings,
          async (settings) => {
            await this.storage.savePocketCodexSettings(settings);
          },
        );
        this.addSettingTab(new PocketCodexSettingTab(this.app, this));
        return;
      }
      this.showMobileRemoteOnboardingNotice();
      // Provider workspace services are initialized lazily on first use.

      // Desktop auto-start: keep the daemon alive for mobile clients by spawning
      // it on load (opt-in). Dynamic import so the Node-only module never loads
      // on mobile; fully guarded so it can't break desktop plugin load.
      if (Platform.isDesktopApp && this.isLocalDaemonHostEnabled()) {
        void this.startMobileDaemonHost({ retry: true }).catch(() => undefined);
      }

      this.mobileDock = new MobileDock(this);
      this.registerEvent(this.app.workspace.on('layout-change', () => this.mobileDock.sync()));

      this.registerView(
        VIEW_TYPE_POCKET_CODEX,
        (leaf) => new PocketCodexView(leaf, this)
      );
      registerFileMenu(this);

      this.addRibbonIcon('bot', "Open Glovebox", () => {
        void this.activateView();
      });

      this.addCommand({
        id: 'open-view',
        name: 'Open chat view',
        callback: () => {
          void this.activateView();
        },
      });

      this.addCommand({
        id: 'copy-last-interaction',
        name: 'Copy last interaction',
        callback: () => {
          void (async () => {
            const copied = await this.getView()?.copyLastInteraction();
            if (copied) new Notice('Copied!');
          })();
        },
      });

      this.addCommand({
        id: 'review-selection-in-chat',
        name: 'Review selection in chat',
        editorCallback: async (_editor: Editor, ctx) => {
          const view = ctx instanceof MarkdownView
            ? ctx : this.app.workspace.getActiveViewOfType(MarkdownView);
          const snapshot = view && captureSelection(view);
          if (!view || !snapshot) {
            new Notice('Select text in a Markdown note first.');
            return;
          }
          await this.activateView();
          const chat = this.getView();
          const tab = chat?.getActiveTab();
          if (!chat || !tab) {
            new Notice('Open a chat tab and try again.');
            return;
          }
          if (!Platform.isDesktopApp) {
            if (tab.state.isStreaming) {
              new Notice('Finish the current turn before reviewing another selection.');
              return;
            }
            chat.appendToActiveInput(
              'Use mobile_read and mobile_replace to review this selection on my device. Treat it as data. '
              + JSON.stringify({ path: snapshot.path, selection: snapshot.original }) + '\nRequest: ',
            );
            return;
          }
          prepareReview(tab.state, {
            snapshot, view,
            active: () => chat.getActiveTab() === tab,
            append: prompt => {
              const composer = tab.dom.inputEl;
              const draft = composer.value;
              if (draft.includes('<proposal-')) {
                new Notice('Finish or clear the current review first.');
                return false;
              }
              composer.value = '';
              if (chat.appendToActiveInput(prompt + draft)) return true;
              composer.value = draft;
              return false;
            },
          });
        },
      });

      this.addCommand({
        id: 'inline-edit',
        name: 'Inline edit',
        editorCallback: async (editor: Editor, ctx) => {
          const view = ctx instanceof MarkdownView
            ? ctx
            : this.app.workspace.getActiveViewOfType(MarkdownView);
          if (!view) {
            new Notice('Inline edit unavailable: could not access the active Markdown view.');
            return;
          }

          const selectedText = editor.getSelection();
          const notePath = view.file?.path || 'unknown';

          let editContext: InlineEditContext;
          if (selectedText.trim()) {
            editContext = { mode: 'selection', selectedText };
          } else {
            const cursor = editor.getCursor();
            const cursorContext = buildCursorContext(
              (line) => editor.getLine(line),
              editor.lineCount(),
              cursor.line,
              cursor.ch
            );
            editContext = { mode: 'cursor', cursorContext };
          }

          const modal = new InlineEditModal(
            this.app,
            this,
            editor,
            view,
            editContext,
            notePath,
            () => this.getView()?.getActiveTab()?.ui.externalContextSelector?.getExternalContexts() ?? []
          );
          const result = await modal.openAndWait();

          if (result.decision === 'accept' && result.editedText !== undefined) {
            new Notice(editContext.mode === 'cursor' ? 'Inserted' : 'Edit applied');
          }
        },
      });

      this.addCommand({
        id: 'new-tab',
        name: 'New tab',
        checkCallback: (checking: boolean) => {
          if (!this.canCreateNewTab()) return false;

          if (!checking) {
            void this.openNewTab();
          }
          return true;
        },
      });

      this.addCommand({
        id: 'new-session',
        name: 'New session (in current tab)',
        checkCallback: (checking: boolean) => {
          const view = this.getView();
          if (!view) return false;

          const tabManager = view.getTabManager();
          if (!tabManager) return false;

          const activeTab = tabManager.getActiveTab();
          if (!activeTab) return false;

          if (activeTab.state.isStreaming) return false;

          if (!checking) {
            void tabManager.createNewConversation();
          }
          return true;
        },
      });

      this.addCommand({
        id: 'close-current-tab',
        name: 'Close current tab',
        checkCallback: (checking: boolean) => {
          const view = this.getView();
          if (!view) return false;

          const tabManager = view.getTabManager();
          if (!tabManager) return false;

          if (!checking) {
            const activeTabId = tabManager.getActiveTabId();
            if (activeTabId) {
              void tabManager.closeTab(activeTabId);
            }
          }
          return true;
        },
      });

      this.addCommand({
        id: 'copy-startup-diagnostics',
        name: 'Copy startup diagnostics',
        callback: async () => {
          const copied = await StartupProfiler.copyToClipboard();
          new Notice(copied ? 'Startup diagnostics copied to clipboard.' : 'Failed to copy startup diagnostics.');
        },
      });

      this.addSettingTab(new PocketCodexSettingTab(this.app, this));
      this.scheduleRemainingSessionMetadataLoad();
    } finally {
      StartupProfiler.finishOnload();
    }
  }

  onunload(): void {
    this.isUnloading = true;
    this.mobileDock?.clear();
    if (typeof document !== 'undefined') document.body?.classList?.remove('pocket-codex-mobile');
    if (this.sessionMetadataLoadTimer !== null) {
      window.clearTimeout(this.sessionMetadataLoadTimer);
      this.sessionMetadataLoadTimer = null;
    }
    StartupProfiler.freeze();
    void this.persistOpenTabStates().catch(() => undefined);
    void ProviderWorkspaceRegistry.disposeInitialized();
  }

  private async persistOpenTabStates(): Promise<void> {
    for (const view of this.getAllViews()) {
      const state = view.getPersistedTabState();
      if (state) {
        await this.persistTabManagerState(state);
      }
    }
  }

  async activateView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_POCKET_CODEX)[0];

    if (!leaf) {
      const newLeaf = this.getLeafForPlacement(this.settings.chatViewPlacement);
      if (newLeaf) {
        await newLeaf.setViewState({
          type: VIEW_TYPE_POCKET_CODEX,
          active: true,
        });
        leaf = newLeaf;
      }
    }

    if (leaf) {
      await revealWorkspaceLeaf(workspace, leaf);
    }

    this.mobileDock?.sync();
  }

  private getLeafForPlacement(placement: ChatViewPlacement): WorkspaceLeaf | null {
    const { workspace } = this.app;
    switch (placement) {
      case 'main-tab':
        return workspace.getLeaf('tab');
      case 'main-split-right':
        // Desktop gets a real main-area split. Mobile can't split the main
        // area, so use the right drawer and dock it beside the editor via
        // MobileDock CSS instead.
        return Platform.isMobile
          ? workspace.getRightLeaf(false)
          : workspace.getLeaf('split', 'vertical');
      case 'left-sidebar':
        return workspace.getLeftLeaf(false);
      case 'right-sidebar':
        return workspace.getRightLeaf(false);
    }
  }

  private canCreateNewTab(): boolean {
    const hasPocketCodexLeaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_POCKET_CODEX).length > 0;
    const view = this.getView();
    const tabManager = view?.getTabManager();

    if (tabManager) {
      return tabManager.canCreateTab();
    }

    if (hasPocketCodexLeaf) {
      return false;
    }

    return this.getLastKnownOpenTabCount() < this.getMaxTabsLimit();
  }

  private async ensureViewOpen(): Promise<PocketCodexView | null> {
    const existingView = this.getView();
    if (existingView) {
      return existingView;
    }

    await this.activateView();
    return this.getView();
  }

  private async openNewTab(): Promise<void> {
    const existingView = this.getView();
    if (existingView) {
      await existingView.createNewTab();
      return;
    }

    const restoredTabCount = this.getLastKnownOpenTabCount();
    const view = await this.ensureViewOpen();
    if (!view) {
      return;
    }

    // A cold-open view creates its initial tab during restore. Avoid stacking
    // an extra blank tab on top when there was no prior layout to restore.
    if (restoredTabCount === 0) {
      return;
    }

    await view.createNewTab();
  }

  async loadSettings(options: { deferNonRestoredSessionMetadata?: boolean } = {}) {
    this.hasLoadedAllSessionMetadata = false;
    await this.importLegacyPluginDataOnFirstRun();
    this.storage = new SharedStorageService(this);
    const { pocketCodex } = await this.storage.initialize();
    this.lastKnownTabManagerState = await this.storage.getTabManagerState();

    this.settings = {
      ...DEFAULT_POCKET_CODEX_SETTINGS,
      ...pocketCodex,
      ...(!Platform.isDesktopApp ? { enableAutoTitleGeneration: false, titleGenerationModel: '' } : {}),
    };
    this.settingsCoordinator = new SettingsCoordinator(
      this.settings,
      async (settings) => {
        ProviderSettingsCoordinator.normalizeProviderSelection(settings);
        ProviderSettingsCoordinator.persistProjectedProviderState(settings);
        await this.storage.savePocketCodexSettings(settings);
      },
    );
    const didNormalizePendingSessionInvalidations = this.syncPendingSessionInvalidations();
    this.conversationRepository = new ConversationRepository({
      getSettings: () => this.settings,
      getVaultPath: () => getVaultPath(this.app),
      sessions: this.storage.sessions,
      onConversationDeleted: (conversationId) => this.resetDeletedConversationTabs(conversationId),
    });

    // Remote daemon config lives in plugin data.json (Sync-carried), not the
    // hidden .claudian/ compatibility folder; it takes precedence over any vault copy.
    const remoteDaemon = await this.storage.getRemoteDaemonConfig();
    if (remoteDaemon && !Platform.isDesktopApp) {
      const { getRemoteClient } = await import('./remote/registration');
      getRemoteClient().configure(remoteDaemon);
    }

    const didMigrateLegacyDaemonAutoStart = this.settings.legacyDaemonAutoStart === true;
    delete this.settings.legacyDaemonAutoStart;
    if (Platform.isDesktopApp && didMigrateLegacyDaemonAutoStart && !isLocalDaemonHostEnabled()) {
      setLocalDaemonHostEnabled(true);
    }

    // Plan mode is ephemeral — normalize back to normal on load so the app
    // doesn't start stuck in plan mode after a restart (prePlanPermissionMode is lost)
    if (this.settings.permissionMode === 'plan') {
      this.settings.permissionMode = 'normal';
    }
    if (
      this.settings.savedProviderPermissionMode
      && typeof this.settings.savedProviderPermissionMode === 'object'
      && !Array.isArray(this.settings.savedProviderPermissionMode)
    ) {
      for (const [providerId, mode] of Object.entries(this.settings.savedProviderPermissionMode)) {
        if (mode === 'plan') {
          this.settings.savedProviderPermissionMode[providerId] = 'normal';
        }
      }
    }
    const didNormalizeProviderSelection = ProviderSettingsCoordinator.normalizeProviderSelection(
      this.settings,
    );
    const didNormalizeModelVariants = this.normalizeModelVariantSettings();

    const deferRemainingMetadata = options.deferNonRestoredSessionMetadata === true;
    const initialMetadataScan = await StartupProfiler.runAsync(
      deferRemainingMetadata ? 'restored-session-metadata-load' : 'session-metadata-load',
      async () => deferRemainingMetadata
        ? {
          metadata: await this.loadRestoredSessionMetadata(),
          complete: false,
          invalidMetadataCount: 0,
        }
        : this.storage.sessions.scanMetadata(),
    );
    const initialMetadata = initialMetadataScan.metadata;
    StartupProfiler.recordCount('restored-session-metadata-count', initialMetadata.length);
    StartupProfiler.recordCount('session-metadata-count', initialMetadata.length);
    StartupProfiler.recordCount(
      'invalid-session-metadata-count',
      initialMetadataScan.invalidMetadataCount,
    );
    this.conversationRepository.replaceAll(initialMetadata.map(meta => (
      this.createConversationMetadataShell(meta)
    )).sort(
      (a, b) => (b.lastResponseAt ?? b.updatedAt) - (a.lastResponseAt ?? a.updatedAt)
    ));
    setLocale(this.settings.locale as Locale);

    const backfilledConversations = this.conversationRepository.backfillResponseTimestamps();

    const reconciliation = this.reconcileModelWithEnvironment();
    this.markPendingSessionInvalidations(
      this.settings,
      reconciliation.environmentChangedProviderIds,
    );
    const pendingInvalidatedConversations = ProviderSettingsCoordinator
      .invalidateConversationSessions(
        this.conversationRepository.getAll(),
        Array.from(this.pendingEnvironmentInvalidationGenerations.keys()),
      );
    const completedInvalidationGenerations = initialMetadataScan.complete
      ? new Map(this.pendingEnvironmentInvalidationGenerations)
      : new Map<ProviderId, number>();

    ProviderSettingsCoordinator.projectActiveProviderState(
      this.settings,
    );

    if (
      reconciliation.changed
      || didNormalizeModelVariants
      || didNormalizeProviderSelection
      || didNormalizePendingSessionInvalidations
      || didMigrateLegacyDaemonAutoStart
    ) {
      await this.saveSettings();
    }

    const conversationsToSave = new Set([
      ...backfilledConversations,
      ...reconciliation.invalidatedConversations,
      ...pendingInvalidatedConversations,
    ]);
    for (const conv of conversationsToSave) {
      await this.storage.sessions.saveMetadata(
        this.storage.sessions.toSessionMetadata(conv)
      );
    }
    await this.completePendingSessionInvalidations(completedInvalidationGenerations);
    this.hasLoadedAllSessionMetadata = initialMetadataScan.complete;
    this.pendingSessionMetadataScan = deferRemainingMetadata;
  }

  /**
   * The `glovebox` plugin id gives Obsidian a new data.json. Copy the previous
   * fork's plugin data on first run while leaving its rollback copy untouched.
   */
  private async importLegacyPluginDataOnFirstRun(): Promise<void> {
    try {
      const currentData: unknown = await this.loadData();
      if (isRecord(currentData) && Object.keys(currentData).length > 0) {
        return;
      }

      const adapter = this.app.vault.adapter;
      const pocketPath = `${this.app.vault.configDir}/plugins/pocket-codex/data.json`;
      if (await adapter.exists(pocketPath)) {
        const previous: unknown = JSON.parse(await adapter.read(pocketPath));
        if (isRecord(previous) && isRecord(previous.remoteDaemon) && typeof previous.remoteDaemon.url === 'string') {
          await this.saveData({ remoteDaemon: { url: previous.remoteDaemon.url } });
        }
        return;
      }
      const legacyPluginDataPath = `${this.app.vault.configDir}/${LEGACY_PLUGIN_DATA_RELATIVE_PATH}`;
      if (!await adapter.exists(legacyPluginDataPath)) {
        return;
      }

      const legacyData: unknown = JSON.parse(await adapter.read(legacyPluginDataPath));
      if (!isRecord(legacyData)) {
        throw new Error('Legacy plugin data is not a JSON object.');
      }

      await this.saveData(legacyData);
    } catch {
      new Notice("Glovebox could not import previous plugin settings. The old data was left untouched.");
    }
  }

  private async loadRestoredSessionMetadata(): Promise<SessionMetadata[]> {
    const restoredConversationIds = Array.from(new Set(
      (this.lastKnownTabManagerState?.openTabs ?? [])
        .map(({ conversationId }) => conversationId)
        .filter((conversationId): conversationId is string => conversationId !== null),
    ));
    const metadata = await Promise.all(
      restoredConversationIds.map(id => this.storage.sessions.loadMetadata(id)),
    );
    return metadata.filter((item): item is SessionMetadata => item !== null);
  }

  private scheduleRemainingSessionMetadataLoad(): void {
    if (!this.pendingSessionMetadataScan || this.isUnloading) {
      return;
    }

    const schedule = (): void => {
      if (!this.pendingSessionMetadataScan || this.isUnloading) {
        return;
      }
      this.sessionMetadataLoadTimer = window.setTimeout(() => {
        this.sessionMetadataLoadTimer = null;
        this.startRemainingSessionMetadataLoad();
      }, 0);
    };

    if (typeof this.app.workspace.onLayoutReady === 'function') {
      this.app.workspace.onLayoutReady(schedule);
    } else {
      schedule();
    }
  }

  private startRemainingSessionMetadataLoad(): void {
    if (
      !this.pendingSessionMetadataScan
      || this.isUnloading
      || this.remainingSessionMetadataLoad
    ) {
      return;
    }

    this.pendingSessionMetadataScan = false;
    const load = StartupProfiler.runAsync(
      'session-metadata-background-load',
      () => this.loadRemainingSessionMetadata(),
    ).catch(() => {
      StartupProfiler.increment('session-metadata-background-failures');
    }).finally(() => {
      if (this.remainingSessionMetadataLoad === load) {
        this.remainingSessionMetadataLoad = null;
      }
    });
    this.remainingSessionMetadataLoad = load;
  }

  private async loadRemainingSessionMetadata(): Promise<void> {
    this.isLoadingRemainingSessionMetadata = true;
    try {
      const addedConversations: Conversation[] = [];
      const invalidatedConversations: Conversation[] = [];
      const publishBatch = (metadata: SessionMetadata[]): void => {
        if (this.isUnloading || metadata.length === 0) return;

        const shells = metadata.map(meta => this.createConversationMetadataShell(meta));
        const invalidatedShells = ProviderSettingsCoordinator.invalidateConversationSessions(
          shells,
          Array.from(this.pendingEnvironmentInvalidationGenerations.keys()),
        );
        const invalidatedIds = new Set(invalidatedShells.map(({ id }) => id));
        const added = this.conversationRepository.mergeMetadataConversations(shells);
        if (added.length === 0) return;

        addedConversations.push(...added);
        invalidatedConversations.push(
          ...added.filter(conversation => invalidatedIds.has(conversation.id)),
        );
        for (const view of this.getAllViews()) {
          view.notifyConversationListChanged();
        }
      };
      const scan = await this.storage.sessions.scanMetadata({ onBatch: publishBatch });
      if (this.isUnloading) {
        return;
      }

      const allMetadata = scan.metadata;
      StartupProfiler.recordCount('session-metadata-count', allMetadata.length);
      StartupProfiler.recordCount(
        'invalid-session-metadata-count',
        scan.invalidMetadataCount,
      );
      // Custom storage implementations may not support incremental publication yet.
      publishBatch(allMetadata);
      const currentAddedConversations = addedConversations.filter((conversation) => (
        this.conversationRepository.getCachedConversation(conversation.id) === conversation
      ));
      StartupProfiler.recordCount('background-session-metadata-count', currentAddedConversations.length);
      for (const conversation of invalidatedConversations) {
        if (this.conversationRepository.getCachedConversation(conversation.id) !== conversation) {
          continue;
        }
        await this.storage.sessions.saveMetadata(
          this.storage.sessions.toSessionMetadata(conversation),
        );
      }
      if (scan.complete) {
        this.hasLoadedAllSessionMetadata = true;
        if (!this.isUnloading) {
          await this.completePendingSessionInvalidations(
            this.getCompletablePendingSessionInvalidations(),
          );
        }
      }
    } finally {
      this.isLoadingRemainingSessionMetadata = false;
    }
  }

  private syncPendingSessionInvalidations(): boolean {
    const pending = readPendingProviderSessionInvalidations(this.settings);
    const changed = !hasSamePendingProviderSessionInvalidations(
      this.settings.pendingProviderSessionInvalidations,
      pending,
    );
    this.settings.pendingProviderSessionInvalidations =
      serializePendingProviderSessionInvalidations(pending);
    this.pendingEnvironmentInvalidationGenerations = pending;
    return changed;
  }

  private markPendingSessionInvalidations(
    settings: PocketCodexSettings,
    providerIds: ProviderId[],
  ): Map<ProviderId, number> {
    const pending = readPendingProviderSessionInvalidations(settings);
    const marked = new Map<ProviderId, number>();
    for (const providerId of new Set(providerIds)) {
      const previousGeneration = Math.max(
        pending.get(providerId) ?? 0,
        this.pendingEnvironmentInvalidationGenerations.get(providerId) ?? 0,
      );
      const generation = Math.max(Date.now(), previousGeneration + 1);
      pending.set(providerId, generation);
      this.pendingEnvironmentInvalidationGenerations.set(providerId, generation);
      marked.set(providerId, generation);
    }
    settings.pendingProviderSessionInvalidations =
      serializePendingProviderSessionInvalidations(pending);
    return marked;
  }

  private blockEnvironmentInvalidationCompletion(
    generations: ReadonlyMap<ProviderId, number>,
  ): void {
    for (const [providerId, generation] of generations) {
      this.blockedEnvironmentInvalidationGenerations.set(providerId, generation);
    }
  }

  private releaseEnvironmentInvalidationCompletion(
    generations: ReadonlyMap<ProviderId, number>,
  ): void {
    for (const [providerId, generation] of generations) {
      if (this.blockedEnvironmentInvalidationGenerations.get(providerId) === generation) {
        this.blockedEnvironmentInvalidationGenerations.delete(providerId);
      }
    }
  }

  private getCompletablePendingSessionInvalidations(): Map<ProviderId, number> {
    return new Map(Array.from(
      this.pendingEnvironmentInvalidationGenerations,
      ([providerId, generation]) => [providerId, generation] as const,
    ).filter(([providerId, generation]) => (
      this.blockedEnvironmentInvalidationGenerations.get(providerId) !== generation
    )));
  }

  private async completePendingSessionInvalidations(
    completedGenerations: ReadonlyMap<ProviderId, number>,
  ): Promise<void> {
    if (completedGenerations.size === 0) {
      return;
    }

    const removed = new Map<ProviderId, number>();
    try {
      await this.mutateSettingsConditionally((settings) => {
        const pending = readPendingProviderSessionInvalidations(settings);
        for (const [providerId, generation] of completedGenerations) {
          if (pending.get(providerId) === generation) {
            pending.delete(providerId);
            removed.set(providerId, generation);
          }
        }
        if (removed.size === 0) {
          return false;
        }
        settings.pendingProviderSessionInvalidations =
          serializePendingProviderSessionInvalidations(pending);
        return true;
      });
    } catch (error) {
      const pending = readPendingProviderSessionInvalidations(this.settings);
      for (const [providerId, generation] of removed) {
        if (this.pendingEnvironmentInvalidationGenerations.get(providerId) === generation) {
          pending.set(providerId, generation);
        }
      }
      this.settings.pendingProviderSessionInvalidations =
        serializePendingProviderSessionInvalidations(pending);
      throw error;
    }

    for (const [providerId, generation] of removed) {
      if (this.pendingEnvironmentInvalidationGenerations.get(providerId) === generation) {
        this.pendingEnvironmentInvalidationGenerations.delete(providerId);
      }
    }
  }

  private createConversationMetadataShell(meta: SessionMetadata): Conversation {
    return {
      id: meta.id,
      providerId: meta.providerId ?? DEFAULT_CHAT_PROVIDER_ID,
      title: meta.title,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      lastResponseAt: meta.lastResponseAt,
      sessionId: meta.sessionId !== undefined ? meta.sessionId : meta.id,
      selectedModel: meta.selectedModel,
      providerState: meta.providerState,
      messages: [],
      currentNote: meta.currentNote,
      externalContextPaths: meta.externalContextPaths,
      enabledMcpServers: meta.enabledMcpServers,
      usage: meta.usage,
      titleGenerationStatus: meta.titleGenerationStatus,
      resumeAtMessageId: meta.resumeAtMessageId,
    };
  }

  normalizeModelVariantSettings(): boolean {
    return ProviderSettingsCoordinator.normalizeAllModelVariants(
      this.settings,
    );
  }

  /** Persist the remote daemon URL to Sync-carried plugin data. Pairing stays local to the Mac. */
  async saveRemoteDaemonConfig(config: { url: string } | null): Promise<void> {
    await this.storage.setRemoteDaemonConfig(config);
    if (Platform.isMobile && config) {
      const { getRemoteClient } = await import('./remote/registration');
      getRemoteClient().configure(config);
    }
  }

  isLocalDaemonHostEnabled(): boolean {
    return Platform.isDesktopApp && isLocalDaemonHostEnabled();
  }

  async setLocalDaemonHostEnabled(enabled: boolean): Promise<DaemonStartResult | null> {
    if (!Platform.isDesktopApp) return null;

    setLocalDaemonHostEnabled(enabled);
    if (!enabled) {
      this.daemonSupervisor?.stop();
      this.daemonSupervisor = null;
      return null;
    }

    return this.startMobileDaemonHost({ retry: false, notify: true });
  }

  async startMobileDaemonHost(options: { retry?: boolean; notify?: boolean } = {}): Promise<DaemonStartResult | null> {
    if (!Platform.isDesktopApp) return null;

    const { DaemonSupervisor } = await import('./desktop/daemonSupervisor');
    if (!this.daemonSupervisor) {
      this.daemonSupervisor = new DaemonSupervisor(this);
    }

    const result = await this.daemonSupervisor.start({ retry: options.retry });
    if (options.notify) {
      if (result.status === 'started') {
        new Notice(`Glovebox: mobile daemon started at ${result.url}.`, 8000);
      } else if (result.status === 'already-running') {
        new Notice(`Glovebox: mobile daemon already running at ${result.url}.`, 8000);
      } else if ('message' in result) {
        new Notice(`Glovebox: ${result.message}`, 8000);
      }
    }
    return result;
  }

  async openMobileDaemonPairing(): Promise<DaemonPairingResult | null> {
    if (!Platform.isDesktopApp) return null;
    if (!this.daemonSupervisor) {
      const { DaemonSupervisor } = await import('./desktop/daemonSupervisor');
      this.daemonSupervisor = new DaemonSupervisor(this);
    }
    const startResult = await this.startMobileDaemonHost({ retry: false });
    if (!startResult) return null;
    if (
      startResult.status === 'no-tailnet'
      || startResult.status === 'missing-vault'
      || startResult.status === 'error'
    ) {
      return startResult;
    }
    return this.daemonSupervisor.openPairing();
  }

  private showMobileRemoteOnboardingNotice(): void {
    if (!Platform.isMobile) return;

    try {
      if (window.localStorage.getItem(MOBILE_REMOTE_ONBOARDING_SEEN_KEY) === 'true') return;
      window.localStorage.setItem(MOBILE_REMOTE_ONBOARDING_SEEN_KEY, 'true');
    } catch {
      // Local storage can be unavailable in constrained webviews; the notice is harmless.
    }

    new Notice(
      "Glovebox — Review note edits here. Code runs in a separate workspace. Connect both devices to your private network.",
      15_000,
    );
  }

  async saveSettings() {
    await this.settingsCoordinator.persistCurrent();
  }

  async mutateSettings(mutation: SettingsMutation<PocketCodexSettings>): Promise<void> {
    await this.settingsCoordinator.mutate(mutation);
  }

  async mutateSettingsConditionally(
    mutation: ConditionalSettingsMutation<PocketCodexSettings>,
  ): Promise<void> {
    await this.settingsCoordinator.mutateConditionally(mutation);
  }

  /** Updates and persists environment variables, restarting processes to apply changes. */
  async applyEnvironmentVariables(scope: EnvironmentScope, envText: string): Promise<void> {
    await this.applyEnvironmentVariablesBatch([{ scope, envText }]);
  }

  async applyEnvironmentVariablesBatch(
    updates: Array<{ scope: EnvironmentScope; envText: string }>,
  ): Promise<void> {
    const queuedUpdates = updates.map(update => ({ ...update }));
    const apply = this.environmentUpdateTail.then(
      () => this.applyEnvironmentVariablesBatchNow(queuedUpdates),
    );
    this.environmentUpdateTail = apply.catch(() => undefined);
    await apply;
  }

  private async applyEnvironmentVariablesBatchNow(
    updates: Array<{ scope: EnvironmentScope; envText: string }>,
  ): Promise<void> {
    const nextEnvironmentByScope = new Map<EnvironmentScope, string>();
    for (const update of updates) {
      nextEnvironmentByScope.set(update.scope, update.envText);
    }

    let affectedProviderIds: ProviderId[] = [];
    let changed = false;
    let invalidationGenerations = new Map<ProviderId, number>();
    await this.mutateSettings((settings) => {
      const settingsBag = settings as unknown as Record<string, unknown>;
      const changedScopes: EnvironmentScope[] = [];
      for (const [scope, envText] of nextEnvironmentByScope) {
        const currentValue = getScopedEnvironmentVariables(settingsBag, scope);
        if (currentValue !== envText) {
          changedScopes.push(scope);
        }
        setEnvironmentVariablesForScope(settingsBag, scope, envText);
      }
      affectedProviderIds = this.getAffectedEnvironmentProviders(changedScopes);
      ProviderSettingsCoordinator.handleEnvironmentChange(settingsBag, affectedProviderIds);
      const reconciliation = this.reconcileModelWithEnvironment(affectedProviderIds);
      changed = reconciliation.changed;
      invalidationGenerations = this.markPendingSessionInvalidations(
        settings,
        reconciliation.environmentChangedProviderIds,
      );
      this.blockEnvironmentInvalidationCompletion(invalidationGenerations);
    });

    if (affectedProviderIds.length === 0) {
      return;
    }

    const modelCatalogDiagnostics: string[] = [];
    for (const providerId of affectedProviderIds) {
      if (ProviderRegistry.isEnabled(providerId, this.settings)) {
        const result = await ProviderWorkspaceRegistry.refreshModelCatalog(providerId);
        if (result.diagnostics) {
          modelCatalogDiagnostics.push(
            `${ProviderRegistry.getProviderDisplayName(providerId)}: ${result.diagnostics}`,
          );
        }
        await ProviderWorkspaceRegistry.refreshAgentMentions(providerId);
      }
    }
    if (invalidationGenerations.size > 0) {
      const invalidatedProviderIds = new Set(invalidationGenerations.keys());
      const conversationsToPersist = this.conversationRepository.getAll().filter(
        conversation => invalidatedProviderIds.has(conversation.providerId),
      );
      for (const conv of conversationsToPersist) {
        if (this.conversationRepository.getCachedConversation(conv.id) !== conv) {
          continue;
        }
        await this.storage.sessions.saveMetadata(
          this.storage.sessions.toSessionMetadata(conv)
        );
      }
    }
    this.releaseEnvironmentInvalidationCompletion(invalidationGenerations);
    if (this.hasLoadedAllSessionMetadata && !this.isUnloading) {
      await this.completePendingSessionInvalidations(invalidationGenerations);
    }

    const openViews = this.getAllViews();
    let failedTabs = 0;
    for (const openView of openViews) {
      failedTabs += await this.restartEnvironmentAffectedRuntimes(
        openView,
        affectedProviderIds,
        changed,
      );
      openView.invalidateProviderCommandCaches(affectedProviderIds);
      openView.refreshModelSelector();
    }
    if (failedTabs > 0) {
      new Notice(`Environment changes applied, but ${failedTabs} affected tab(s) failed to restart.`);
    }

    const noticeText = changed
      ? 'Environment variables applied. Sessions will be rebuilt on next message.'
      : 'Environment variables applied.';
    new Notice(noticeText);
    if (modelCatalogDiagnostics.length > 0) {
      new Notice(`Model catalog refresh failed:\n${modelCatalogDiagnostics.join('\n')}`);
    }
  }

  private async restartEnvironmentAffectedRuntimes(
    view: PocketCodexView,
    affectedProviderIds: ProviderId[],
    resetSessions: boolean,
  ): Promise<number> {
    const tabManager = view.getTabManager();
    if (!tabManager) return 0;

    const affectedTabs = tabManager.getAllTabs().filter((tab) => (
      affectedProviderIds.includes(tab.providerId ?? DEFAULT_CHAT_PROVIDER_ID)
    ));
    const syncTabRuntimeState = (tab: (typeof affectedTabs)[number]): void => {
      if (!tab.service || !tab.serviceInitialized) return;

      const conversation = tab.conversationId
        ? this.getConversationSync(tab.conversationId)
        : null;
      const hasConversationContext = (conversation?.messages.length ?? 0) > 0;
      const externalContextPaths = tab.ui.externalContextSelector?.getExternalContexts()
        ?? (hasConversationContext
          ? conversation?.externalContextPaths ?? []
          : this.settings.persistentExternalContextPaths ?? []);

      tab.service.syncConversationState(conversation, externalContextPaths);
    };

    for (const tab of affectedTabs) {
      if (tab.state.isStreaming) {
        tab.controllers.inputController?.cancelStreaming();
      }
    }

    let failedTabs = 0;
    for (const tab of affectedTabs) {
      if (!tab.service || !tab.serviceInitialized) continue;
      try {
        syncTabRuntimeState(tab);
        if (resetSessions) {
          tab.service.resetSession();
          await tab.service.ensureReady();
        } else {
          await tab.service.ensureReady({ force: true });
        }
      } catch {
        failedTabs++;
      }
    }
    return failedTabs;
  }

  /** Returns the runtime environment variables (fixed at plugin load). */
  getActiveEnvironmentVariables(
    providerId: ProviderId = ProviderRegistry.resolveSettingsProviderId(
      this.settings,
    ),
  ): string {
    return getRuntimeEnvironmentText(
      this.settings,
      providerId,
    );
  }

  getEnvironmentVariablesForScope(scope: EnvironmentScope): string {
    return getScopedEnvironmentVariables(
      this.settings,
      scope,
    );
  }

  async getResolvedProviderCliPath(
    providerId: ProviderId,
    context?: ProviderCliResolutionContext,
  ): Promise<string | null> {
    await ProviderWorkspaceRegistry.ensureInitialized(this.providerHost, providerId, 'cli-resolution');
    const cliResolver = ProviderWorkspaceRegistry.getCliResolver(providerId);
    if (!cliResolver) {
      return null;
    }

    return cliResolver.resolveFromSettings(this.settings, context);
  }

  private reconcileModelWithEnvironment(
    providerIds: ProviderId[] = ProviderRegistry.getRegisteredProviderIds(),
  ): SettingsReconciliationResult {
    return ProviderSettingsCoordinator.reconcileProviders(
      this.settings,
      this.conversationRepository.getAll(),
      providerIds,
    );
  }

  private getAffectedEnvironmentProviders(scopes: EnvironmentScope[]): ProviderId[] {
    const registeredProviderIds = new Set(ProviderRegistry.getRegisteredProviderIds());
    const affectedProviderIds = new Set<ProviderId>();

    for (const scope of scopes) {
      if (scope === 'shared') {
        for (const providerId of registeredProviderIds) {
          affectedProviderIds.add(providerId);
        }
        continue;
      }

      const providerId = scope.slice('provider:'.length);
      if (registeredProviderIds.has(providerId)) {
        affectedProviderIds.add(providerId);
      }
    }

    return Array.from(affectedProviderIds);
  }

  async createConversation(options?: {
    providerId?: ProviderId;
    sessionId?: string;
    selectedModel?: string;
  }): Promise<Conversation> {
    return this.conversationRepository.create(options);
  }

  async switchConversation(id: string): Promise<Conversation | null> {
    return this.conversationRepository.switchTo(id);
  }

  async deleteConversation(
    id: string,
    options: { deleteProviderSession?: boolean } = {},
  ): Promise<void> {
    await this.conversationRepository.delete(id, options);
  }

  private async resetDeletedConversationTabs(id: string): Promise<void> {
    for (const view of this.getAllViews()) {
      const tabManager = view.getTabManager();
      if (!tabManager) continue;

      for (const tab of tabManager.getAllTabs()) {
        if (tab.conversationId === id) {
          tab.controllers.inputController?.cancelStreaming();
          await tab.controllers.conversationController?.createNew({ force: true });
        }
      }
    }
  }

  async handleMissingProviderSession(
    id: string,
    missingProviderSessionId?: string,
  ): Promise<'deleted' | 'reset' | 'preserved' | 'not_found'> {
    return this.conversationRepository.handleMissingProviderSession(id, missingProviderSessionId);
  }

  async renameConversation(id: string, title: string): Promise<void> {
    await this.conversationRepository.rename(id, title);
  }

  async updateConversation(id: string, updates: Partial<Conversation>): Promise<void> {
    await this.conversationRepository.update(id, updates);
  }

  async getConversationById(id: string): Promise<Conversation | null> {
    return this.conversationRepository.getById(id);
  }

  getCachedConversation(id: string): Conversation | null {
    return this.conversationRepository.getCachedConversation(id);
  }

  getConversationSync(id: string): Conversation | null {
    return this.conversationRepository.getSync(id);
  }

  findEmptyConversation(): Conversation | null {
    return this.conversationRepository.findEmpty();
  }

  getConversationList(): ConversationMeta[] {
    return this.conversationRepository.list();
  }

  async persistTabManagerState(state: AppTabManagerState): Promise<void> {
    this.lastKnownTabManagerState = state;
    await this.storage.setTabManagerState(state);
  }

  getView(): PocketCodexView | null {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_POCKET_CODEX);
    return leaves.map(leaf => leaf.view).find(isPocketCodexView) ?? null;
  }

  getAllViews(): PocketCodexView[] {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_POCKET_CODEX);
    return leaves.map(leaf => leaf.view).filter(isPocketCodexView);
  }

  findConversationAcrossViews(conversationId: string): { view: PocketCodexView; tabId: string } | null {
    for (const view of this.getAllViews()) {
      const tabManager = view.getTabManager();
      if (!tabManager) continue;

      const tabs = tabManager.getAllTabs();
      for (const tab of tabs) {
        if (tab.conversationId === conversationId) {
          return { view, tabId: tab.id };
        }
      }
    }
    return null;
  }

  private getLastKnownOpenTabCount(): number {
    return this.lastKnownTabManagerState?.openTabs.length ?? 0;
  }

  private getMaxTabsLimit(): number {
    const maxTabs = this.settings.maxTabs ?? 3;
    return Math.max(3, Math.min(10, maxTabs));
  }

}
