import { describe, expect, it } from 'vitest';
import { applyEdit, predictNextEdits, type TextChange } from '../src/shared/nextEdit';
import { toBaseCoords } from '../src/renderer/ui/nextEditCoords';

describe('next edit chaining', () => {
  it('maps an applied prediction back to the original text so the rest of a rename keeps going', () => {
    const before = 'let count = 1;\nuse(count);\nlog(count);\n';
    const first: TextChange = { startOffset: 4, endOffset: 9, oldText: 'count', newText: 'total' };
    let text = applyEdit(before, first);
    let changes = [first];
    const p1 = predictNextEdits(text, changes, 9, { language: 'ts' })[0];
    expect(text.slice(p1.startOffset, p1.endOffset)).toBe('count');
    const base = toBaseCoords(p1, text, changes)!;
    expect(before.slice(base.startOffset, base.endOffset)).toBe('count');
    text = applyEdit(text, p1);
    changes = [...changes, base];
    const p2 = predictNextEdits(text, changes, p1.startOffset + 5, { language: 'ts' });
    expect(p2).toHaveLength(1);
    expect(applyEdit(text, p2[0])).toBe('let total = 1;\nuse(total);\nlog(total);\n');
  });

  it('refuses a prediction that overlaps an earlier change', () => {
    const c: TextChange = { startOffset: 0, endOffset: 1, oldText: 'a', newText: 'abc' };
    expect(toBaseCoords({ startOffset: 1, endOffset: 2, newText: 'x' }, 'abcd', [c])).toBeNull();
  });
});
