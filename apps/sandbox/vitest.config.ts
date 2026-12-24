import unitPreset from '@weir/config/vitest/unit';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  ...unitPreset,
  test: {
    ...unitPreset.test,
    // isolated-vm needs Node started with --no-node-snapshot (SPEC §7.5); child processes take it.
    pool: 'forks',
    execArgv: ['--no-node-snapshot'],
    testTimeout: 20_000,
  },
});
