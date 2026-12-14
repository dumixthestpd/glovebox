import { type DropdownComponent, Notice, Platform, Setting, type TextComponent, type ToggleComponent } from 'obsidian';

import { ProviderRegistry } from '../../core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '../../core/providers/ProviderSettingsCoordinator';
import type { PocketCodexSettings } from '../../core/types';
import { fetchRemoteCatalog, readCatalog } from '../../remote/catalog';
import type { FeatureHost } from '../FeatureHost';

interface MobileCodexConfig {
  enabled?: boolean;
  customModels?: string;
  discoveredModels?: ReturnType<typeof readCatalog>;
}

function getCodexConfig(settings: PocketCodexSettings): MobileCodexConfig {
  return (settings.providerConfigs.codex ?? {});
}

export function storeRemoteModels(settings: PocketCodexSettings, raw: unknown): void {
  const models = readCatalog(raw);
  settings.providerConfigs.codex = { ...settings.providerConfigs.codex, discoveredModels: models };
}

function reasoning(settings: PocketCodexSettings, model: string) {
  const ui = ProviderRegistry.getChatUIConfig('codex');
  const config = settings as unknown as Record<string, unknown>;
  return {
    choices: ui.getReasoningOptions(model, config),
    fallback: ui.getDefaultReasoningValue(model, config),
  };
}

function getInitialModel(settings: PocketCodexSettings): string {
  const saved = settings.savedProviderModel?.codex;
  if (saved) {
    return saved.startsWith('openai-codex/') ? saved.slice('openai-codex/'.length) : saved;
  }
  const models = getCodexConfig(settings).discoveredModels ?? [];
  return models.find(entry => entry.isDefault)?.model ?? models[0]?.model
    ?? (settings.settingsProvider === 'codex'
      ? settings.model.replace(/^openai-codex\//, '')
      : '');
}

export function configureMobileCodex(
  settings: PocketCodexSettings,
  modelId: string,
  effort?: string,
): void {
  const model = modelId.trim();
  if (!model) {
    throw new Error('Enter a Codex model ID or choose a model already discovered by Codex.');
  }

  const codex = getCodexConfig(settings);
  if (effort) {
    if (!reasoning(settings, model).choices.some(choice => choice.value === effort)) {
      throw new Error('This model does not support the chosen effort.');
    }
    settings.savedProviderEffort = { ...settings.savedProviderEffort, codex: effort };
  }
  const customModels = (codex.customModels ?? '').split(/[\s,]+/).filter(Boolean);
  if (!codex.discoveredModels?.some(entry => entry.model === model)
    && !customModels.includes(model)) {
    customModels.push(model);
  }
  settings.providerConfigs = {
    ...settings.providerConfigs,
    codex: {
      ...codex,
      enabled: true,
      safeMode: 'workspace-write',
      customModels: customModels.join('\n'),
    },
  };

  settings.savedProviderModel = { ...settings.savedProviderModel, codex: model };
  settings.savedProviderPermissionMode = {
    ...settings.savedProviderPermissionMode,
    codex: 'normal',
  };
  settings.settingsProvider = 'codex';
  ProviderSettingsCoordinator.projectProviderState(settings, 'codex');
  settings.permissionMode = 'normal';
}

export function refreshMobileChats(plugin: FeatureHost): void {
  for (const view of plugin.getAllViews()) {
    const tab = view.getActiveTab();
    if (!Platform.isDesktopApp && tab?.lifecycleState === 'blank' && !tab.conversationId && !tab.state.isStreaming) {
      tab.draftModel = plugin.settings.model;
    }
    view.refreshModelSelector();
  }
}

export function renderMobileCodexSettings(container: HTMLElement, plugin: FeatureHost): void {
  const settings = plugin.settings;
  const codex = getCodexConfig(settings);
  const codexEnabled = codex.enabled === true;
  let model = getInitialModel(settings);
  let effort = settings.savedProviderEffort?.codex ?? '';
  let enableToggle: ToggleComponent | null = null;
  let claudeToggle: ToggleComponent | null = null;
  const refreshProviders = () => {
    claudeToggle?.setValue(ProviderRegistry.isEnabled('claude', plugin.settings));
    refreshMobileChats(plugin);
    const active = plugin.getView()?.getActiveTab();
    if (active?.conversationId && active.providerId !== 'codex' && plugin.settings.settingsProvider === 'codex') {
      new Notice('Existing chats keep their provider. Tap + for a new Codex chat.');
    }
  };
  let picker: DropdownComponent;
  let levels: DropdownComponent;
  let manual: TextComponent;
  let pending: Promise<void> | undefined;
  let action = 0;

  const fillEfforts = () => {
    const { choices, fallback } = reasoning(plugin.settings, model);
    levels.selectEl.empty();
    for (const option of choices) levels.addOption(option.value, option.label);
    if (!choices.some(option => option.value === effort)) effort = fallback;
    levels.setValue(effort);
  };
  const fillModels = () => {
    const models = getCodexConfig(plugin.settings).discoveredModels ?? [];
    picker.selectEl.empty();
    picker.addOption('', 'Manual model ID');
    for (const entry of models) picker.addOption(entry.model, entry.displayName || entry.model);
    if (!model) model = getInitialModel(plugin.settings);
    picker.setValue(models.some(entry => entry.model === model) ? model : '');
    manual.setValue(model);
    fillEfforts();
  };

  new Setting(container).setName('Use Codex on this device').setHeading();
  const remote = new Setting(container).setName('Mac models');
  const loadModels = async () => {
    remote.setDesc('Loading models from the paired Mac…');
    try {
      const models = await fetchRemoteCatalog().catch(async (error: unknown) => {
        if (error instanceof Error && /unknown rpc|not paired|not configured|protocol version/i.test(error.message)) {
          throw error;
        }
        remote.setDesc('Could not load models. Retrying once…');
        await new Promise(resolve => window.setTimeout(resolve, 800));
        return fetchRemoteCatalog();
      });
      await plugin.mutateSettings(current => storeRemoteModels(current, models));
      fillModels();
      plugin.getAllViews().forEach(view => view.refreshModelSelector());
      remote.setDesc('Loaded ' + models.length + ' models from the Mac.');
    } catch (error) {
      remote.setDesc(error instanceof Error && /unknown rpc/i.test(error.message)
        ? 'Update the Mac daemon for model sync and remote effort control.'
        : 'Mac model list unavailable. Saved choices remain available. Check the connection and retry.');
    }
  };
  const refresh = () => {
    pending ??= loadModels().finally(() => { pending = undefined; });
    return pending;
  };
  const waitForModel = async (request: number) => {
    if (!model && pending) {
      remote.setDesc('Waiting for the Mac to choose a default model…');
      await pending;
    }
    return request === action;
  };
  remote.addDropdown(dropdown => {
    picker = dropdown;
    dropdown.onChange(value => {
      model = value;
      manual.setValue(model);
      fillEfforts();
    });
  }).addButton(button => button.setButtonText('Refresh models').onClick(refresh));

  new Setting(container).setName('Codex model ID').addText(text => {
    manual = text;
    text.setPlaceholder('Model ID from Codex').onChange(value => {
      model = value.trim();
      picker.setValue('');
      fillEfforts();
    });
    text.inputEl.setAttr('aria-label', 'Codex model ID');
  });
  const modelSetting = new Setting(container).setName('Reasoning effort')
    .setDesc('Save to use this model and effort for new Codex chats.')
    .addDropdown(dropdown => {
      levels = dropdown;
      dropdown.onChange(value => { effort = value; });
    });
  fillModels();
  if (!Platform.isDesktopApp) void refresh();
  modelSetting.addButton(button => {
    button.setButtonText('Save model').onClick(async () => {
      if (!await waitForModel(++action)) return;
      void plugin.mutateSettings(current => {
        configureMobileCodex(current, model, effort);
      }).then(() => {
        enableToggle?.setValue(true);
        refreshProviders();
        new Notice('Codex model saved.');
      }).catch(error => {
        new Notice(error instanceof Error ? error.message : 'Could not save Codex settings.');
      });
    });
  });

  new Setting(container)
    .setName('Enable Codex')
    .setDesc('Enables Codex for this device. The Mac filesystem is read-only during mobile sessions.')
    .addToggle(toggle => {
      enableToggle = toggle;
      toggle.setValue(codexEnabled).onChange(async enabled => {
        const request = ++action;
        if (enabled) {
          if (!await waitForModel(request)) return;
          if (!model.trim()) {
            toggle.setValue(false);
            new Notice('Enter a Codex model ID or choose a model discovered by Codex.');
            return;
          }
        }
        try {
          await plugin.mutateSettings(current => {
            if (enabled) {
              configureMobileCodex(current, model, effort);
            } else {
              const codexConfig = getCodexConfig(current);
              current.providerConfigs = {
                ...current.providerConfigs,
                codex: { ...codexConfig, enabled: false },
              };
              ProviderSettingsCoordinator.normalizeProviderSelection(current);
              ProviderSettingsCoordinator.projectProviderState(
                current,
                ProviderRegistry.resolveSettingsProviderId(current),
              );
            }
          });
          refreshProviders();
        } catch (error) {
          toggle.setValue(getCodexConfig(plugin.settings).enabled === true);
          new Notice(error instanceof Error ? error.message : 'Could not save Codex settings.');
        }
      });
    });

  if (!Platform.isDesktopApp) {
    new Setting(container)
      .setName('Codex editing target')
      .setDesc('This Obsidian vault only. Review changes here before saving. Use a separate Mac Codex workspace for code.');
    new Setting(container)
      .setName('Enable Claude')
      .setDesc('Show Claude in new chats. Turn off for Codex only. Existing chats keep their provider.')
      .addToggle(toggle => {
        claudeToggle = toggle;
        toggle.setValue(ProviderRegistry.isEnabled('claude', plugin.settings)).onChange(async enabled => {
          try {
            await plugin.mutateSettings(current => {
              ProviderRegistry.setEnabled('claude', current, enabled);
              if (!enabled) {
                current.settingsProvider = 'codex';
                ProviderSettingsCoordinator.projectProviderState(current, 'codex');
              }
            });
            refreshProviders();
          } catch (error) {
            toggle.setValue(ProviderRegistry.isEnabled('claude', plugin.settings));
            new Notice(error instanceof Error ? error.message : 'Could not update Claude.');
          }
        });
      });
  }
}
