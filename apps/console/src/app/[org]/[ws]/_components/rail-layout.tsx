// The frame of every Settings and Developers page (D-338): the side rail, then the page's own
// header (its title, a tag saying whether it changes this workspace or the whole organisation,
// and one line of description) above the page's content. Replaces the area-wide header and the
// horizontal tab strip (D-161), which ran out of room as pages were added.

import { Badge } from '@weir/ui';
import { Boxes, Building2 } from 'lucide-react';
import type { ReactNode } from 'react';
import {
  DEVELOPER_NAV,
  type DeveloperTab,
  RAIL_SCOPE_LABEL,
  type RailGroup,
  railPage,
  SETTINGS_NAV,
  type SettingsTab,
  workspaceBase,
} from '../../../../lib/console-nav';
import { getTenantContext, type TenantParams } from '../../../../server/tenant-context';
import { SectionRail } from './section-rail';

type RailLayoutProps = {
  params: Promise<TenantParams>;
  /** Buttons at the end of the page header; use `OverflowActions` when there can be many. */
  actions?: ReactNode;
  /** Small counts or states beside rail labels, by page key. */
  badges?: Readonly<Record<string, ReactNode>>;
  children: ReactNode;
} & ({ area: 'settings'; current: SettingsTab } | { area: 'developers'; current: DeveloperTab });

export async function RailLayout(props: RailLayoutProps) {
  const { params, actions, badges, children, area, current } = props;
  const ctx = await getTenantContext(params);
  const workspace = workspaceBase(ctx.org.slug, ctx.workspace.id);
  const groups: readonly RailGroup<string>[] = area === 'settings' ? SETTINGS_NAV : DEVELOPER_NAV;
  const found = railPage(groups, current);
  const scope = found?.group.scope ?? null;
  const scopeText =
    scope === 'organisation'
      ? `${RAIL_SCOPE_LABEL.organisation} · every workspace`
      : `${RAIL_SCOPE_LABEL.workspace} · ${ctx.workspace.name}`;
  const ScopeIcon = scope === 'organisation' ? Building2 : Boxes;

  return (
    <div className="flex min-w-0 flex-col gap-5 xl:flex-row xl:items-start xl:gap-8">
      <SectionRail
        title={area === 'settings' ? 'Settings' : 'Developers'}
        subtitle={area === 'settings' ? ctx.org.name : `${ctx.workspace.name} workspace`}
        groups={groups}
        base={`${workspace}/${area}`}
        current={current}
        links={area === 'settings' ? [{ label: 'Profile', href: `${workspace}/profile` }] : []}
        {...(badges ? { badges } : {})}
      />
      <div className="min-w-0 flex-1">
        <div
          data-slot="page-header"
          className="mb-5 flex flex-wrap items-end justify-between gap-4"
        >
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
              <h1 className="font-bold font-heading text-2xl leading-[1.15] tracking-[-0.03em]">
                {found?.page.label ?? ''}
              </h1>
              {scope ? (
                <Badge variant="secondary" className="max-w-full" title={scopeText}>
                  <ScopeIcon aria-hidden="true" />
                  <span className="min-w-0 truncate">{scopeText}</span>
                </Badge>
              ) : null}
            </div>
            {found ? (
              <p className="mt-1 max-w-[720px] text-muted-foreground">{found.page.description}</p>
            ) : null}
          </div>
          {actions != null ? <div className="min-w-0 max-w-full">{actions}</div> : null}
        </div>
        {children}
      </div>
    </div>
  );
}
