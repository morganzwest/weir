// One icon per trigger kind (prototype build-pages §2, §2.1, §3.5), shared by the Flows list, the
// New flow cards and the builder's flow panel. Contract matches the Contracts icon in the sidebar
// and command palette.

import type { TriggerKind } from '@weir/schemas';
import {
  CalendarClock,
  CornerDownRight,
  type LucideIcon,
  ScrollText,
  Webhook,
  Zap,
} from 'lucide-react';

export const TRIGGER_ICONS: Readonly<Record<TriggerKind, LucideIcon>> = {
  contract: ScrollText,
  event: Zap,
  webhook: Webhook,
  schedule: CalendarClock,
  // D-245: "Called by a flow".
  flow: CornerDownRight,
};
