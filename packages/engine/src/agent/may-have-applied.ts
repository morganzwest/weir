// Whether a tool call that ended in an error may still have changed something (ADR 0008). Pure.

import { isMcpError, type McpError, type McpToolAnnotations } from '@weir/mcp-client';
import type { ConnectorToolError } from '../connectors/mcp-tools';

/**
 * True when a call that failed for good may have gone through, so that its result is unknown. A tool
 * that only reads changes nothing. `repeated`: an earlier attempt may have reached the tool, and no
 * error of the repeat says how that call ended ("already exists" may even mean that it worked). For
 * a first call the error decides: one the tool reported itself, or one from before the tool ran, is
 * a failure; a timeout after sending, a 5xx or an unreadable answer is not.
 */
export const mayHaveApplied = (
  error: McpError | ConnectorToolError,
  annotations: McpToolAnnotations | undefined,
  repeated: boolean,
): boolean => {
  if (annotations?.readOnlyHint === true) return false;
  return repeated || (isMcpError(error) && error.maybeApplied && error.code !== 'tool_error');
};
