import type { App, Plugin, SettingDefinitionItem } from 'obsidian';
import { Notice, Platform, PluginSettingTab, Setting } from 'obsidian';

import { version as buildVersion } from '../../../manifest.json';
import {
  getHiddenProviderCommands,
  normalizeHiddenCommandList,
} from '../../core/providers/commands/hiddenCommands';
import { ProviderRegistry } from '../../core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '../../core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from '../../core/providers/ProviderWorkspaceRegistry';
import type { ProviderId } from '../../core/providers/types';
import type { ChatViewPlacement } from '../../core/types/settings';
import { getAvailableLocales, getLocaleDisplayName, setLocale, t } from '../../i18n/i18n';
import type { Locale, TranslationKey } from '../../i18n/types';
import { renderEnvironmentSettingsSection } from '../../shared/settings/EnvironmentSettingsSection';
import { formatContextLimit, parseContextLimit, parseEnvironmentVariables } from '../../utils/env';
import { chatPlacement, chooseChatPlacement } from '../chat/ui/chatPlacement';
import type { FeatureHost } from '../FeatureHost';
import { buildNavMappingText, parseNavMappings } from './keyboardNavigation';
import { renderMobileCodexSettings } from './MobileCodexSettings';
import { renderReviewPreferences } from './ReviewPreferences';

type SettingsTabId = string;
type ObsidianHotkey = { modifiers: string[]; key: string };
type ObsidianHotkeyManager = {
  customKeys?: Record<string, ObsidianHotkey[] | undefined>;
  defaultKeys?: Record<string, ObsidianHotkey[] | undefined>;
};
type ObsidianHotkeyTab = {
  searchInputEl?: HTMLInputElement;
  searchComponent?: { inputEl?: HTMLInputElement };
  updateHotkeyVisibility?: () => void;
};
type ObsidianSettingsController = {
  activeTab?: ObsidianHotkeyTab;
  open: () => void;
  openTabById: (id: string) => void;
};
type AppWithHotkeyInternals = App & {
  hotkeyManager?: ObsidianHotkeyManager;
  setting?: ObsidianSettingsController;
};

function formatHotkey(hotkey: ObsidianHotkey): string {
  const isMac = Platform.isMacOS;
  const modMap: Record<string, string> = isMac
    ? { Mod: '⌘', Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘' }
    : { Mod: 'Ctrl', Ctrl: 'Ctrl', Alt: 'Alt', Shift: 'Shift', Meta: 'Win' };

  const mods = hotkey.modifiers.map((modifier) => modMap[modifier] || modifier);
  const key = hotkey.key.length === 1 ? hotkey.key.toUpperCase() : hotkey.key;

  return isMac ? [...mods, key].join('') : [...mods, key].join('+');
}

function openHotkeySettings(app: App): void {
  const setting = (app as AppWithHotkeyInternals).setting;
  if (!setting) {
    return;
  }

  setting.open();
  setting.openTabById('hotkeys');
  window.setTimeout(() => {
    const tab = setting.activeTab;
    if (!tab) {
      return;
    }

    const searchEl = tab.searchInputEl ?? tab.searchComponent?.inputEl;
    if (!searchEl) {
      return;
    }

    searchEl.value = "Glovebox";
    tab.updateHotkeyVisibility?.();
  }, 100);
}

function getHotkeyForCommand(app: App, commandId: string): string | null {
  const hotkeyManager = (app as AppWithHotkeyInternals).hotkeyManager;
  if (!hotkeyManager) return null;

  const customHotkeys = hotkeyManager.customKeys?.[commandId];
  const defaultHotkeys = hotkeyManager.defaultKeys?.[commandId];
  const hotkeys = customHotkeys && customHotkeys.length > 0 ? customHotkeys : defaultHotkeys;

  if (!hotkeys || hotkeys.length === 0) return null;

  return hotkeys.map(formatHotkey).join(', ');
}

function addHotkeySettingRow(
  containerEl: HTMLElement,
  app: App,
  commandId: string,
  translationPrefix: string,
): void {
  const hotkey = getHotkeyForCommand(app, commandId);
  const item = containerEl.createDiv({ cls: 'pocket-codex-hotkey-item' });
  item.createSpan({
    cls: 'pocket-codex-hotkey-name',
    text: t(`${translationPrefix}.name` as TranslationKey),
  });
  if (hotkey) {
    item.createSpan({ cls: 'pocket-codex-hotkey-badge', text: hotkey });
  }
  item.addEventListener('click', () => openHotkeySettings(app));
}

export class PocketCodexSettingTab extends PluginSettingTab {
  plugin: FeatureHost;
  private activeTab: SettingsTabId = 'general';
  private refreshTitleModelOptions: (() => void) | null = null;
  private displayGeneration = 0;

  constructor(app: App, plugin: FeatureHost & Plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  /**
   * Declarative settings definitions for Obsidian 1.13.0+ settings search.
   * Pocket Codex still builds its settings imperatively in display(); this empty
   * array satisfies the contract so the tab is registered in search.
   */
  getSettingDefinitions(): SettingDefinitionItem[] {
    return [];
  }

  display(): void {
    const displayGeneration = ++this.displayGeneration;
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass('pocket-codex-settings');
    this.refreshTitleModelOptions = null;

    setLocale(this.plugin.settings.locale as Locale);

    const providerTabs = ProviderRegistry.getRegisteredProviderIds();
    const tabIds: SettingsTabId[] = ['general', ...providerTabs];
    if (!tabIds.includes(this.activeTab)) {
      this.activeTab = 'general';
    }

    containerEl.createEl('small', { text: 'Mobile Review · ' + buildVersion });
    const tabBar = containerEl.createDiv({ cls: 'pocket-codex-settings-tabs' });
    const tabButtons = new Map<SettingsTabId, HTMLButtonElement>();
    const tabContents = new Map<SettingsTabId, HTMLDivElement>();
    const renderedProviderTabs = new Set<ProviderId>();

    const showCodexControls = (content: HTMLElement): void => {
      content.empty();
      renderMobileCodexSettings(content, this.plugin);
      renderReviewPreferences(content, this.plugin);
    };

    const renderProviderTab = async (providerId: ProviderId): Promise<void> => {
      if (!Platform.isDesktopApp && providerId === 'claude') {
        tabButtons.get('codex')?.click();
        return;
      }
      if (renderedProviderTabs.has(providerId)) {
        return;
      }
      renderedProviderTabs.add(providerId);

      const content = tabContents.get(providerId);
      if (!content) {
        return;
      }
      content.empty();
      if (!Platform.isDesktopApp && providerId === 'codex') {
        showCodexControls(content);
        return;
      }
      content.createDiv({
        cls: 'pocket-codex-settings-provider-loading',
        text: `Loading ${ProviderRegistry.getProviderDisplayName(providerId)} settings...`,
      });

      try {
        await ProviderWorkspaceRegistry.ensureInitialized(
          this.plugin.providerHost,
          providerId,
          'settings-tab',
        );
        await ProviderWorkspaceRegistry.prepareSettings(providerId);
        if (displayGeneration !== this.displayGeneration) {
          return;
        }

        content.empty();
        const renderer = ProviderWorkspaceRegistry.getSettingsTabRenderer(providerId);
        if (!renderer) {
          if (providerId === 'codex') {
            showCodexControls(content);
          } else {
            content.createDiv({
              text: 'Configure ' + ProviderRegistry.getProviderDisplayName(providerId) +
                ' on the host. For Codex, open General → Configure Codex.',
            });
          }
          return;
        }
        renderer.render(content, {
          plugin: this.plugin.providerHost,
          renderHiddenProviderCommandSetting: (
            target,
            targetProviderId,
            copy,
          ) => this.renderHiddenProviderCommandSetting(target, targetProviderId, copy),
          refreshModelSelectors: () => {
            for (const view of this.plugin.getAllViews()) {
              view.refreshModelSelector();
            }
          },
          refreshTitleGenerationModelOptions: () => this.refreshTitleModelOptions?.(),
          renderCustomContextLimits: (target, targetProviderId) => (
            this.renderCustomContextLimits(target, targetProviderId)
          ),
        });
      } catch (error) {
        if (displayGeneration !== this.displayGeneration) {
          return;
        }
        if (providerId === 'codex') {
          showCodexControls(content);
          return;
        }
        renderedProviderTabs.delete(providerId);
        content.empty();
        const message = error instanceof Error ? error.message : 'Unknown error';
        content.createDiv({
          cls: 'pocket-codex-setting-validation pocket-codex-setting-validation-error',
          text: `Could not load provider settings: ${message}`,
        });
      }
    };

    for (const id of tabIds) {
      const label = id === 'general'
        ? t('settings.tabs.general')
        : ProviderRegistry.getProviderDisplayName(id);
      const button = tabBar.createEl('button', {
        cls: `pocket-codex-settings-tab${id === this.activeTab ? ' pocket-codex-settings-tab--active' : ''}`,
        text: label,
      });
      button.addEventListener('click', () => {
        this.activeTab = id;
        for (const tabId of tabIds) {
          tabButtons.get(tabId)?.toggleClass('pocket-codex-settings-tab--active', tabId === id);
          tabContents.get(tabId)?.toggleClass('pocket-codex-settings-tab-content--active', tabId === id);
        }
        if (id !== 'general') {
          void renderProviderTab(id);
        }
      });
      tabButtons.set(id, button);
    }

    for (const id of tabIds) {
      const content = containerEl.createDiv({
        cls: `pocket-codex-settings-tab-content${id === this.activeTab ? ' pocket-codex-settings-tab-content--active' : ''}`,
      });
      tabContents.set(id, content);
    }

    const general = tabContents.get('general')!;
    const shortcut = general.createEl('button', { text: 'Configure Codex' });
    const portable = general.createDiv();
    shortcut.addEventListener('click', () => {
      if (!Platform.isDesktopApp && tabButtons.has('codex')) {
        tabButtons.get('codex')?.click();
        return;
      }
      showCodexControls(portable);
    });
    this.renderGeneralTab(general);

    if (this.activeTab !== 'general') {
      void renderProviderTab(this.activeTab);
    }
  }

  private renderGeneralTab(container: HTMLElement): void {
    new Setting(container)
      .setName(t('settings.chatViewPlacement.name'))
      .setDesc(Platform.isMobile
        ? 'Saved on this device. Use a split to scroll your note while chatting.'
        : t('settings.chatViewPlacement.desc'))
      .addDropdown((dropdown) => {
        dropdown
          .addOption('right-sidebar', t('settings.chatViewPlacement.rightSidebar'))
          .addOption('left-sidebar', t('settings.chatViewPlacement.leftSidebar'))
          .addOption('main-tab', t('settings.chatViewPlacement.mainTab'))
          .addOption('main-split-right', 'Beside editor (split)')
          .setValue(chatPlacement(this.plugin))
          .onChange(async (value) => {
            await chooseChatPlacement(this.plugin, value as ChatViewPlacement);
          });
      });

    new Setting(container)
      .setName(t('settings.language.name'))
      .setDesc(t('settings.language.desc'))
      .addDropdown((dropdown) => {
        const locales = getAvailableLocales();
        for (const locale of locales) {
          dropdown.addOption(locale, getLocaleDisplayName(locale));
        }
        dropdown
          .setValue(this.plugin.settings.locale)
          .onChange(async (value) => {
            const locale = value as Locale;
            if (!setLocale(locale)) {
              dropdown.setValue(this.plugin.settings.locale);
              return;
            }
            await this.plugin.mutateSettings((settings) => {
              settings.locale = locale;
            });
            this.display();
          });
      });

    // --- Mobile daemon (Pocket Codex) ---
    // The Mac host toggle and paired-client list are local-only so they cannot
    // confuse other synced Macs. Only the Tailscale URL is synced to mobile.

    if (Platform.isDesktopApp) {
      new Setting(container).setName('Mobile daemon').setHeading();

      const daemonNotice = container.createDiv({ cls: 'pocket-codex-sp-settings-desc' });
      const daemonDesc = daemonNotice.createEl('p', { cls: 'setting-item-description' });
      daemonDesc.appendText("Host Glovebox on this Mac for iPhone and iPad. Install and sign in to Tailscale on the Mac and mobile device; Glovebox binds to the private Tailscale address and should not be exposed to the public internet. Only the URL syncs. Device pairing stays local to this Mac. ");
      daemonDesc.createEl('a', { text: 'Install Tailscale', href: 'https://tailscale.com/download' });
      const daemonStatus = daemonNotice.createEl('p', { cls: 'setting-item-description' });
      daemonStatus.setText('Tailscale status: checking...');

      void import('../../desktop/daemonSupervisor')
        .then(({ findTailnetIp }) => {
          const ip = findTailnetIp();
          daemonStatus.setText(ip
            ? `Tailscale status: connected as ${ip}.`
            : 'Tailscale status: not connected. Turn on Tailscale before hosting this Mac.');
        })
        .catch(() => {
          daemonStatus.setText('Tailscale status: unavailable.');
        });

      new Setting(container)
        .setName('Host mobile daemon on this Mac')
        .setDesc('Starts the bundled pocket-codexd daemon on this Mac and publishes its Tailscale URL for synced mobile devices. The checkbox itself is local-only.')
        .addToggle((toggle) => {
          toggle
            .setValue(this.plugin.isLocalDaemonHostEnabled())
            .onChange(async (value) => {
              toggle.setDisabled(true);
              const result = await this.plugin.setLocalDaemonHostEnabled(value);
              toggle.setDisabled(false);

              if (!value) {
                daemonStatus.setText('Hosting disabled on this Mac.');
                return;
              }

              if (result?.status === 'started') {
                daemonStatus.setText(`Hosting enabled. Mobile URL: ${result.url}`);
              } else if (result?.status === 'already-running') {
                daemonStatus.setText(`Daemon already running. Mobile URL: ${result.url}`);
              } else if (result && 'message' in result) {
                daemonStatus.setText(result.message);
              }
            });
        });

      new Setting(container)
        .setName('Pair iPhone or iPad')
        .setDesc("Opens pairing for five minutes. On the mobile device, keep Tailscale connected and open Glovebox to complete pairing.")
        .addButton((button) => {
          button
            .setButtonText('Open pairing')
            .onClick(async () => {
              button.setDisabled(true);
              const result = await this.plugin.openMobileDaemonPairing();
              button.setDisabled(false);

              if (result?.status === 'pairing-open') {
                daemonStatus.setText(`Pairing open until ${new Date(result.expiresAt).toLocaleTimeString()}. Mobile URL: ${result.url}`);
              } else if (result && 'message' in result) {
                daemonStatus.setText(result.message);
              }
            });
        });
    } else {
      new Setting(container).setName('Pair with Mac').setHeading();

      const daemonNotice = container.createDiv({ cls: 'pocket-codex-sp-settings-desc' });
      const daemonDesc = daemonNotice.createEl('p', { cls: 'setting-item-description' });
      daemonDesc.appendText("Connect to your paired Mac on a trusted private network. Use its private WebSocket URL, then open a chat. A new device needs an open pairing window on the Mac. ");
      daemonDesc.createEl('a', { text: 'Install Tailscale', href: 'https://tailscale.com/download' });

      let remoteDaemonConfig: { url: string } | null = null;
      const saveRemoteDaemonField = async (patch: { url?: string }): Promise<void> => {
        const current = remoteDaemonConfig ?? { url: '' };
        const next = { url: current.url, ...patch };
        remoteDaemonConfig = next.url ? next : null;
        await this.plugin.saveRemoteDaemonConfig(remoteDaemonConfig);
      };

      new Setting(container)
        .setName('Daemon URL')
        .setDesc('WebSocket URL of pocket-codexd on your Mac, e.g. ws://100.x.y.z:8423.')
        .addText((text) => {
          text
            .setPlaceholder('ws://100.0.0.0:8423')
            .setValue('')
            .onChange(async (value) => {
              await saveRemoteDaemonField({ url: value.trim() });
            });
          void this.plugin.storage.getRemoteDaemonConfig().then((config) => {
            remoteDaemonConfig = config;
            text.setValue(config?.url ?? '');
          });
        });
    }

    // --- Display ---

    new Setting(container).setName(t('settings.display')).setHeading();

    new Setting(container)
      .setName(t('settings.useThemeNativeAppearance.name'))
      .setDesc(t('settings.useThemeNativeAppearance.desc'))
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.useThemeNativeAppearance ?? false)
          .onChange(async (value) => {
            await this.plugin.mutateSettings((settings) => {
              settings.useThemeNativeAppearance = value;
            });
            for (const view of this.plugin.getAllViews()) {
              view.refreshAppearance();
            }
          })
      );

    const maxTabsSetting = new Setting(container)
      .setName(t('settings.maxTabs.name'))
      .setDesc(t('settings.maxTabs.desc'));

    const maxTabsWarningEl = container.createDiv({
      cls: 'pocket-codex-max-tabs-warning pocket-codex-setting-validation pocket-codex-setting-validation-warning pocket-codex-hidden',
    });
    maxTabsWarningEl.setText(t('settings.maxTabs.warning'));

    const updateMaxTabsWarning = (value: number): void => {
      maxTabsWarningEl.toggleClass('pocket-codex-hidden', value <= 5);
    };

    maxTabsSetting.addSlider((slider) => {
      slider
        .setLimits(3, 10, 1)
        .setValue(this.plugin.settings.maxTabs ?? 3)
        .setDynamicTooltip()
        .onChange(async (value) => {
          await this.plugin.mutateSettings((settings) => {
            settings.maxTabs = value;
          });
          updateMaxTabsWarning(value);
          for (const view of this.plugin.getAllViews()) {
            view.refreshTabControls();
          }
        });
      updateMaxTabsWarning(this.plugin.settings.maxTabs ?? 3);
    });

    new Setting(container)
      .setName(t('settings.enableAutoScroll.name'))
      .setDesc(t('settings.enableAutoScroll.desc'))
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.enableAutoScroll ?? true)
          .onChange(async (value) => {
            await this.plugin.mutateSettings((settings) => {
              settings.enableAutoScroll = value;
            });
          })
      );

    new Setting(container)
      .setName(t('settings.deferMathRenderingDuringStreaming.name'))
      .setDesc(t('settings.deferMathRenderingDuringStreaming.desc'))
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.deferMathRenderingDuringStreaming ?? true)
          .onChange(async (value) => {
            await this.plugin.mutateSettings((settings) => {
              settings.deferMathRenderingDuringStreaming = value;
            });
          })
      );

    new Setting(container)
      .setName(t('settings.expandFileEditsByDefault.name'))
      .setDesc(t('settings.expandFileEditsByDefault.desc'))
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.expandFileEditsByDefault ?? false)
          .onChange(async (value) => {
            await this.plugin.mutateSettings((settings) => {
              settings.expandFileEditsByDefault = value;
            });
          })
      );

    if (Platform.isDesktopApp) {
      // --- Conversations ---

      new Setting(container).setName(t('settings.conversations')).setHeading();

      new Setting(container)
        .setName(t('settings.autoTitle.name'))
        .setDesc(t('settings.autoTitle.desc'))
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.enableAutoTitleGeneration)
            .onChange(async (value) => {
              await this.plugin.mutateSettings((settings) => {
                settings.enableAutoTitleGeneration = value;
              });
              this.display();
            })
        );

      if (this.plugin.settings.enableAutoTitleGeneration) {
        new Setting(container)
          .setName(t('settings.titleModel.name'))
          .setDesc(t('settings.titleModel.desc'))
          .addDropdown((dropdown) => {
            const refreshOptions = (): void => {
              dropdown.selectEl.replaceChildren();
              dropdown.addOption('', t('settings.titleModel.auto'));

              const settingsBag = this.plugin.settings as unknown as Record<string, unknown>;
              for (const model of ProviderRegistry.getTitleGenerationModelOptions(settingsBag)) {
                dropdown.addOption(model.value, model.label);
              }
              dropdown.setValue(this.plugin.settings.titleGenerationModel || '');
            };

            this.refreshTitleModelOptions = refreshOptions;
            refreshOptions();
            dropdown.onChange(async (value) => {
              await this.plugin.mutateSettings((settings) => {
                ProviderSettingsCoordinator.applyTitleGenerationModelSelection(settings, value);
              });
            });
          });
      }
    }

    // --- Content ---

    new Setting(container).setName(t('settings.content')).setHeading();

    new Setting(container)
      .setName(t('settings.userName.name'))
      .setDesc(t('settings.userName.desc'))
      .addText((text) => {
        text
          .setPlaceholder(t('settings.userName.name'))
          .setValue(this.plugin.settings.userName)
          .onChange(async (value) => {
            await this.plugin.mutateSettings((settings) => {
              settings.userName = value;
            });
          });
        text.inputEl.addEventListener('blur', () => {
          void this.restartServiceForPromptChange();
        });
      });

    new Setting(container)
      .setName(t('settings.systemPrompt.name'))
      .setDesc(t('settings.systemPrompt.desc'))
      .addTextArea((text) => {
        text
          .setPlaceholder(t('settings.systemPrompt.name'))
          .setValue(this.plugin.settings.systemPrompt)
          .onChange(async (value) => {
            await this.plugin.mutateSettings((settings) => {
              settings.systemPrompt = value;
            });
          });
        text.inputEl.rows = 6;
        text.inputEl.cols = 50;
        text.inputEl.addEventListener('blur', () => {
          void this.restartServiceForPromptChange();
        });
      });

    new Setting(container)
      .setName(t('settings.excludedTags.name'))
      .setDesc(t('settings.excludedTags.desc'))
      .addTextArea((text) => {
        text
          .setPlaceholder('System\nprivate\ndraft')
          .setValue(this.plugin.settings.excludedTags.join('\n'))
          .onChange(async (value) => {
            await this.plugin.mutateSettings((settings) => {
              settings.excludedTags = value
                .split(/\r?\n/)
                .map((entry) => entry.trim().replace(/^#/, ''))
                .filter((entry) => entry.length > 0);
            });
          });
        text.inputEl.rows = 4;
        text.inputEl.cols = 30;
      });

    new Setting(container)
      .setName(t('settings.mediaFolder.name'))
      .setDesc(t('settings.mediaFolder.desc'))
      .addText((text) => {
        text
          .setPlaceholder('Attachments')
          .setValue(this.plugin.settings.mediaFolder)
          .onChange(async (value) => {
            await this.plugin.mutateSettings((settings) => {
              settings.mediaFolder = value.trim();
            });
          });
        text.inputEl.addClass('pocket-codex-settings-media-input');
        text.inputEl.addEventListener('blur', () => {
          void this.restartServiceForPromptChange();
        });
      });

    // --- Input ---

    new Setting(container).setName(t('settings.input')).setHeading();

    new Setting(container)
      .setName(t('settings.requireCommandOrControlEnterToSend.name'))
      .setDesc(t('settings.requireCommandOrControlEnterToSend.desc'))
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.requireCommandOrControlEnterToSend ?? false)
          .onChange(async (value) => {
            await this.plugin.mutateSettings((settings) => {
              settings.requireCommandOrControlEnterToSend = value;
            });
          });
      });

    new Setting(container)
      .setName(t('settings.navMappings.name'))
      .setDesc(t('settings.navMappings.desc'))
      .addTextArea((text) => {
        let pendingValue = buildNavMappingText(this.plugin.settings.keyboardNavigation);
        let saveTimeout: number | null = null;

        const commitValue = async (showError: boolean): Promise<void> => {
          if (saveTimeout !== null) {
            window.clearTimeout(saveTimeout);
            saveTimeout = null;
          }

          const result = parseNavMappings(pendingValue);
          if (!result.settings) {
            if (showError) {
              new Notice(`${t('common.error')}: ${result.error}`);
              pendingValue = buildNavMappingText(this.plugin.settings.keyboardNavigation);
              text.setValue(pendingValue);
            }
            return;
          }

          await this.plugin.mutateSettings((settings) => {
            settings.keyboardNavigation.scrollUpKey = result.settings!.scrollUp;
            settings.keyboardNavigation.scrollDownKey = result.settings!.scrollDown;
            settings.keyboardNavigation.focusInputKey = result.settings!.focusInput;
          });
          pendingValue = buildNavMappingText(this.plugin.settings.keyboardNavigation);
          text.setValue(pendingValue);
        };

        const scheduleSave = (): void => {
          if (saveTimeout !== null) {
            window.clearTimeout(saveTimeout);
          }
          saveTimeout = window.setTimeout(() => {
            void commitValue(false);
          }, 500);
        };

        text
          .setPlaceholder('Map w scrollup\nmap s scrolldown\nmap i focusinput')
          .setValue(pendingValue)
          .onChange((value) => {
            pendingValue = value;
            scheduleSave();
          });

        text.inputEl.rows = 3;
        text.inputEl.addEventListener('blur', () => {
          void commitValue(true);
        });
      });

    // --- Hotkeys ---

    new Setting(container).setName(t('settings.hotkeys')).setHeading();

    const hotkeyGrid = container.createDiv({ cls: 'pocket-codex-hotkey-grid' });
    addHotkeySettingRow(hotkeyGrid, this.app, 'pocket-codex:inline-edit', 'settings.inlineEditHotkey');
    addHotkeySettingRow(hotkeyGrid, this.app, 'pocket-codex:open-view', 'settings.openChatHotkey');
    addHotkeySettingRow(hotkeyGrid, this.app, 'pocket-codex:new-session', 'settings.newSessionHotkey');
    addHotkeySettingRow(hotkeyGrid, this.app, 'pocket-codex:new-tab', 'settings.newTabHotkey');
    addHotkeySettingRow(hotkeyGrid, this.app, 'pocket-codex:close-current-tab', 'settings.closeTabHotkey');

    // --- Environment ---

    renderEnvironmentSettingsSection({
      container,
      plugin: this.plugin.providerHost,
      scope: 'shared',
      heading: t('settings.environment'),
      name: 'Shared environment',
      desc: 'Provider-neutral runtime variables shared across all providers. Use this for PATH, proxy, cert, and temp variables.',
      placeholder: 'PATH=/opt/homebrew/bin:/usr/local/bin\nHTTPS_PROXY=http://proxy.example.com:8080\nSSL_CERT_FILE=/path/to/cert.pem',
      renderCustomContextLimits: (target) => this.renderCustomContextLimits(target),
    });
  }

  private renderHiddenProviderCommandSetting(
    container: HTMLElement,
    providerId: ProviderId,
    copy: { name: string; desc: string; placeholder: string },
  ): void {
    new Setting(container)
      .setName(copy.name)
      .setDesc(copy.desc)
      .addTextArea((text) => {
        text
          .setPlaceholder(copy.placeholder)
          .setValue(getHiddenProviderCommands(this.plugin.settings, providerId).join('\n'))
          .onChange(async (value) => {
            await this.plugin.mutateSettings((settings) => {
              settings.hiddenProviderCommands = {
                ...settings.hiddenProviderCommands,
                [providerId]: normalizeHiddenCommandList(value.split(/\r?\n/)),
              };
            });
            this.plugin.getView()?.updateHiddenProviderCommands();
          });
        text.inputEl.rows = 4;
        text.inputEl.cols = 30;
      });
  }

  private renderCustomContextLimits(container: HTMLElement, providerId?: ProviderId): void {
    container.empty();

    const uniqueModelIds = new Set<string>();
    const providerIds = providerId
      ? [providerId]
      : ProviderRegistry.getRegisteredProviderIds();

    for (const targetProviderId of providerIds) {
      const envVars = parseEnvironmentVariables(
        this.plugin.getActiveEnvironmentVariables(targetProviderId),
      );
      for (const modelId of ProviderRegistry.getChatUIConfig(targetProviderId).getCustomModelIds(envVars)) {
        uniqueModelIds.add(modelId);
      }
    }

    if (uniqueModelIds.size === 0) {
      return;
    }

    const headerEl = container.createDiv({ cls: 'pocket-codex-context-limits-header' });
    headerEl.createSpan({
      text: t('settings.customModelOverrides.name'),
      cls: 'pocket-codex-context-limits-label',
    });

    const descEl = container.createDiv({ cls: 'pocket-codex-context-limits-desc' });
    descEl.setText(t('settings.customModelOverrides.desc'));

    const listEl = container.createDiv({ cls: 'pocket-codex-context-limits-list' });

    for (const modelId of uniqueModelIds) {
      const currentValue = this.plugin.settings.customContextLimits?.[modelId];
      const currentAlias = this.plugin.settings.customModelAliases?.[modelId] ?? '';

      const itemEl = listEl.createDiv({ cls: 'pocket-codex-context-limits-item' });
      const nameEl = itemEl.createDiv({ cls: 'pocket-codex-context-limits-model' });
      nameEl.setText(modelId);

      const inputWrapper = itemEl.createDiv({ cls: 'pocket-codex-context-limits-input-wrapper' });
      const aliasInputEl = inputWrapper.createEl('input', {
        type: 'text',
        placeholder: t('settings.customModelAliases.placeholder'),
        cls: 'pocket-codex-context-alias-input',
        value: currentAlias,
      });
      aliasInputEl.setAttribute('aria-label', `Alias for ${modelId}`);
      aliasInputEl.title = 'Custom label shown in the model selector. Leave empty to use the default.';

      const inputEl = inputWrapper.createEl('input', {
        type: 'text',
        placeholder: '200k',
        cls: 'pocket-codex-context-limits-input',
        value: currentValue ? formatContextLimit(currentValue) : '',
      });
      inputEl.setAttribute('aria-label', `Context window for ${modelId}`);

      const validationEl = inputWrapper.createDiv({ cls: 'pocket-codex-context-limit-validation pocket-codex-hidden' });

      const saveAlias = async (): Promise<void> => {
        const existing = this.plugin.settings.customModelAliases[modelId] ?? '';
        const trimmed = aliasInputEl.value.trim();
        if (trimmed === existing) {
          aliasInputEl.value = existing;
          return;
        }

        await this.plugin.mutateSettings((settings) => {
          settings.customModelAliases ??= {};
          if (trimmed) {
            settings.customModelAliases[modelId] = trimmed;
          } else {
            delete settings.customModelAliases[modelId];
          }
        });
        for (const view of this.plugin.getAllViews()) {
          view.refreshModelSelector();
        }
      };

      const saveContextLimit = async (): Promise<void> => {
        const trimmed = inputEl.value.trim();

        if (!trimmed) {
          validationEl.toggleClass('pocket-codex-hidden', true);
          inputEl.classList.remove('pocket-codex-input-error');
        } else {
          const parsed = parseContextLimit(trimmed);
          if (parsed === null) {
            validationEl.setText(t('settings.customContextLimits.invalid'));
            validationEl.toggleClass('pocket-codex-hidden', false);
            inputEl.classList.add('pocket-codex-input-error');
            return;
          }

          validationEl.toggleClass('pocket-codex-hidden', true);
          inputEl.classList.remove('pocket-codex-input-error');
        }
        await this.plugin.mutateSettings((settings) => {
          settings.customContextLimits ??= {};
          if (!trimmed) {
            delete settings.customContextLimits[modelId];
          } else {
            settings.customContextLimits[modelId] = parseContextLimit(trimmed)!;
          }
        });
      };

      inputEl.addEventListener('input', () => {
        void saveContextLimit();
      });
      aliasInputEl.addEventListener('blur', () => {
        void saveAlias();
      });
      aliasInputEl.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          aliasInputEl.blur();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          aliasInputEl.value = this.plugin.settings.customModelAliases?.[modelId] ?? '';
          aliasInputEl.blur();
        }
      });
    }
  }

  private async restartServiceForPromptChange(): Promise<void> {
    const view = this.plugin.getView();
    const tabManager = view?.getTabManager();
    if (!tabManager) return;

    try {
      await tabManager.broadcastToAllTabs(
        async (service) => { await service.ensureReady({ force: true }); }
      );
    } catch {
      // Changes will apply on the next conversation if the restart fails.
    }
  }
}
