import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { workloadFactor } from './workload.js';

const NOW = new Date('2026-12-21T10:00:00').getTime();
const D = 24 * 3600_000;
const sample = (at: number, open: number, inProgress = 0, reviews = 0) => JSON.stringify({ at: new Date(at).toISOString(), open, inProgress, reviews });

describe('workloadFactor', () => {
  it('compares today with the usual daily load once 3 days are known, within 0.5 and 1.5', () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'jirallm-workload-')), 'w.jsonl');
    expect(workloadFactor(NOW, file).factor).toBe(1);
    writeFileSync(file, [sample(NOW - 3 * D, 4, 2), sample(NOW - 2 * D, 3, 1, 2), sample(NOW - D, 5, 1), sample(NOW - H(1), 2, 1)].join('\n') + '\n');
    // Usual: (6 + 6 + 6) / 3 = 6; today 3 → 0.5.
    const w = workloadFactor(NOW, file);
    expect(w.factor).toBe(0.5);
    expect(w.why).toMatch(/2 open ticket\(s\), 1 in progress, 0 review\(s\) asked; usual load 6\.0/);
    writeFileSync(file, [sample(NOW - 3 * D, 1), sample(NOW - 2 * D, 1), sample(NOW - D, 1), sample(NOW - H(1), 9)].join('\n') + '\n');
    expect(workloadFactor(NOW, file).factor).toBe(1.5);
    writeFileSync(file, [sample(NOW - D, 1), sample(NOW - H(1), 9)].join('\n') + '\n');
    expect(workloadFactor(NOW, file)).toMatchObject({ factor: 1, why: expect.stringMatching(/usual load not known yet/) });
  });
});

function H(n: number) {
  return n * 3600_000;
}
