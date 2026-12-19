import { PocketCodexSettingsStorage } from '@/app/settings/PocketCodexSettingsStorage';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { VaultFileAdapter } from '@/core/storage/VaultFileAdapter';
import type { Conversation } from '@/core/types';
import { getRemoteClient, registerRemoteProviders } from '@/remote/registration';

describe('remote provider registration settings storage', () => {
  const adapter = {
    exists: jest.fn(),
    read: jest.fn(),
    write: jest.fn(),
    delete: jest.fn(),
  } as unknown as jest.Mocked<VaultFileAdapter>;

  const getAllViews = jest.fn((): unknown[] => []);
  let reconnect: (() => void) | null = null;
  beforeAll(() => {
    const hook = jest.spyOn(getRemoteClient(), 'setReconnectedHook');
    registerRemoteProviders({ app: { vault: { getName: () => 'Test' } }, getAllViews } as never);
    reconnect = hook.mock.calls[0]?.[0] ?? null;
    hook.mockRestore();
  });

  it('keeps a disconnected or empty remote transcript retryable and restores its messages', async () => {
    const service = ProviderRegistry.getConversationHistoryService('codex');
    const chat: Conversation = {
      id: 'old', providerId: 'codex', title: 'Old', createdAt: 1, updatedAt: 1,
      sessionId: 'existing', messages: [],
    };
    const rpc = jest.spyOn(getRemoteClient(), 'rpc')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ messages: [] })
      .mockResolvedValueOnce({ messages: [{ role: 'user', content: 'Question' }] });
    try {
      const load = () => service.hydrateConversationHistory(chat, null);
      await expect(load()).rejects.toThrow('Mac');
      await expect(load()).rejects.toThrow('Vault');
      expect(chat.messages).toHaveLength(0);
      await load();
      expect(chat.messages[0].content).toBe('Question');
      await load();
      expect(rpc).toHaveBeenCalledTimes(3);
      expect(rpc).toHaveBeenCalledWith('history.hydrate', expect.objectContaining({ vaultName: 'Test' }));
    } finally { rpc.mockRestore(); }
  });

  it('retries only a failed empty active chat on reconnect', () => {
    const switchToTab = jest.fn().mockResolvedValue(undefined);
    const tab = { id: 'tab', conversationId: 'old', hydrationState: 'failed',
      state: { messages: [] as unknown[], isStreaming: false } };
    getAllViews.mockReturnValue([{ getTabManager: () => ({ getActiveTab: () => tab, switchToTab }) }]);
    expect(reconnect).toBeDefined();
    reconnect?.();
    tab.state.isStreaming = true;
    reconnect?.();
    tab.state.isStreaming = false;
    tab.state.messages.push({});
    reconnect?.();
    tab.state.messages = [];
    tab.hydrationState = 'ready';
    reconnect?.();
    expect(switchToTab).toHaveBeenCalledTimes(1);
    expect(switchToTab).toHaveBeenCalledWith('tab');
  });

  beforeEach(() => {
    jest.clearAllMocks();
    adapter.exists.mockImplementation(async (path: string) => (
      path === '.claudian/pocket-codex-settings.json'
    ));
    adapter.read.mockResolvedValue(JSON.stringify({ userName: 'Mobile user' }));
    adapter.write.mockResolvedValue(undefined);
    adapter.delete.mockResolvedValue(undefined);
  });

  it('does not request a model title when a synced Vault still names Haiku', async () => {
    const rpc = jest.spyOn(getRemoteClient(), 'rpc').mockRejectedValue(new Error('unexpected RPC'));
    try {
      const service = ProviderRegistry.createTitleGenerationService({
        settings: { enableAutoTitleGeneration: true, titleGenerationModel: 'haiku' },
      } as never, 'codex');
      const done = jest.fn();
      await service.generateTitle('a', 'Local title', done);
      expect(done).toHaveBeenCalledWith('a', { success: true, title: 'Local title' });
      expect(rpc).not.toHaveBeenCalled();
    } finally {
      rpc.mockRestore();
    }
  });

  it('loads an existing settings file without requiring desktop normalization', async () => {
    const storage = new PocketCodexSettingsStorage(adapter);

    await expect(storage.load()).resolves.toMatchObject({ userName: 'Mobile user' });
  });

  it('persists settings without requiring desktop normalization', async () => {
    const storage = new PocketCodexSettingsStorage(adapter);
    const settings = await storage.load();

    await expect(storage.save({ ...settings, userName: 'Updated mobile user' })).resolves.toBeUndefined();

    expect(adapter.write).toHaveBeenCalledWith(
      '.claudian/pocket-codex-settings.json',
      expect.stringContaining('Updated mobile user'),
    );
  });
});
