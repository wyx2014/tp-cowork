import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createHostSetup } from './setup.ts';

describe('createHostSetup diagnostics log source registration', () => {
  it('registers $DSH_HOME/dsh-pet/logs.txt with ctx.diagnostics and disposes on unload', () => {
    const prevHome = process.env.DSH_HOME;
    const tempHome = mkdtempSync(join(tmpdir(), 'dsh-pet-setup-test-'));
    process.env.DSH_HOME = tempHome;
    try {
      const registrations: Array<{ id: string; source: Record<string, unknown> }> = [];
      let disposed = false;
      const cleanups: Array<() => void> = [];
      const diagnostics = {
        registerLogSource: (id: string, source: Record<string, unknown>) => {
          registrations.push({ id, source });
          return () => {
            disposed = true;
          };
        },
      };
      const ctx = {
        get: (name: string) => (name === 'diagnostics' ? diagnostics : undefined),
        effect: (setup: () => (() => void) | void) => {
          const dispose = setup();
          if (typeof dispose === 'function') cleanups.push(dispose);
        },
        provide: () => {},
      };
      createHostSetup(ctx);
      assert.equal(registrations.length, 1);
      assert.equal(registrations[0]?.id, 'dsh-pet');
      assert.deepEqual(registrations[0]?.source, {
        file: join(tempHome, 'dsh-pet', 'logs.txt'),
        archiveDir: 'logs',
        process: 'host',
        maxFiles: 1,
      });
      for (const cleanup of cleanups) cleanup();
      assert.equal(disposed, true);
    } finally {
      if (prevHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevHome;
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});
