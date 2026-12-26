export type TranscriptPosition = { value: string; end: number };

export function transcriptPosition(input: HTMLTextAreaElement): TranscriptPosition {
  return { value: input.value, end: input.selectionEnd };
}

export function insertTranscript(input: HTMLTextAreaElement, text: string, position = transcriptPosition(input)) {
  const unchanged = input.value === position.value;
  const end = unchanged ? position.end : input.value.length;
  const transcript = text.trim();
  let separator = '';
  if (!unchanged && input.value && !input.value.endsWith('\n')) separator = '\n';
  else if (unchanged && end === input.value.length && /[a-z0-9.,!?:;)]$/i.test(input.value)
    && /^[a-z0-9]/i.test(transcript)) separator = ' ';
  input.setRangeText(separator + transcript, end, end, 'end');
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

export function prepareForAuthorization() {
  if (typeof document !== 'undefined') {
    document.dispatchEvent(new Event('glovebox-before-authorization'));
  }
}
