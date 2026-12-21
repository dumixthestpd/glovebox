import type { ReviewFocus } from '../utils/reviewQuote';

export type FeedbackInput = {key:string;chat:string;comment:string;context:string};
export type FeedbackRecord = FeedbackInput & {created:number;state:'queued'|'processing'|'attention'};
export type FeedbackSummary = Omit<FeedbackRecord,'context'>;

export type PendingSummary = {
  feedback?:FeedbackSummary;
  id: string;
  vaultGrant?:string;
  action: string;
  path: string;
  created: number;
  uncertain: boolean;
  batch: boolean;
  revisionGroup?:string;
  sourceDigest?:string;
  heading?:string;
};

export type PendingItem = { feedback?:FeedbackRecord; vaultGrant?:string; payload: Record<string, unknown>; digest?: string; uncertain: boolean };
export const deferReviewKey = 'glovebox.defer-reviews';

export function revisionContext(path:string, item:PendingItem, draft?:string, focus?:ReviewFocus) {
  const {action,before,destination,keep,filename,folder,base64} = item.payload;
  let attachment: string | undefined;
  if (typeof base64 === 'string') {
    attachment = 'Attachment bytes omitted. Ask for missing source material before rebuilding the file.';
    if (/\.(md|txt|csv|json|tex|svg|yaml|yml|canvas|base)$/i.test(path) && base64.length <= 80000) {
      const bytes = Uint8Array.from(atob(base64), c=>c.charCodeAt(0));
      draft = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
      attachment = undefined;
    }
  }
  return JSON.stringify({path,action,before,draft,destination,keep,filename,folder,attachment,focus});
}
