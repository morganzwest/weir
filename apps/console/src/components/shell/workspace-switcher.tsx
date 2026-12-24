'use client';

// Organisation and workspace switcher at the top of the sidebar (T1.3, FR-03, prototype shell
// §3.1). Lists the current organisation's workspaces and the user's own memberships (D-02);
// switching keeps the page and sends detail routes to their list (shell#11). "New workspace" (T7.9,
// D-89) opens the shared dialog for members with `workspaces:manage`; creating organisations is not
// offered here (D-02).

import {
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  toast,
} from '@weir/ui';
import { Building2, Check, ChevronsUpDown, Layers, Plus, Settings } from 'lucide-react';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useRef, useState } from 'react';
import { switchWorkspacePath, workspaceBase, workspaceInitials } from '../../lib/console-nav';
import { useLandmarkContainer } from './landmark-container';
import { NewWorkspaceDialog } from './new-workspace-dialog';
import type { ShellData } from './shell-data';

const headerClass = 'px-2 py-1.5 font-medium text-muted-foreground text-xs';

/** Check mark on the current workspace or organisation, announced as "(current)". */
function Current({ className }: { className?: string }) {
  return (
    <>
      <Check aria-hidden="true" className={cn('size-4 text-foreground!', className)} />
      <span className="sr-only">(current)</span>
    </>
  );
}

export function WorkspaceSwitcher({ data, collapsed }: { data: ShellData; collapsed: boolean }) {
  const router = useRouter();
  const pathname = usePathname();
  const { org, workspace } = data;
  const [creating, setCreating] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const landmark = useLandmarkContainer();
  const setTrigger = useCallback(
    (element: HTMLButtonElement | null) => {
      triggerRef.current = element;
      landmark.ref(element);
    },
    [landmark.ref],
  );
  /** Set when a workspace was created: the shell then focuses the new page instead. */
  const switching = useRef(false);

  const switchWorkspace = (id: string, name: string) => {
    if (id === workspace.id) return;
    router.push(switchWorkspacePath(pathname, org.slug, id));
    toast.success('Switched workspace', { description: name });
  };

  const switchOrganisation = (slug: string, name: string) => {
    if (slug === org.slug) return;
    // `/{org}` opens that organisation's primary workspace (D-88).
    router.push(`/${encodeURIComponent(slug)}`);
    toast.success('Switched organisation', {
      description: `${name}. Data, keys and ledgers are fully separate.`,
    });
  };

  return (
    <>
      {/* Not modal: a modal menu hides the rest of the shell from assistive technology while its
        focusable content stays reachable (axe aria-hidden-focus). Escape and outside clicks close
        it either way. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger
          ref={setTrigger}
          title={`${workspace.name}, ${org.name} · ${org.plan}`}
          className={cn(
            'flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-left outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar data-[state=open]:bg-sidebar-accent',
            collapsed && 'justify-center px-0',
          )}
        >
          <span
            aria-hidden="true"
            className="grid size-8 flex-none place-items-center rounded-lg bg-primary font-bold text-[13px] text-primary-foreground"
          >
            {workspaceInitials(workspace.name)}
          </span>
          <span className={cn('min-w-0 flex-1', collapsed && 'sr-only')}>
            <span className="block truncate font-semibold text-sm">{workspace.name}</span>
            <span className="block truncate text-muted-foreground text-xs">
              {org.name} · {org.plan}
            </span>
          </span>
          {/* Named by its visible text plus the action (WCAG 2.5.3, prototype aria-label). */}
          <span className="sr-only">Switch workspace or organisation</span>
          {!collapsed && (
            <ChevronsUpDown aria-hidden="true" className="size-4 flex-none text-muted-foreground" />
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent container={landmark.container} align="start" className="w-[280px]">
          <DropdownMenuLabel className={headerClass}>{org.name}</DropdownMenuLabel>
          {data.workspaces.map((ws) => (
            <DropdownMenuItem key={ws.id} onSelect={() => switchWorkspace(ws.id, ws.name)}>
              <Layers aria-hidden="true" />
              <span className="truncate">{ws.name}</span>
              {ws.id === workspace.id && <Current className="ml-auto" />}
            </DropdownMenuItem>
          ))}
          {data.canCreateWorkspace ? (
            <DropdownMenuItem onSelect={() => setCreating(true)}>
              <Plus aria-hidden="true" />
              New workspace
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuLabel className={headerClass}>Organisations</DropdownMenuLabel>
          {data.organisations.map((item) => (
            <DropdownMenuItem
              key={item.slug}
              onSelect={() => switchOrganisation(item.slug, item.name)}
            >
              <Building2 aria-hidden="true" className="self-start mt-0.5" />
              {/* The plan on its own line, so a long organisation name never hides it. */}
              <span className="min-w-0 flex-1">
                <span className="block truncate">{item.name}</span>
                <span className="block truncate text-muted-foreground text-xs">{item.plan}</span>
              </span>
              {item.slug === org.slug && <Current className="flex-none" />}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onSelect={() =>
              router.push(`${workspaceBase(org.slug, workspace.id)}/settings/general`)
            }
          >
            <Settings aria-hidden="true" />
            Organisation settings
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {data.canCreateWorkspace ? (
        <NewWorkspaceDialog
          open={creating}
          onOpenChange={setCreating}
          params={{ org: org.slug, ws: workspace.id }}
          currentName={workspace.name}
          onCloseAutoFocus={(event) => {
            // No Radix trigger: focus goes back to the switcher, or to the new page after a switch.
            event.preventDefault();
            if (switching.current) return;
            triggerRef.current?.focus();
          }}
          onCreated={(created) => {
            switching.current = true;
            setCreating(false);
            toast.success('Workspace created', { description: created.name });
            router.push(`${workspaceBase(org.slug, created.id)}/overview`);
          }}
        />
      ) : null}
    </>
  );
}
