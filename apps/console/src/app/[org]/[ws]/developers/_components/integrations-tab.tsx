// Settings > This workspace > Integrations and Hand-offs (D-218, D-219, D-275; moved from
// Developers by D-338): the HubSpot, Microsoft Teams, Stripe and Aircall cards, and the hand-off card on its own
// page, for owners and admins (`api_keys:manage`, like Connections); other members see who to ask.

import type {
  AircallConnectionView,
  HandoffSettingsView,
  HubspotConnectionView,
  StripeConnectionView,
  TeamsTargetView,
} from '@weir/schemas';
import { EmptyState } from '@weir/ui';
import { ShieldAlert } from 'lucide-react';
import {
  BrowseNoMatches,
  BrowseProvider,
  BrowseToolbar,
} from '../../../../../components/browse/browse';
import {
  aircallEntry,
  hubspotEntry,
  stripeEntry,
  teamsEntry,
} from '../../../../../lib/developers/browse-entries';
import {
  type HubspotInstallNotice,
  INTEGRATIONS_COPY,
} from '../../../../../lib/developers/integrations';
import type { TenantParams } from '../../../../../server/tenant-context';
import { AircallCard } from './aircall-card';
import { HandoffCard } from './handoff-card';
import { HubspotCard } from './hubspot-card';
import { StripeCard } from './stripe-card';
import { TeamsCard } from './teams-card';

export function IntegrationsTab({
  params,
  initial,
  hooksBaseUrl,
  oauthAvailable,
  installNotice,
  timeZone,
  renderedAt,
}: {
  params: TenantParams;
  /** Null when the member may not manage integrations (Owner and Admin only). */
  initial: {
    hubspot: HubspotConnectionView[];
    teams: TeamsTargetView[];
    /** D-350. */
    stripe: StripeConnectionView[];
    /** D-351: Aircall connections. */
    aircall: AircallConnectionView[];
  } | null;
  /** Origin of HubSpot webhook URLs (D-238): the hooks host or the public api. */
  hooksBaseUrl: string;
  /** D-242: "Connect with HubSpot" is set up on this Weir. */
  oauthAvailable: boolean;
  /** D-242: how "Connect with HubSpot" went, just after HubSpot sent the person back. */
  installNotice: HubspotInstallNotice | null;
  timeZone: string;
  renderedAt: number;
}) {
  if (!initial) {
    return (
      <EmptyState
        icon={ShieldAlert}
        headingLevel={2}
        title={INTEGRATIONS_COPY.readOnly.title}
        description={INTEGRATIONS_COPY.readOnly.description}
      />
    );
  }
  return (
    // One toolbar for every provider's items (D-341); each card registers its own and hides when
    // the filters leave it nothing to show. New providers add a kind and a card.
    <BrowseProvider
      noun={{ one: 'integration', other: 'integrations' }}
      placeholder="Search by name, account, channel or address"
      kinds={INTEGRATION_KINDS}
      initial={{
        hubspot: initial.hubspot.map(hubspotEntry),
        teams: initial.teams.map(teamsEntry),
        stripe: initial.stripe.map(stripeEntry),
        aircall: initial.aircall.map(aircallEntry),
      }}
    >
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4">
        <p className="min-w-0 max-w-[640px] text-[13.5px] text-muted-foreground">
          {INTEGRATIONS_COPY.intro}
        </p>
        <BrowseToolbar />
        <BrowseNoMatches />
        <HubspotCard
          params={params}
          initial={initial.hubspot}
          hooksBaseUrl={hooksBaseUrl}
          oauthAvailable={oauthAvailable}
          installNotice={installNotice}
          timeZone={timeZone}
          renderedAt={renderedAt}
        />
        <TeamsCard
          params={params}
          initial={initial.teams}
          timeZone={timeZone}
          renderedAt={renderedAt}
        />
        <StripeCard
          params={params}
          initial={initial.stripe}
          hooksBaseUrl={hooksBaseUrl}
          timeZone={timeZone}
          renderedAt={renderedAt}
        />
        <AircallCard
          params={params}
          initial={initial.aircall}
          hooksBaseUrl={hooksBaseUrl}
          timeZone={timeZone}
          renderedAt={renderedAt}
        />
      </div>
    </BrowseProvider>
  );
}

const INTEGRATION_KINDS = [
  { key: 'hubspot', label: 'HubSpot' },
  { key: 'teams', label: 'Microsoft Teams' },
  { key: 'stripe', label: 'Stripe' },
  { key: 'aircall', label: 'Aircall' },
];

/** Settings > Hand-off rules: who a handed-off conversation goes to (D-275). */
export function HandoffsTab({
  params,
  initial,
}: {
  params: TenantParams;
  /** Null when the member may not manage hand-offs (Owner and Admin only). */
  initial: HandoffSettingsView | null;
}) {
  if (!initial) {
    return (
      <EmptyState
        icon={ShieldAlert}
        headingLevel={2}
        title="Only owners and admins can change hand-offs"
        description="Ask an owner or admin of your organisation to change who receives hand-offs."
      />
    );
  }
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4">
      <HandoffCard params={params} initial={initial} />
    </div>
  );
}
