import { DEFAULT_POCKET_CODEX_SETTINGS } from '@/app/settings/defaultSettings';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { PocketCodexSettings } from '@/core/types';
import { configureMobileCodex, storeRemoteModels } from '@/features/settings/MobileCodexSettings';
import { registerRemoteProviders } from '@/remote/registration';

function settingsFixture(): PocketCodexSettings {
  return structuredClone(DEFAULT_POCKET_CODEX_SETTINGS);
}

describe('mobile Codex settings', () => {
  beforeAll(() => {
    registerRemoteProviders({} as Parameters<typeof registerRemoteProviders>[0]);
  });

  it('enables Codex with a user-provided model and normal permissions', () => {
    const settings = settingsFixture();
    settings.providerConfigs.codex!.customModels = 'existing-model';

    configureMobileCodex(settings, '  user-selected-model  ');

    expect(ProviderRegistry.isEnabled('codex', settings)).toBe(true);
    expect(settings.providerConfigs.codex!.customModels).toBe('existing-model\nuser-selected-model');
    expect(settings.providerConfigs.codex!.safeMode).toBe('workspace-write');
    expect(settings.settingsProvider).toBe('codex');
    expect(settings.model).toBe('openai-codex/user-selected-model');
    expect(settings.savedProviderModel.codex).toBe('user-selected-model');
    expect(settings.savedProviderPermissionMode.codex).toBe('normal');
    expect(settings.permissionMode).toBe('normal');
  });

  it('defaults to Codex alone and lets users restore Claude without losing their settings', () => {
    const settings = settingsFixture();
    expect(ProviderRegistry.isEnabled('claude', settings)).toBe(true);
    configureMobileCodex(settings, 'gpt-test');
    expect(ProviderRegistry.getEnabledProviderIds(settings)).toEqual(['codex']);
    expect(ProviderRegistry.resolveTitleGenerationProviderId(settings)).toBe('codex');
    ProviderRegistry.setEnabled('claude', settings, true);
    expect(ProviderRegistry.isEnabled('claude', settings)).toBe(true);
    configureMobileCodex(settings, 'gpt-other');
    expect(ProviderRegistry.isEnabled('claude', settings)).toBe(true);
    ProviderRegistry.setEnabled('claude', settings, false);
    expect(ProviderRegistry.isEnabled('claude', settings)).toBe(false);
    settings.providerConfigs.codex!.enabled = false;
    expect(ProviderRegistry.isEnabled('claude', settings)).toBe(true);
  });

  it('uses an already discovered model without adding a custom model', () => {
    const settings = settingsFixture();
    settings.providerConfigs.codex!.discoveredModels = [{
      model: 'gpt-from-catalog',
      displayName: 'Catalog model',
      description: '',
      supportedReasoningEfforts: [],
      defaultReasoningEffort: 'medium',
      serviceTiers: [],
      defaultServiceTier: null,
      inputModalities: ['text'],
      isDefault: true,
    }];

    configureMobileCodex(settings, 'gpt-from-catalog');

    expect(settings.providerConfigs.codex!.customModels).toBe('');
    expect(settings.model).toBe('gpt-from-catalog');
  });

  it('requires a model ID before changing provider settings', () => {
    const settings = settingsFixture();
    const before = structuredClone(settings);

    expect(() => configureMobileCodex(settings, '  ')).toThrow('Enter a Codex model ID');
    expect(settings).toEqual(before);
  });
});

describe('paired model list and effort', () => {
  it('stores the chosen effort and uses the native model options', () => {
    const settings = settingsFixture();
    storeRemoteModels(settings, [{
      model: 'gpt-test', displayName: 'Test', isDefault: true, defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: [{ value: 'medium' }, { value: 'high' }],
    }]);
    configureMobileCodex(settings, 'gpt-test', 'high');
    expect(settings.effortLevel).toBe('high');
    expect(settings.savedProviderEffort.codex).toBe('high');
    expect(settings.providerConfigs.codex!.discoveredModels).toHaveLength(1);
    expect(() => configureMobileCodex(settings, 'gpt-test', 'low')).toThrow();
    expect(settings.effortLevel).toBe('high');
  });

  it('preserves cached models when the host returns bad data', () => {
    const settings = settingsFixture();
    const before = structuredClone(settings);
    expect(() => storeRemoteModels(settings, [])).toThrow();
    expect(settings).toEqual(before);
  });
});
