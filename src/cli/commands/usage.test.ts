import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { calibrate, encodeFolder, gate, overBudget, parseCap, setBudget, unitsOf, usageReport } from './usage.js';

const NOW = new Date('2026-12-17T15:00:00').getTime();
const rec = (at: number, id: string, usage: object, model = 'claude-opus-5-5', requestId = 'r') =>
  JSON.stringify({ timestamp: new Date(at).toISOString(), requestId, message: { id, model, usage } });

function logs() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'jirallm-usage-'));
  const folder = path.join(root, 'side');
  const dir = path.join(root, 'projects', encodeFolder(folder));
  mkdirSync(path.join(dir, 's1', 'subagents'), { recursive: true });
  writeFileSync(
    path.join(dir, 's1.jsonl'),
    [
      rec(NOW - 3600_000, 'm1', { input_tokens: 1000, output_tokens: 100 }),
      // The same response once per content block: counted once.
      rec(NOW - 3600_000, 'm1', { input_tokens: 1000, output_tokens: 100 }),
      rec(NOW - 3 * 86_400_000, 'm2', { cache_read_input_tokens: 100_000, cache_creation_input_tokens: 800 }),
      rec(NOW - 9 * 86_400_000, 'm3', { input_tokens: 1e9 }),
      '{"type":"user","message":{"content":"no usage"}}',
    ].join('\n')
  );
  writeFileSync(path.join(dir, 's1', 'subagents', 'a.jsonl'), rec(NOW - 7200_000, 'm4', { input_tokens: 1000 }, 'claude-haiku-5-5'));
  const other = path.join(root, 'projects', 'C--elsewhere');
  mkdirSync(other);
  writeFileSync(path.join(other, 'x.jsonl'), rec(NOW - 3600_000, 'm5', { input_tokens: 5000 }));
  return { root: path.join(root, 'projects'), folder, file: path.join(root, 'budgets.json') };
}

describe('usage', () => {
  it('weighs tokens by price and model', () => {
    expect(unitsOf({ input_tokens: 10, cache_creation_input_tokens: 4, cache_read_input_tokens: 100, output_tokens: 2 })).toBe(10 + 5 + 10 + 10);
    expect(unitsOf({ input_tokens: 10 }, 'claude-sonnet-5-5')).toBe(6);
  });

  it('sums a folder per local day, subagents included, each response once, the rolling 7 days', () => {
    const l = logs();
    const r = usageReport(l.folder, { now: NOW, root: l.root });
    expect(r.today).toBe(1500 + 200);
    expect(r.week).toBe(1700 + 10_000 + 1000);
    expect(Object.keys(r.days)).toHaveLength(7);
    expect(usageReport(undefined, { now: NOW, root: l.root }).today).toBe(1700 + 5000);
  });

  it('gates on day and week caps, in units or calibrated %', () => {
    const l = logs();
    const o = { now: NOW, root: l.root, file: l.file };
    expect(gate(l.folder, o)).toMatchObject({ over: false, capped: false });
    expect(overBudget(l.folder, o)).toBe('');
    setBudget(l.folder, { day: '1k' }, l.file);
    expect(gate(l.folder, o).line).toMatch(/^OVER BUDGET: today 2k > day cap 1k/);
    expect(overBudget(l.folder, o)).toMatch(/day cap/);
    setBudget(l.folder, { day: 'off', week: '1%' }, l.file);
    expect(gate(l.folder, o).capped).toBe(false);
    // All projects: 1700 + 5000 + 11000 = 17700 units = 50% → 1% = 354 units.
    expect(calibrate(50, { now: NOW, root: l.root, file: l.file }).unitsPerPercent).toBe(354);
    expect(gate(l.folder, o).over).toBe(true);
    setBudget(l.folder, { week: '50%' }, l.file);
    expect(gate(l.folder, o)).toMatchObject({ over: false, capped: true });
    expect(overBudget(path.join(l.root, 'nowhere'), o)).toBe('');
  });

  it('reads caps as units, k, M or %', () => {
    expect(parseCap('12M')).toBe('12000000');
    expect(parseCap('500k')).toBe('500000');
    expect(parseCap('5%')).toBe('5%');
    expect(() => parseCap('lots')).toThrow(/Not a cap/);
  });
});
