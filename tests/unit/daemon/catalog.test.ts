import { DEFAULT_POCKET_CODEX_SETTINGS } from '@/app/settings/defaultSettings';

import { getCodexCatalog } from '../../../daemon/src/catalog';

describe('Codex daemon catalog projection', () => {
  it('returns supported model and effort metadata while omitting provider secrets', async () => {
    const settings = structuredClone(DEFAULT_POCKET_CODEX_SETTINGS);
    settings.providerConfigs.codex = {
      ...settings.providerConfigs.codex,
      apiKey: 'must-not-leak',
      discoveredModels: [{
        model: 'gpt-test',
        displayName: 'GPT test',
        description: 'Test model',
        supportedReasoningEfforts: [
          { value: 'low', description: 'Fast' },
          { value: 'high', description: 'Deep' },
        ],
        defaultReasoningEffort: 'high',
        serviceTiers: [],
        defaultServiceTier: null,
        inputModalities: ['text'],
        isDefault: true,
        apiKey: 'nested-must-not-leak',
      }],
    };

    const result = await getCodexCatalog(settings);
    const empty = structuredClone(DEFAULT_POCKET_CODEX_SETTINGS);
    await expect(getCodexCatalog(empty, async () => ({
      kind: 'completed', models: result.models,
    }))).resolves.toEqual(result);
    await expect(getCodexCatalog(settings, async () => ({
      kind: 'completed', models: [], diagnostics: 'private path',
    }))).rejects.toThrow('Codex model list unavailable');

    expect(result).toEqual({ models: [{
      model: 'gpt-test',
      displayName: 'GPT test',
      description: 'Test model',
      supportedReasoningEfforts: [
        { value: 'low', description: 'Fast' },
        { value: 'high', description: 'Deep' },
      ],
      defaultReasoningEffort: 'high',
      serviceTiers: [],
      defaultServiceTier: null,
      inputModalities: ['text'],
      isDefault: true,
    }] });
    expect(JSON.stringify(result)).not.toContain('must-not-leak');
  });
});
