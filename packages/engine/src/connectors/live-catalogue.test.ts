// The console's live-source "Test connection" (D-190) checks against LIVE_RECORD_CONNECTORS in
// packages/schemas; this keeps that list in step with the registry the runtime reads from.

import { LIVE_RECORD_CONNECTORS } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { createConnectorRegistry } from './index';

describe('live record connector catalogue', () => {
  it('matches the v1 connector registry', () => {
    const registry = createConnectorRegistry();
    for (const [id, entry] of Object.entries(LIVE_RECORD_CONNECTORS)) {
      expect(registry[id]?.objects).toEqual(entry.objects);
    }
    expect(Object.keys(registry).sort()).toEqual(Object.keys(LIVE_RECORD_CONNECTORS).sort());
  });
});
