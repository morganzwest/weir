// The record connector registry (D-17, D-106). v1 ships two stubs over fixtures; a real system
// is one more entry implementing `Connector`.

import { createPmsConnector } from './pms';
import type { Connector, ConnectorRegistry } from './types';
import { createWorkOrdersConnector } from './work-orders';

export {
  type Connector,
  ConnectorError,
  type ConnectorRegistry,
  type ConnectorRequest,
  type ConnectorResult,
  connectorOperation,
} from './types';

/** A fresh registry of the v1 connectors, each with its own fixture state. */
export function createConnectorRegistry(extra: readonly Connector[] = []): ConnectorRegistry {
  const registry: Record<string, Connector> = {};
  for (const connector of [createPmsConnector(), createWorkOrdersConnector(), ...extra]) {
    registry[connector.id] = connector;
  }
  return registry;
}
