'use client';

// The agent version a shadow replay uses (D-261, D-322, D-323): the draft when the agent has one,
// the live version, or an earlier saved one. Shared by "Shadow a ticket", "Shadow many tickets"
// and "Run these tickets again".

import { useQuery } from '@tanstack/react-query';
import { Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@weir/ui';
import { useId } from 'react';
import { agentHistoryAction } from '../../actions/agents';
import {
  SHADOW_DRAFT_VALUE,
  shadowVersionChoice,
  shadowVersionOptions,
} from '../../lib/shadow/sheet';
import type { TenantParams } from '../../server/tenant-context';

/** The agent's versions for the picker, and the input for the picked one. */
export function useShadowVersions(
  params: TenantParams,
  agentId: string,
  { hasDraft, enabled }: { hasDraft: boolean; enabled: boolean },
) {
  const history = useQuery({
    queryKey: ['ws', params.ws, 'agents', 'history', agentId, 'shadow'],
    queryFn: async () => {
      const result = await agentHistoryAction(params, agentId);
      if (result.ok) return result.value;
      throw new Error(result.error);
    },
    enabled,
    staleTime: 60_000,
  });
  const current = history.data?.current ?? null;
  const options = shadowVersionOptions(current, history.data?.versions ?? [], hasDraft);
  return {
    options,
    /** The picked value, or the live version while none is picked (or it went away). */
    picked: (value: string | null) =>
      value !== null && options.some((o) => o.value === value)
        ? value
        : (options.find((o) => o.value !== SHADOW_DRAFT_VALUE)?.value ?? 'live'),
    choice: (value: string) => shadowVersionChoice(value, current),
  };
}

export function ShadowVersionSelect({
  value,
  onChange,
  options,
  disabled,
  label = 'Agent version',
}: {
  value: string;
  onChange: (value: string) => void;
  options: readonly { value: string; label: string }[];
  disabled?: boolean;
  label?: string;
}) {
  const id = useId();
  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
