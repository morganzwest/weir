// `/`: signed-in users go to the overview of their default workspace (T1.2, D-88); signed-out
// visitors go to sign-in. A user without any active membership gets an explanation instead.

import { Button } from '@weir/ui';
import { Building2 } from 'lucide-react';
import Link from 'next/link';
import { redirectToDefaultWorkspace } from '../server/home';
import { CentredState } from './_components/centred-state';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  await redirectToDefaultWorkspace();
  return (
    <CentredState
      icon={Building2}
      title="No organisation yet"
      description="You’re not a member of any organisation. Ask an owner or admin to invite you, then open the link in their email."
      action={
        <Button asChild variant="outline">
          <Link href="/sign-out">Sign out</Link>
        </Button>
      }
    />
  );
}
