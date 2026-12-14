import { Notice, Setting } from 'obsidian';

import type { FeatureHost } from '../FeatureHost';
import { configureMobileCodex } from './MobileCodexSettings';

const path = 'PocketCodexModel.json';

function validate(model: unknown): string {
  if (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/.test(model)) {
    throw new Error('Save a valid model ID first.');
  }
  return model;
}

export function encodePreferences(model: string): string {
  return JSON.stringify({ schema: 1, model: validate(model) }, null, 2) + '\n';
}

export function readModel(raw: string): string {
  const data = JSON.parse(raw) as { schema?: unknown; model?: unknown } | null;
  if (data?.schema !== 1 || Object.keys(data).length !== 2) {
    throw new Error('Unrecognized model preference file.');
  }
  return validate(data.model);
}

export function renderReviewPreferences(container: HTMLElement, plugin: FeatureHost): void {
  const adapter = plugin.app.vault.adapter;
  const notify = (err: unknown) => new Notice(err instanceof Error ? err.message : 'Model preference failed.');
  new Setting(container)
    .setName('Portable model preference')
    .setDesc('Share only the saved model ID through PocketCodexModel.json at the vault root. Connection details stay on this device.')
    .addButton(button => button.setButtonText('Export').onClick(async () => {
      try {
        const raw = encodePreferences((plugin.settings.savedProviderModel?.codex ?? '').replace(/^openai-codex\//, ''));
        if (await adapter.exists(path)) readModel(await adapter.read(path));
        await adapter.write(path, raw);
        new Notice('Model exported. Sync the vault on both devices.');
      } catch (error) { notify(error); }
    }))
    .addButton(button => button.setButtonText('Import').onClick(async () => {
      try {
        const model = readModel(await adapter.read(path));
        await plugin.mutateSettings(settings => configureMobileCodex(settings, model));
        plugin.getAllViews().forEach(view => view.refreshModelSelector());
        new Notice('Model imported. Start a new chat with ' + model + '.');
      } catch (error) { notify(error); }
    }));
}
