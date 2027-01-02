// What the inspector forms pick from (T5.3, prototype build-pages §3.5): the workspace's contracts
// with their live schema, agents with their provider status, knowledge sources, HTTP connections
// and flows (for the emit listeners preview), and the HubSpot connections message steps send through
// (D-237). Loaded once by the builder page; never contains a secret, a prompt or personal data.

import type {
  ContractField,
  ContractFieldFormat,
  ContractFieldItem,
  ContractFieldType,
  HubspotSendConnection,
} from '@weir/schemas';

export interface CatalogContractField {
  name: string;
  type: ContractFieldType;
  required: boolean;
  description: string;
  /** D-20 string format (date, time, date-time, email), for the value picker's types. */
  format?: ContractFieldFormat;
  /** Choices of an enum field. */
  options?: string[];
  /** What a list holds (D-221). */
  items?: ContractFieldItem;
  /** An object's own fields (D-221). */
  fields?: ContractField[];
}

interface CatalogContract {
  id: string;
  name: string;
  title: string;
  version: number;
  risk: 'low' | 'medium' | 'high';
  status: string;
  /** Names of the agents granted this contract. */
  agentNames: string[];
  fields: CatalogContractField[];
}

interface CatalogAgent {
  id: string;
  name: string;
  model: string;
  providerLabel: string;
  providerConnected: boolean;
  status: string;
  knowledgeCount: number;
  /** Event names the agent subscribes to (for the emit listeners preview). */
  subscribes: string[];
}

/** An enabled MCP connector tool (T7.10): one palette entry of the mcp step. */
interface CatalogMcpTool {
  connectionName: string;
  /** The connector contract the step calls, for example `pms.get_availability`. */
  contract: string;
  title: string;
  description: string;
  /** D-305: the model-written summary (at most 10 words) the palette shows, once there is one. */
  summary?: string;
  risk: 'low' | 'medium' | 'high';
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown> | null;
  /** Arguments an admin locked (D-225): names only; every call uses the admin's value. */
  lockedArguments?: string[];
}

export interface CatalogFlow {
  id: string;
  name: string;
  status: string;
  triggerName: string;
  /** The live trigger kind once published, else the draft's (D-245). */
  triggerKind?: string;
  /** True when the flow has a live version. */
  published?: boolean;
  /**
   * What a Run flow or For each step gives it (D-245): a "Called by a flow" trigger's fields or
   * its contract's live fields; null when it cannot be called.
   */
  inputs?: CatalogContractField[] | null;
}

export interface InspectorCatalog {
  /** Workspace base path, for links such as `Open agent`. */
  base: string;
  /** The flow being edited (excluded from nothing; used to name schedule triggers). */
  flowId: string;
  flowName: string;
  contracts: CatalogContract[];
  agents: CatalogAgent[];
  knowledgeSources: { id: string; name: string }[];
  connections: { id: string; name: string }[];
  flows: CatalogFlow[];
  /** Event names of the workspace's active inbound webhooks (webhook trigger suggestions). */
  webhookEvents?: string[];
  /** T7.10: enabled MCP connector tools; absent when there are none or they are not readable. */
  mcpTools?: CatalogMcpTool[];
  /**
   * D-237: HubSpot connections WhatsApp, SMS and email steps send through, with their accounts on
   * those channels (names and IDs only). Absent when there are none.
   */
  hubspot?: HubspotSendConnection[];
  /**
   * Step outputs of the flow's newest test run by node ID, shown as sample values in the value
   * picker (D-153). Never the trigger event. Absent when there is none or runs are not readable.
   */
  samples?: Record<string, unknown>;
  /** ADR 0009: the last real response of each HTTP and record step in a test run, by node ID. */
  lastResponses?: Record<string, string>;
}

export const EMPTY_CATALOG: InspectorCatalog = {
  base: '',
  flowId: '',
  flowName: '',
  contracts: [],
  agents: [],
  knowledgeSources: [],
  connections: [],
  flows: [],
};
