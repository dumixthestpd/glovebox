// MIT, Niko Kampel. See LICENSE and README.md in this directory.
import { diffWordsWithSpace } from 'diff';

export interface FinePart {
  kind: "equal" | "insert" | "delete";
  text: string;
}

export function fineDiff(baseText: string, currentText: string): FinePart[] {
  if (!baseText) return currentText ? [{ kind: "insert", text: currentText }] : [];
  if (!currentText) return [{ kind: "delete", text: baseText }];
  const parts = baseText.length + currentText.length <= 32000
    ? diffWordsWithSpace(baseText, currentText, { maxEditLength: 256, timeout: 20 })
    : undefined;
  if (!parts || parts.length > 512) {
    return [{ kind: "delete", text: baseText }, { kind: "insert", text: currentText }];
  }
  return coalesce(
    parts.map((p) => ({
      kind: p.added ? "insert" : p.removed ? "delete" : "equal",
      text: p.value,
    }))
  );
}

/**
 * Join edits separated only by spaces into one delete + insert pair, so a
 * rewrite reads "~~Nobody has finished~~ Several members found" instead of
 * alternating word by word. Blank lines still separate runs.
 */
function coalesce(parts: FinePart[]): FinePart[] {
  const out: FinePart[] = [];
  let del = "";
  let ins = "";
  let gap: string | null = null;
  const flush = () => {
    if (del) out.push({ kind: "delete", text: del });
    if (ins) out.push({ kind: "insert", text: ins });
    del = ins = "";
    if (gap !== null) out.push({ kind: "equal", text: gap });
    gap = null;
  };
  for (const p of parts) {
    if (p.kind === "equal") {
      const joinable = (del || ins) && gap === null && !p.text.trim() && !/\n\s*\n/.test(p.text);
      if (joinable) gap = p.text;
      else {
        flush();
        out.push(p);
      }
      continue;
    }
    if (gap !== null) {
      // Join only a run that ends up with both a deletion and an insertion;
      // the unchanged spacing then belongs to both sides.
      const hasDel = !!del || p.kind === "delete";
      const hasIns = !!ins || p.kind === "insert";
      if (hasDel && hasIns) {
        del += gap;
        ins += gap;
        gap = null;
      } else flush();
    }
    if (p.kind === "delete") del += p.text;
    else ins += p.text;
  }
  flush();
  return out;
}
