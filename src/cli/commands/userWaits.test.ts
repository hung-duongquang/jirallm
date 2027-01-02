import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { capForUserWaits, staleUserTasks } from './userWaits.js';

describe('work that waits on the user', () => {
  const now = Date.parse('2027-01-02T18:00:00');
  const folder = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'jl-waits-'));
    writeFileSync(
      path.join(dir, 'TASKS.md'),
      [
        '# Dated tasks',
        '- [ ] 2026-12-26 | user | BLOCKS film 45: send the corrected text',
        '- [ ] 2026-12-20 | user | Not blocking anything: an old question',
        '- [x] 2026-12-20 | user | Done long ago',
        '- [ ] 2026-12-26 | claude | Our own task',
        '- [ ] 2027-01-01 | user | BLOCKS story 47: asked yesterday',
        '- [ ] 2027-01-04 | user | Not due yet',
      ].join('\r\n')
    );
    return dir;
  };

  it('lists open user questions marked BLOCKS more than two days past their date, not the others', () => {
    expect(staleUserTasks(folder(), now)).toEqual(['BLOCKS film 45: send the corrected text']);
    expect(staleUserTasks(path.join(os.tmpdir(), 'jl-no-such-folder'), now)).toEqual([]);
  });

  it('turns ramp into normal while they wait, and leaves other levels alone', () => {
    const waits = staleUserTasks(folder(), now);
    expect(capForUserWaits('LEVEL: ramp (~20% spare)', waits)).toMatch(/^LEVEL: normal \(1 question\(s\) that block the current work wait on the user.*"BLOCKS film 45: send the corrected text".*was ramp \(~20% spare\)\)$/);
    expect(capForUserWaits('LEVEL: overdrive (x)', waits)).toBe('LEVEL: overdrive (x)');
    expect(capForUserWaits('LEVEL: normal (x)', waits)).toBe('LEVEL: normal (x)');
    expect(capForUserWaits('LEVEL: ramp (x)', [])).toBe('LEVEL: ramp (x)');
  });
});
