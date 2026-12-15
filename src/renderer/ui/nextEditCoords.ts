import type { TextChange } from '../../shared/nextEdit';

export function toBaseCoords(pred: { startOffset: number; endOffset: number; newText: string }, textAfter: string, changes: TextChange[]): TextChange | null {
  let delta = 0;
  for (const c of [...changes].sort((a, b) => a.startOffset - b.startOffset)) {
    const afterStart = c.startOffset + delta;
    const afterEnd = afterStart + c.newText.length;
    if (pred.endOffset <= afterStart) break;
    if (pred.startOffset < afterEnd) return null;
    delta += c.newText.length - c.oldText.length;
  }
  return { startOffset: pred.startOffset - delta, endOffset: pred.endOffset - delta, oldText: textAfter.slice(pred.startOffset, pred.endOffset), newText: pred.newText };
}
