export function insertTranscript(input: HTMLTextAreaElement, text: string) {
  input.setRangeText(text.trim(), input.selectionStart, input.selectionEnd, 'end');
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
