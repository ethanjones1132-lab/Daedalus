import { expect, test } from 'bun:test';
import { formatLabel } from './src/format';
test('formatLabel trims while preserving case and adds punctuation', () => { expect(formatLabel('  Night Shift  ')).toBe('Night Shift!'); });
