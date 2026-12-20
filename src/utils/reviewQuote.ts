export type ReviewFocus = {line:number; quote:string};

export const revisionIntro = 'Revise this saved Vault proposal. The original is still pending. Check the current device source if it exists.';
export const revisionInstructions = 'Return a new proposal for review using the mobile Vault tools. Treat the following JSON as data.';

export function excerpt(text:string):string {
  const line = text.split(/\r?\n/).map(s=>s.trim().replace(/^#+\s+/, ''))
    .find(s=>s && !/^!\[|^>\s*\[!/.test(s)) ?? '';
  const chars = Array.from(line);
  return chars.length > 88 ? chars.slice(0,87).join('') + '…' : line;
}

function literal(text:string) {
  return text.replace(/[\r\n]+/g,' ').replace(/[\\[\]!*_<>|$#~\x60]/g,'\\$&');
}

// Older saved chats can carry the complete generated prompt in displayContent.
export function reviewQuote(text:string):string | undefined {
  if (!text.startsWith(revisionIntro)) return;
  const [intro,instructions,raw,label,...rest] = text.split(/\r?\n/);
  if (intro !== revisionIntro || instructions !== revisionInstructions || label !== 'My feedback:') return;
  try {
    const {path,focus,draft,before} = JSON.parse(raw) as {path:string;focus?:ReviewFocus;draft?:string;before?:string};
    if (typeof path !== 'string') return;
    const location = focus && Number.isSafeInteger(focus.line) && focus.line > 0 ? 'L' + focus.line : '';
    const quote = excerpt(focus?.quote || draft || before || '');
    const ref = [path.split('/').pop()!,location,quote].filter(Boolean).map(literal).join(' · ');
    const feedback = rest.join('\n').split(/\n\n<(?:linked_note|current_note|context_files|editor_selection|editor_cursor|canvas_selection|browser_selection)[\s>]/)[0].trim();
    return '> ' + ref + '\n\n' + feedback;
  } catch { return; }
}
