// Contract names as provider tool names (SPEC §7.4): dots become underscores, and the answer's
// tool names map back through the request's own tool list, so a contract name containing an
// underscore still round-trips. Names that collide after mapping, that a provider would refuse,
// or that take the reserved output tool's name are refused before any call (D-118).

import type { ProviderId } from '@weir/schemas';
import type { ToolDef } from './adapter';
import { ModelProviderError, type ProviderOperation } from './errors';

/** The tool that carries a structured answer where a provider has no JSON mode for it (D-118). */
export const OUTPUT_TOOL_NAME = 'weir_output';

/** Every v1 provider accepts `^[a-zA-Z0-9_-]{1,64}$` for function names. */
const PROVIDER_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export const toolNameFor = (contractName: string): string => contractName.replaceAll('.', '_');

export interface ToolNames {
  /** The provider's name for a contract. */
  toProvider(contractName: string): string;
  /** The contract for a provider tool name, or undefined when the request offered no such tool. */
  toContract(toolName: string): string | undefined;
}

export function toolNames(
  provider: ProviderId,
  tools: readonly ToolDef[] = [],
  operation: ProviderOperation = 'complete',
): ToolNames {
  const forward = new Map<string, string>();
  const back = new Map<string, string>();
  for (const tool of tools) {
    const mapped = toolNameFor(tool.name);
    const clash = back.get(mapped);
    if (
      !PROVIDER_TOOL_NAME.test(mapped) ||
      mapped === OUTPUT_TOOL_NAME ||
      (clash !== undefined && clash !== tool.name)
    ) {
      throw new ModelProviderError(provider, 'invalid_request', { operation });
    }
    forward.set(tool.name, mapped);
    back.set(mapped, tool.name);
  }
  return {
    toProvider: (contractName) => forward.get(contractName) ?? toolNameFor(contractName),
    toContract: (toolName) => back.get(toolName),
  };
}
