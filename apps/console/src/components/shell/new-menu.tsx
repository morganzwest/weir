'use client';

// "New" in the top bar (D-354): the create actions this member's role allows, the same ones the
// command palette offers (lib/palette.ts). Each opens its page with the URL intent that page acts
// on once (`?new=1`, `?send=1`, `?invite=1`). Hidden when the role allows none of them.

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@weir/ui';
import { Bot, ChevronDown, Plus, Send, UserPlus, Workflow } from 'lucide-react';
import Link from 'next/link';
import type { PaletteAbilities } from '../../lib/palette';
import { PALETTE_INTENTS } from '../../lib/palette';
import { useLandmarkContainer } from './landmark-container';

export function NewMenu({
  base,
  abilities,
}: {
  base: string;
  abilities: PaletteAbilities | undefined;
}) {
  const landmark = useLandmarkContainer();
  const can = abilities;
  if (!can || !(can.writeFlows || can.writeAgents || can.sendEvents || can.manageMembers)) {
    return null;
  }
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button ref={landmark.ref} size="sm" className="h-8 gap-1.5 pr-2 pl-2.5" data-new-menu>
          <Plus aria-hidden="true" />
          New
          <ChevronDown aria-hidden="true" className="opacity-70" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent container={landmark.container} align="end" className="w-[220px]">
        {can.writeFlows ? (
          <DropdownMenuItem asChild>
            <Link href={`${base}/flows?${PALETTE_INTENTS.create}=1`}>
              <Workflow aria-hidden="true" />
              Flow
            </Link>
          </DropdownMenuItem>
        ) : null}
        {can.writeAgents ? (
          <DropdownMenuItem asChild>
            <Link href={`${base}/agents?${PALETTE_INTENTS.create}=1`}>
              <Bot aria-hidden="true" />
              Agent
            </Link>
          </DropdownMenuItem>
        ) : null}
        {can.sendEvents ? (
          <DropdownMenuItem asChild>
            <Link href={`${base}/events?${PALETTE_INTENTS.send}=1`}>
              <Send aria-hidden="true" />
              Test event
            </Link>
          </DropdownMenuItem>
        ) : null}
        {can.manageMembers ? (
          <DropdownMenuItem asChild>
            <Link href={`${base}/settings/members?${PALETTE_INTENTS.invite}=1`}>
              <UserPlus aria-hidden="true" />
              Invite a team member
            </Link>
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
