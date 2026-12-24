import { describe, expect, it } from 'vitest';
import { SDK_INSTALL, sdkExample } from './sdk';

describe('SDK client example', () => {
  it('installs the package and points the example at the workspace API', () => {
    expect(SDK_INSTALL).toBe('npm install @weirlabs/sdk');
    const example = sdkExample('https://api.weir.morganwest.me');
    expect(example).toContain('baseUrl: "https://api.weir.morganwest.me"');
    expect(example).toContain('idempotencyKey: "AA-24811:early"');
    // Written as the README writes it, so it compiles under strict and noUncheckedIndexedAccess.
    expect(example).toContain('apiKey: process.env.WEIR_API_KEY!,');
    expect(example).toContain('weir.runs.get(runs[0]!.id)');
  });
});
