import { diffWordsWithSpace } from 'diff';

function pane(parent:HTMLElement, title:string, detail:string) {
  const column = parent.createEl('section');
  column.createEl('strong',{text:title});
  column.createEl('small',{text:detail});
  return column.createEl('pre');
}

export function compareVersions(root:HTMLElement, current:string, draft:string, located:boolean) {
  const columns = root.createDiv({cls:'pocket-codex-versions'});
  const left = pane(columns, located ? 'Version 1 · Current note' : 'Original excerpt',
    located ? 'Keep this text and dismiss the draft.' : 'What the agent read earlier. Select the current passage in your note.');
  const right = pane(columns, 'Version 2 · Agent draft',
    located ? 'Replace only the selected passage.' : 'Check the location before replacing text.');
  const changes = current.length + draft.length <= 32000
    ? diffWordsWithSpace(current,draft,{timeout:25,maxEditLength:300}) : undefined;
  if (!changes || changes.length > 400) {
    left.textContent = current;
    right.textContent = draft;
  } else {
    for (const part of changes) {
      if (!part.added && !part.removed) {
        left.append(part.value);
        right.append(part.value);
      } else {
        (part.removed ? left : right).createEl('mark',{text:part.value});
      }
    }
  }
  if (!current) left.textContent = '(Empty)';
  if (!draft) right.textContent = 'Delete this passage';
}
