'use client';

// Keyboard shortcuts dialog (T1.3, FR-123, prototype shell §3.6), with ⌘ on Apple platforms and
// Ctrl elsewhere (DECISIONS shell#6).

import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@weir/ui';
import { Fragment } from 'react';
import { keyboardShortcuts, type ShortcutGroup } from '../../lib/shell-prefs';
import { Kbd } from './kbd';

const SHORTCUT_GROUPS: readonly ShortcutGroup[] = ['Everywhere', 'Flow builder'];

export function ShortcutsDialog({
  open,
  onOpenChange,
  onCloseAutoFocus,
  isMac,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus: (event: Event) => void;
  isMac: boolean;
}) {
  const rows = keyboardShortcuts(isMac);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onCloseAutoFocus={onCloseAutoFocus}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
      >
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription className="sr-only">
            Keys that work across the console and in the flow builder.
          </DialogDescription>
        </DialogHeader>
        <Table>
          <TableHeader className="sr-only">
            <TableRow>
              <TableHead>Keys</TableHead>
              <TableHead>Action</TableHead>
            </TableRow>
          </TableHeader>
          {SHORTCUT_GROUPS.map((group) => (
            <TableBody key={group}>
              <TableRow className="hover:bg-transparent">
                <TableHead
                  scope="rowgroup"
                  colSpan={2}
                  className="h-8 pt-3 font-medium text-muted-foreground text-xs"
                >
                  {group}
                </TableHead>
              </TableRow>
              {rows
                .filter((row) => row.group === group)
                .map((row) => (
                  <TableRow key={row.description}>
                    <TableCell className="w-[45%] whitespace-normal">
                      <span className="inline-flex flex-wrap items-center gap-1">
                        {row.keys.map((key, index) => (
                          <Fragment key={key}>
                            {index > 0 && <span className="text-muted-foreground">/</span>}
                            <Kbd className="whitespace-nowrap">{key}</Kbd>
                          </Fragment>
                        ))}
                      </span>
                    </TableCell>
                    <TableCell className="whitespace-normal">{row.description}</TableCell>
                  </TableRow>
                ))}
            </TableBody>
          ))}
        </Table>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">Close</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
