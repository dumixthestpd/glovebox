import { type AccessAction, accessDeadline, describeAction } from './AccessActions';

type Session = Extract<AccessAction, {kind:'session'}>;

export function timingControls(root: HTMLElement, action: Session, details: HTMLElement) {
  const initial = action.timing ?? {scope:'chat', minutes:15};
  const row = root.createDiv({ cls: 'glovebox-access-time' });
  const scope = row.createEl('select', { attr: { 'aria-label':'Access scope' } });
  scope.createEl('option', { value:'chat', text:'This chat' });
  scope.createEl('option', { value:'turn', text:'One background turn' });
  scope.value = initial.scope;
  scope.disabled = !!action.renew;
  const kind = row.createEl('select', { attr: { 'aria-label':'Time limit' } });
  kind.createEl('option', { value:'minutes', text:'Minutes' });
  kind.createEl('option', { value:'until', text:'End at local time' });
  kind.createEl('option', { value:'none', text:'No timer' });
  kind.value = initial.until ? 'until' : initial.minutes === 0 ? 'none' : 'minutes';
  const duration = row.createEl('input', {attr:{type:'number', min:'0', step:'1', inputmode:'numeric',
    'aria-label':'Minutes (0 means no timer)'}});
  duration.value = String(initial.minutes || 15);
  const end = row.createEl('input', {attr:{type:'datetime-local','aria-label':'Local end time'}});
  row.createEl("small", {text:"0 minutes means no timer."});
  const date = new Date(initial.until ?? Date.now() + 3600000);
  end.value = new Date(date.getTime() - date.getTimezoneOffset()*60000).toISOString().slice(0,16);
  const update = () => {
    end.hidden = kind.value !== 'until';
    duration.hidden = kind.value !== 'minutes';
    const selected = scope.value === 'turn' ? 'turn' : 'chat';
    action.timing = kind.value === 'until'
      ? {scope:selected, until:new Date(end.value).getTime()}
      : {scope:selected, minutes:kind.value === 'none' ? 0 : duration.valueAsNumber};
    try {
      accessDeadline(action.timing);
      details.setText(describeAction(action));
      return true;
    } catch (error) {
      details.setText((error as Error).message);
      return false;
    }
  };
  scope.onchange = kind.onchange = end.oninput = duration.oninput = update;
  update();
  return update;
}
