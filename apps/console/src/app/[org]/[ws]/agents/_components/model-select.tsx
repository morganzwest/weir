'use client';

// The grouped model select of the New agent dialog and the Configuration tab (agents-pages §1,
// §2.4, D-120): one group per provider, labelled `{provider}` or `{provider} (not connected)`,
// with the models of disconnected providers disabled. Values are `{provider}|{model}`.

import type { AgentModelGroup, ProviderId } from '@weir/schemas';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@weir/ui';

export interface ModelChoice {
  provider: ProviderId;
  model: string;
}

const modelValue = (choice: ModelChoice) => `${choice.provider}|${choice.model}`;

function parseModelValue(value: string): ModelChoice {
  const [provider, ...rest] = value.split('|');
  return { provider: provider as ProviderId, model: rest.join('|') };
}

/** The first model of a connected provider, for the New agent default. */
export function firstConnectedModel(groups: AgentModelGroup[]): ModelChoice | null {
  for (const group of groups) {
    const [first] = group.models;
    if (group.connected && first) return { provider: group.provider, model: first.model };
  }
  return null;
}

export function ModelSelect({
  id,
  groups,
  value,
  onChange,
  disabled,
  describedBy,
  invalid,
  keep,
}: {
  id: string;
  groups: AgentModelGroup[];
  value: ModelChoice | null;
  onChange: (choice: ModelChoice) => void;
  disabled?: boolean | undefined;
  describedBy?: string | undefined;
  invalid?: boolean | undefined;
  /** The saved choice stays selectable even when its provider was disconnected since. */
  keep?: ModelChoice | undefined;
}) {
  return (
    <Select
      value={value ? modelValue(value) : undefined}
      onValueChange={(next) => onChange(parseModelValue(next))}
      disabled={disabled}
    >
      <SelectTrigger
        id={id}
        className="w-full"
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
      >
        <SelectValue placeholder="Choose a model" />
      </SelectTrigger>
      <SelectContent>
        {groups.map((group) => (
          <SelectGroup key={group.provider}>
            <SelectLabel>
              {group.connected ? group.label : `${group.label} (not connected)`}
            </SelectLabel>
            {group.models.map(({ model }) => {
              const kept = keep?.provider === group.provider && keep.model === model;
              return (
                <SelectItem
                  key={model}
                  value={modelValue({ provider: group.provider, model })}
                  disabled={!group.connected && !kept}
                  className="font-mono text-[13px]"
                >
                  {model}
                </SelectItem>
              );
            })}
          </SelectGroup>
        ))}
      </SelectContent>
    </Select>
  );
}
