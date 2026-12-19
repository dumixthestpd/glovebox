/** @jest-environment jsdom */
import { ConversationController, type ConversationControllerDeps } from '@/features/chat/controllers/ConversationController';

function startRename() {
  const renameConversation = jest.fn().mockResolvedValue(undefined);
  const controller = new ConversationController({ plugin: { renameConversation } } as unknown as ConversationControllerDeps);
  const item = document.createElement('div');
  const menu = document.createElement('div');
  menu.className = 'pocket-codex-history-menu';
  menu.append(item);
  document.body.replaceChildren(menu);
  item.innerHTML = '<div class="pocket-codex-history-item-title">Original</div>';
  Object.assign(item, { createEl: (tag: string) => item.appendChild(document.createElement(tag)) });
  const rerender = jest.fn();
  const open = () => Reflect.get(controller, 'showRenameInput').call(controller, item, 'id', 'Original', rerender);
  open();
  const input = item.querySelector('input')!;
  input.value = ' Updated ';
  const key = (key: string, isComposing = false) =>
    input.dispatchEvent(new KeyboardEvent('keydown', { key, isComposing, cancelable: true }));
  return { open, item, input, key, renameConversation, rerender };
}

test('Enter exits immediately, saves once and refreshes the originating list', async () => {
  const { item, input, key, renameConversation, rerender } = startRename();
  key('Enter', true);
  expect(input.isConnected).toBe(true);
  key('Enter');
  input.dispatchEvent(new Event('blur'));
  expect(item.querySelector('input')).toBeNull();
  expect(item.textContent).toBe('Updated');
  await Promise.resolve();
  expect(renameConversation).toHaveBeenCalledTimes(1);
  expect(renameConversation).toHaveBeenCalledWith('id', 'Updated');
  expect(rerender).toHaveBeenCalled();
});

test('Escape restores the title without saving', () => {
  const { item, key, renameConversation } = startRename();
  key('Escape');
  expect(item.textContent).toBe('Original');
  expect(renameConversation).not.toHaveBeenCalled();
});

test('blur restores the previous title if persistence fails', async () => {
  const { item, input, renameConversation } = startRename();
  renameConversation.mockRejectedValueOnce(new Error('offline'));
  input.blur();
  await Promise.resolve();
  expect(item.textContent).toBe('Original');
});

test('a second edit waits until the first save settles', async () => {
  const { item, key, open } = startRename();
  key('Enter');
  open();
  expect(item.querySelector('input')).toBeNull();
  await Promise.resolve();
  open();
  expect(item.querySelector('input')).not.toBeNull();
});

test('the visible Done button closes the mobile rename row', () => {
  const { item, renameConversation } = startRename();
  expect(item.parentElement?.classList.contains('is-renaming')).toBe(true);
  item.querySelector('button')!.click();
  expect(item.parentElement?.classList.contains('is-renaming')).toBe(false);
  expect(item.querySelector('button')).toBeNull();
  expect(renameConversation).toHaveBeenCalledWith('id', 'Updated');
});

test('Android may deliver only keyup for Escape', () => {
  const { item, input, renameConversation } = startRename();
  input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape' }));
  expect(item.textContent).toBe('Original');
  expect(renameConversation).not.toHaveBeenCalled();
});
