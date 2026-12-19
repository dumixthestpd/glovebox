export type PendingSummary = {
  id: string;
  action: string;
  path: string;
  created: number;
  uncertain: boolean;
  batch: boolean;
};

export type PendingItem = { payload: Record<string, unknown>; digest?: string; uncertain: boolean };
export const deferReviewKey = 'glovebox.defer-reviews';
