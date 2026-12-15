import { describe, expect, it } from 'vitest';
import { fuzzyScore } from '../src/renderer/ui/palette';
import { formatCost, formatTokens } from '../src/renderer/ui/agents';

describe('palette fuzzy matching', () => {
  it('prefers substring matches, then tighter subsequences', () => {
    expect(fuzzyScore('', 'anything')).toBe(0);
    expect(fuzzyScore('route', 'routes.js')).toBe(0);
    expect(fuzzyScore('rts', 'routes.js')).toBeGreaterThan(100);
    expect(fuzzyScore('xyz', 'routes.js')).toBe(-1);
    expect(fuzzyScore('bjs', 'build-report.md')).toBe(-1);
    expect(fuzzyScore('bjs', 'build.js')).toBeLessThan(fuzzyScore('bjs', 'build/src/main.js'));
  });
});

describe('usage formatting', () => {
  it('formats token counts and costs', () => {
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(4321)).toBe('4.3k');
    expect(formatTokens(48_200)).toBe('48k');
    expect(formatTokens(2_500_000)).toBe('2.50M');
    expect(formatCost(0)).toBe('$0');
    expect(formatCost(0.00123)).toBe('$0.0012');
    expect(formatCost(1.5)).toBe('$1.50');
  });
});
