import type { App, Workspace, WorkspaceLeaf } from 'obsidian';
import { Notice, Platform } from 'obsidian';

import { VIEW_TYPE_POCKET_CODEX } from '../../../core/types';
import { CHAT_VIEW_PLACEMENTS, type ChatViewPlacement } from '../../../core/types/settings';
import { revealWorkspaceLeaf } from '../../../utils/obsidianCompat';
import type { FeatureHost } from '../../FeatureHost';

const localKey = 'glovebox.chatPlacement';

export function chatPlacement(plugin: FeatureHost): ChatViewPlacement {
  const saved = plugin.settings.chatViewPlacement;
  if (!Platform.isMobile) return saved;
  const { app } = plugin;
  const local: unknown = typeof app.loadLocalStorage === 'function'
    ? app.loadLocalStorage(localKey)
    : window.localStorage?.getItem(localKey + '.' + app.vault.getName?.());
  return CHAT_VIEW_PLACEMENTS.find(value => value === local)
    ?? (saved === 'right-sidebar' ? 'main-tab' : saved);
}

export async function chooseChatPlacement(plugin: FeatureHost, value: ChatViewPlacement, open = false) {
  if (Platform.isMobile) {
    const { app } = plugin;
    if (typeof app.saveLocalStorage === 'function') app.saveLocalStorage(localKey, value);
    else window.localStorage.setItem(localKey + '.' + app.vault.getName(), value);
  } else {
    await plugin.mutateSettings(settings => { settings.chatViewPlacement = value; });
  }
  if (open || plugin.app.workspace.getLeavesOfType(VIEW_TYPE_POCKET_CODEX).length) {
    await openChat(plugin.app, value, true);
  }
}

function destination(ws: Workspace, placement: ChatViewPlacement) {
  switch (placement) {
    case 'main-tab': return ws.getLeaf('tab');
    case 'main-split-right': return ws.getLeaf('split', 'vertical');
    case 'left-sidebar': return ws.getLeftLeaf(false);
    case 'right-sidebar': return ws.getRightLeaf(false);
  }
}

// Obsidian has no public move-to-tab API. Keep this compatibility boundary small.
// Closing and recreating a live view would dispose its runtime and unsent draft.
interface LeafParent {
  children: WorkspaceLeaf[];
  insertChild(index: number, leaf: WorkspaceLeaf): void;
  removeChild(leaf: WorkspaceLeaf): void;
}

function moveChat(leaf: WorkspaceLeaf, slot: WorkspaceLeaf): boolean {
  if (slot === leaf) return true;
  if (slot.view.getViewType() !== 'empty') return false;
  const from = leaf.parent as unknown as LeafParent;
  const to = slot.parent as unknown as LeafParent;
  try {
    if (from === to) return true;
    const index = to.children?.indexOf(slot) ?? -1;
    const origin = from.children?.indexOf(leaf) ?? -1;
    if (index < 0 || origin < 0 || !from.removeChild || !to.insertChild || !from.insertChild) return false;
    from.removeChild(leaf);
    try {
      to.insertChild(index, leaf);
    } catch {
      if (!to.children.includes(leaf)) from.insertChild(origin, leaf);
      return false;
    }
    return true;
  } finally {
    slot.detach();
  }
}

export async function openChat(app: App, placement: ChatViewPlacement, explicit = false) {
  const ws = app.workspace;
  const leaf = ws.getLeavesOfType(VIEW_TYPE_POCKET_CODEX)[0];
  const target = placement === 'right-sidebar' ? ws.rightSplit
    : placement === 'left-sidebar' ? ws.leftSplit : ws.rootSplit;
  const current = leaf?.getRoot?.();
  const main = placement === 'main-tab' || placement === 'main-split-right';
  if (Platform.isMobile) {
    if (placement !== 'right-sidebar') ws.rightSplit?.collapse();
    if (placement !== 'left-sidebar') ws.leftSplit?.collapse();
  }
  if (!leaf) {
    const slot = destination(ws, placement);
    if (!slot) return;
    await slot.setViewState({ type: VIEW_TYPE_POCKET_CODEX, active: true });
    await revealWorkspaceLeaf(ws, slot);
    return;
  }
  if (current && (explicit || Platform.isMobile) && (target !== current || (explicit && main))) {
    // Anchor the new tab in the note group when leaving a standalone chat split.
    let anchor: WorkspaceLeaf | undefined;
    if (main) {
      const path = ws.getActiveFile?.()?.path;
      ws.iterateRootLeaves?.(item => {
        if (item === leaf || (anchor && anchor === ws.activeLeaf)) return;
        if (!anchor || item === ws.activeLeaf || (path && item.getViewState().state?.file === path)) {
          anchor = item;
        }
      });
    }
    const alongside = anchor && anchor.parent !== leaf.parent;
    const inPlace = current === target && (placement === 'main-tab' ? !alongside : alongside);
    if (!inPlace) {
      if (anchor) ws.setActiveLeaf(anchor, { focus: false });
      const slot = destination(ws, placement);
      if (!slot || !moveChat(leaf, slot)) {
        new Notice('Could not move this chat. Close the Glovebox view and reopen it after saving your draft.');
      }
    }
  }
  await revealWorkspaceLeaf(ws, leaf);
}
