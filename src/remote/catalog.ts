import { normalizeCodexDiscoveredModels } from '../providers/codex/models';

export function readCatalog(raw: unknown) {
  const models = normalizeCodexDiscoveredModels(raw);
  if (!models.length) throw new Error('No usable models returned. Check Codex sign-in on the Mac.');
  return models;
}

let inFlight: Promise<ReturnType<typeof readCatalog>> | undefined;

export function fetchRemoteCatalog() {
  if (!inFlight) {
    inFlight = import('./registration').then(async ({ getRemoteClient }) => {
      const result = await getRemoteClient().rpc<{ models: unknown }>('codex.catalog', { refresh: true });
      return readCatalog(result.models);
    }).finally(() => { inFlight = undefined; });
  }
  return inFlight;
}
