// The step handlers this engine runs (CONVENTIONS §7, D-104). Each task that adds a handler
// registers it here: record, http and message (T2.5), code (T2.6), emit and condition (T2.7),
// agent (T3.9), knowledge (T3.7), mcp (T7.10), subflow and foreach (D-244), handoff (D-278),
// jev (D-309).
// `trigger` and `delay` are handled by the advancer; `approval`
// and `wait` park the run until Phase 4 (T4.1, T4.3) adds their behaviour.
//
// Nothing here reads the environment at import: the engine app builds the http handler's transport
// and connections once, from its own validated settings, and passes them in (D-106, D-110).

import { type AgentStepDeps, agentStepDepsFromEnv } from '../agent/step-setup';
import { createChannelRegistry } from '../channels';
import { connectionsFromEnv } from '../connection-store';
import { createConnectorRegistry } from '../connectors';
import { type ConnectorTools, connectorToolsFromEnv } from '../connectors/mcp-tools';
import { createHttpsTransport } from '../http/transport';
import { type JevDeps, jevDepsFromEnv } from '../jev';
import { knowledgeRetrieverFromEnv } from '../knowledge-retrieval';
import type { HandlerRegistry } from '../types';
import { createAgentStepHandler } from './agent';
import { foreachHandler, subflowHandler } from './call';
import { conditionHandler } from './condition';
import { emitHandler } from './emit';
import { handoffHandler } from './handoff';
import { createHttpHandler, type HttpHandlerDeps } from './http';
import { createJevHandler } from './jev';
import { createKnowledgeHandler, type KnowledgeHandlerDeps } from './knowledge';
import { createMcpHandler } from './mcp';
import { createMessageHandler } from './message';
import { createRecordHandler } from './record';

export interface HandlerRegistryOptions {
  /**
   * What http steps send through. Defaults to public-only egress (no private hosts, D-110) and
   * stored connections opened with a vault created from the environment on first use (D-106).
   */
  http?: HttpHandlerDeps;
  /**
   * How knowledge steps retrieve (T3.7, D-122). Defaults to stored provider keys opened with a
   * vault created from the environment on first use, and the adapters (or fakes) it selects.
   */
  knowledge?: KnowledgeHandlerDeps;
  /**
   * How agent steps load their agent and call models (T3.9, D-125). Defaults to the stored setup,
   * provider keys opened with a vault created from the environment on first use, the adapters
   * (or fakes) it selects and the knowledge retriever.
   */
  agent?: AgentStepDeps;
  /**
   * How mcp steps reach connector tools (T7.10). Defaults to stored MCP connections opened with a
   * vault created from the environment on first use, and WEIR_MCP_ALLOW_PRIVATE.
   */
  connectorTools?: ConnectorTools;
  /**
   * How Jev decision steps ask Jev (D-309). Defaults to stored Jev keys opened with a vault
   * created from the environment on first use, and the client (or the fake) it selects.
   */
  jev?: JevDeps;
}

/** The built-in handlers with `overrides` on top (tests, and apps that wire extra handlers). */
export function createHandlerRegistry(
  overrides: HandlerRegistry = {},
  options: HandlerRegistryOptions = {},
): HandlerRegistry {
  const http = options.http ?? {
    connections: connectionsFromEnv(),
    transport: createHttpsTransport({ privateHosts: new Set() }),
  };
  const builtIn: HandlerRegistry = {
    condition: conditionHandler,
    emit: emitHandler,
    record: createRecordHandler(createConnectorRegistry()),
    http: createHttpHandler(http),
    message: createMessageHandler(createChannelRegistry()),
    knowledge: createKnowledgeHandler(
      options.knowledge ?? { retrieve: knowledgeRetrieverFromEnv() },
    ),
    agent: createAgentStepHandler(options.agent ?? agentStepDepsFromEnv()),
    mcp: createMcpHandler({ tools: options.connectorTools ?? connectorToolsFromEnv() }),
    subflow: subflowHandler,
    foreach: foreachHandler,
    handoff: handoffHandler,
    jev: createJevHandler({
      jev: (() => {
        let built = options.jev;
        return () => {
          built ??= jevDepsFromEnv();
          return built;
        };
      })(),
    }),
  };
  return { ...builtIn, ...overrides };
}
