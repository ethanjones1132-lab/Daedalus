import { expect, test } from 'bun:test';
import { Ledger } from './src/ledger';
test('appendEntry preserves optional labels', () => { const ledger = new Ledger(); expect(ledger.appendEntry({ id: 'a', value: 'one', label: 'primary' })).toEqual({ id: 'a', value: 'one', label: 'primary' }); });
