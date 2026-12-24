'use client';

// The overflow menu of an Agents or Jev list card (D-262): Duplicate. It sits above the card's
// stretched link (`relative z-10`) so it is its own stop for keyboard and pointer users.

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@weir/ui';
import { Copy, Ellipsis } from 'lucide-react';

export function CardMenu({ name, onDuplicate }: { name: string; onDuplicate: () => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="relative z-10 -mt-1 -mr-2 size-8 flex-none"
          aria-label={`More actions for ${name}`}
        >
          <Ellipsis aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={onDuplicate}>
          <Copy aria-hidden="true" />
          Duplicate
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
