import { getCodexProviderSettings } from '../../src/providers/codex/settings';
import { normalizeCodexDiscoveredModels } from '../../src/providers/codex/models';
import type { PocketCodexSettings } from '../../src/core/types';

export interface CodexCatalogResult {
  models: ReturnType<typeof normalizeCodexDiscoveredModels>;
}

/** Return only the normalized public model catalog, never provider configuration. */
export async function getCodexCatalog(
  settings: PocketCodexSettings,
  refresh?: () => Promise<import('../../src/providers/codex/runtime/CodexModelDiscoveryService').CodexModelDiscoveryResult>,
): Promise<CodexCatalogResult> {
  if (refresh) {
    const result = await refresh();
    if (result.kind !== 'completed' || !result.models.length) {
      throw new Error('Codex model list unavailable');
    }
    return { models: normalizeCodexDiscoveredModels(result.models).slice(0, 100) };
  }
  const models = normalizeCodexDiscoveredModels(
    getCodexProviderSettings(settings as unknown as Record<string, unknown>).discoveredModels,
  );
  return { models: models.slice(0, 100) };
}
