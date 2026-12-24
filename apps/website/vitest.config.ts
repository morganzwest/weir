import unitPreset from '@weir/config/vitest/unit';
import { defineConfig, mergeConfig } from 'vitest/config';

// Several tests compile every design page or MDX document: a few seconds alone, more when CI runs
// every package's tests at once, so the 5 s default is too tight for this package.
export default mergeConfig(unitPreset, defineConfig({ test: { testTimeout: 60_000 } }));
