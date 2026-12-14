import type * as Obsidian from 'obsidian';
import { App, Platform, type Plugin } from 'obsidian';

import { DEFAULT_POCKET_CODEX_SETTINGS } from '@/app/settings/defaultSettings';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { FeatureHost } from '@/features/FeatureHost';
import { PocketCodexSettingTab } from '@/features/settings/PocketCodexSettings';
import { registerRemoteProviders } from '@/remote/registration';

const mockLabels: string[] = [];
const mockToggles = new Map<string, (value: boolean) => Promise<void>>();
const mockButtons = new Map<string, () => void>();

jest.mock('obsidian', () => ({
  ...jest.requireActual<typeof Obsidian>('obsidian'),
  Setting: class {
    setName(name: string) { mockLabels.push(name); return this; }
    setHeading() { return this; }
    setDesc() { return this; }
    addDropdown(cb: (field: unknown) => void) {
      cb({ selectEl: { empty: jest.fn() }, addOption() { return this; },
        setValue() { return this; }, onChange() { return this; } });
      return this;
    }
    addText(cb: (field: unknown) => void) {
      cb({ inputEl: { setAttr: jest.fn() }, setPlaceholder() { return this; },
        setValue() { return this; }, onChange() { return this; } });
      return this;
    }
    addButton(cb: (field: unknown) => void) {
      let label = '';
      cb({ setButtonText(text: string) { label = text; return this; },
        onClick(handler: () => void) { mockButtons.set(label, handler); } });
      return this;
    }
    addToggle(cb: (field: unknown) => void) {
      const label = mockLabels[mockLabels.length - 1];
      cb({ setValue() { return this; }, onChange(handler: (value: boolean) => Promise<void>) {
        mockToggles.set(label, handler);
        return this;
      } });
      return this;
    }
  },
}));

describe('Remote settings entry points', () => {
  const platform = { ...Platform };
  beforeAll(() => registerRemoteProviders({} as Parameters<typeof registerRemoteProviders>[0]));
  afterEach(() => {
    Object.assign(Platform, platform);
    mockLabels.length = 0;
    mockButtons.clear();
    mockToggles.clear();
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  function display() {
    const app = new App();
    const host = { app } as Plugin & FeatureHost;
    Object.assign(host, { settings: structuredClone(DEFAULT_POCKET_CODEX_SETTINGS) });
    const tab = new PocketCodexSettingTab(app, host);
    const labels: string[] = [];
    const actions = new Map<string, () => void>();
    function element(options?: { text?: string }) {
      const name = options?.text ?? '';
      labels.push(name);
      return {
        empty() {}, addClass() {}, toggleClass() {},
        createEl: (_tag: string, opts: { text?: string }) => element(opts),
        createDiv: element,
        click: () => actions.get(name)?.(),
        addEventListener: (_type: string, callback: () => void) => actions.set(name, callback),
      };
    }
    tab.containerEl = element() as unknown as HTMLElement;
    Object.assign(tab, { renderGeneralTab: jest.fn() });
    tab.display();
    return { labels, actions, host };
  }

  it.each([true, false])('opens Codex on a remote host with isMobile=%s', mobile => {
    Object.assign(Platform, { isDesktopApp: false, isMobile: mobile });
    const { actions } = display();
    actions.get('Codex')!();
    expect(mockLabels).toContain('Codex model ID');
    expect(mockLabels).toContain('Reasoning effort');
    expect(mockLabels).toContain('Enable Claude');
    expect(mockButtons.has('Refresh models')).toBe(true);
    expect(mockButtons.has('Save model')).toBe(true);
  });

  it('switches an open blank Claude sidebar to the saved Codex model and preserves bound chats', async () => {
    Object.assign(Platform, { isDesktopApp: false });
    const { actions, host } = display();
    host.settings.savedProviderModel.codex = 'gpt-test';
    const blank = { lifecycleState: 'blank', draftModel: 'sonnet', state: {} };
    const bound = { lifecycleState: 'bound', conversationId: 'previous', draftModel: null };
    const view = { getActiveTab: () => blank, refreshModelSelector: jest.fn() };
    Object.assign(host, {
      getView: () => view,
      getAllViews: () => [view, { ...view, getActiveTab: () => bound }],
      mutateSettings: async (apply: (settings: typeof host.settings) => void) => apply(host.settings),
    });
    actions.get('Claude')!();
    await mockToggles.get('Enable Codex')!(true);
    expect(blank.draftModel).toBe('gpt-test');
    expect(ProviderRegistry.resolveProviderForModel(blank.draftModel, host.settings)).toBe('codex');
    expect(bound.draftModel).toBeNull();
    expect(view.refreshModelSelector).toHaveBeenCalled();
    expect(ProviderRegistry.isEnabled('claude', host.settings)).toBe(false);
    await mockToggles.get('Enable Claude')!(true);
    expect(ProviderRegistry.isEnabled('claude', host.settings)).toBe(true);
    await mockToggles.get('Enable Claude')!(false);
    expect(ProviderRegistry.isEnabled('claude', host.settings)).toBe(false);
  });

  it('provides a reliable direct entry from General', () => {
    Object.assign(Platform, { isDesktopApp: false });
    const { actions, labels } = display();
    expect(labels.some(label => label.includes('Mobile Review'))).toBe(true);
    actions.get('Configure Codex')!();
    expect(mockLabels).toContain('Codex model ID');
    expect(mockLabels).toContain('Reasoning effort');
    expect(mockLabels).toContain('Enable Claude');
    expect(mockButtons.has('Refresh models')).toBe(true);
    expect(mockButtons.has('Save model')).toBe(true);
  });

  it.each([true, false])('falls back when the desktop renderer cannot load (throws %s)', async fail => {
    Object.assign(Platform, { isDesktopApp: true, isMobile: false });
    jest.spyOn(ProviderWorkspaceRegistry, 'ensureInitialized').mockImplementation(async () => {
      if (fail) throw new Error('Unavailable');
    });
    jest.spyOn(ProviderWorkspaceRegistry, 'prepareSettings').mockResolvedValue(undefined);
    jest.spyOn(ProviderWorkspaceRegistry, 'getSettingsTabRenderer').mockReturnValue(null);
    const { actions } = display();
    actions.get('Codex')!();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mockLabels).toContain('Codex model ID');
    expect(mockLabels).toContain('Reasoning effort');
    expect(mockLabels).not.toContain('Enable Claude');
    expect(mockButtons.has('Refresh models')).toBe(true);
    expect(mockButtons.has('Save model')).toBe(true);
  });
});
