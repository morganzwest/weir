// The SDK declares the API's enums itself (no runtime dependency on @weir/schemas); this test
// fails to type-check, and fails, when they drift from the API's schemas.

import type {
  APPROVAL_RISKS,
  APPROVAL_STATUSES,
  ApiApproval,
  ApiApprovalListQuery,
  ApiRun,
  apiRunActionSchema,
  NODE_TYPES,
  RUN_STATUSES,
  STEP_STATUSES,
} from '@weir/schemas';
import { describe, expectTypeOf, it } from 'vitest';
import type {
  Approval,
  ApprovalRisk,
  ApprovalStatus,
  ListApprovalsQuery,
  Run,
  RunAction,
  RunStatus,
  RunStep,
  StepStatus,
  StepType,
} from './client';

describe('client types match the API schemas', () => {
  it('declares the same literal unions', () => {
    expectTypeOf<RunStatus>().toEqualTypeOf<(typeof RUN_STATUSES)[number]>();
    expectTypeOf<StepType>().toEqualTypeOf<(typeof NODE_TYPES)[number]>();
    expectTypeOf<StepStatus>().toEqualTypeOf<(typeof STEP_STATUSES)[number]>();
    expectTypeOf<ApprovalStatus>().toEqualTypeOf<(typeof APPROVAL_STATUSES)[number]>();
    expectTypeOf<ApprovalRisk>().toEqualTypeOf<(typeof APPROVAL_RISKS)[number]>();
    expectTypeOf<RunAction['status']>().toEqualTypeOf<
      ReturnType<typeof apiRunActionSchema.parse>['status']
    >();
  });

  it('uses them on the response and query types', () => {
    expectTypeOf<Run['status']>().toEqualTypeOf<ApiRun['status']>();
    expectTypeOf<RunStep['type']>().toEqualTypeOf<StepType>();
    expectTypeOf<RunStep['status']>().toEqualTypeOf<StepStatus>();
    expectTypeOf<Approval['status']>().toEqualTypeOf<ApiApproval['status']>();
    expectTypeOf<Approval['risk']>().toEqualTypeOf<ApiApproval['risk']>();
    expectTypeOf<NonNullable<ListApprovalsQuery['status']>>().toEqualTypeOf<
      NonNullable<ApiApprovalListQuery['status']>
    >();
  });
});
