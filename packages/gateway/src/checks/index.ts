// The FR-22 checks, in the order the gateway runs them.

import type { CheckList } from '../types';
import { checkAgentChain } from './agent-chain';
import { checkAuthentication } from './authentication';
import { checkBudget } from './budget';
import { checkHopLimit } from './hop-limit';
import { checkIdempotency } from './idempotency';
import { checkPermission } from './permission';
import { checkRateLimit } from './rate-limit';
import { checkSchema } from './schema';

export const GATEWAY_CHECKS: CheckList = [
  ['Authentication', checkAuthentication],
  ['Schema', checkSchema],
  ['Permission', checkPermission],
  ['Budget', checkBudget],
  ['Rate limit', checkRateLimit],
  ['Hop limit', checkHopLimit],
  ['Agent chain', checkAgentChain],
  ['Idempotency', checkIdempotency],
];

export {
  checkAgentChain,
  checkAuthentication,
  checkBudget,
  checkHopLimit,
  checkIdempotency,
  checkPermission,
  checkRateLimit,
  checkSchema,
};
