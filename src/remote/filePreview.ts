import { loadPdfJs } from 'obsidian';

export function differenceSummary(before: Uint8Array, after: Uint8Array): string {
  let i = 0;
  while (i < before.length && before[i] === after[i]) i++;
  if (i === before.length && i === after.length) return 'Identical bytes';
  const hex = (data: Uint8Array) => Array.from(data.subarray(i, i + 12),
    byte => byte.toString(16).padStart(2, '0')).join(' ') || 'EOF';
  return 'First change at 0x' + i.toString(16) + ' · ' + hex(before) + ' → ' + hex(after);
}

interface PdfPage {
  getTextContent():Promise<{items:{str?:string;hasEOL?:boolean}[]}>;
  getViewport(options: { scale: number }): { width: number; height: number };
  render(options: { canvasContext: CanvasRenderingContext2D | null; viewport: object }): { promise: Promise<void> };
}

interface PdfJs {
  getDocument(options: { data: Uint8Array; isEvalSupported: boolean }): {
    promise: Promise<{ numPages: number; getPage(page: number): Promise<PdfPage> }>;
    destroy(): Promise<void>;
  };
}

export type PageView = {page:number;text:string;imageUrl?:string};

export async function inspectPages(bytes:Uint8Array,pages:number[]):Promise<PageView[]> {
  const views:PageView[] = [];
  if (typeof document === 'undefined') return views;
  const pdfjs = await loadPdfJs() as PdfJs;
  const task = pdfjs.getDocument({data:Uint8Array.from(bytes),isEvalSupported:false});
  try {
    const pdf = await task.promise;
    for (let i=0;i<pages.length;i++) {
      const sheet = await pdf.getPage(i+1);
      const content = await sheet.getTextContent().catch(()=>null);
      const text = content?.items.map(item=>(item.str ?? '')+(item.hasEOL ? '\n' : ' ')).join('').slice(0,4000) ?? '';
      const view:PageView = {page:pages[i],text};
      views.push(view);
      if (i>=4) continue;
      const canvas = createEl('canvas');
      try {
        const size = sheet.getViewport({scale:1});
        const viewport = sheet.getViewport({scale:1500/Math.max(size.width,size.height)});
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        await sheet.render({canvasContext:canvas.getContext('2d'),viewport}).promise;
        const url = canvas.toDataURL('image/jpeg',0.85);
        if (url.length <= 1000000) view.imageUrl = url;
      } catch { /* The exact PDF and extracted text remain available. */ }
      finally { canvas.width = canvas.height = 0; }
    }
    return views;
  } finally { await task.destroy().catch(()=>undefined); }
}

export function pdfPreview(content: HTMLElement, bytes: Uint8Array): () => void {
  const button = content.createEl('button', { text: 'Preview PDF' });
  const canvas = content.createEl('canvas', { cls: 'pocket-codex-attachment-preview' });
  canvas.hidden = true;
  let closed = false;
  let page = 1;
  let dispose: (() => void) | undefined;
  button.onclick = async () => {
    if (closed || button.disabled) return;
    button.disabled = true;
    try {
      const pdfjs = await loadPdfJs() as PdfJs;
      if (closed) return;
      const task = pdfjs.getDocument({ data: Uint8Array.from(bytes), isEvalSupported: false });
      dispose = () => { void task.destroy().catch(() => {}); };
      const pdf = await task.promise;
      if (closed) return;
      const sheet = await pdf.getPage(page);
      if (closed) return;
      const size = sheet.getViewport({ scale: 1 });
      const viewport = sheet.getViewport({ scale: 1100 / Math.max(size.width, size.height) });
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      await sheet.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      canvas.hidden = false;
      button.textContent = 'Page ' + page + ' of ' + pdf.numPages + (pdf.numPages > 1 ? ' · Next' : '');
      page = page % pdf.numPages + 1;
      button.disabled = pdf.numPages === 1;
    } catch {
      button.textContent = 'Preview unavailable';
    } finally {
      dispose?.();
      dispose = undefined;
    }
  };
  return () => { closed = true; dispose?.(); dispose = undefined; };
}
