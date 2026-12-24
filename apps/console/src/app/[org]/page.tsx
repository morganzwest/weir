// `/[org]`: the organisation's primary workspace (D-88), or 404 if the user is not a member.

import { redirectToDefaultWorkspace } from '../../server/home';

export const dynamic = 'force-dynamic';

export default async function OrganisationPage({ params }: PageProps<'/[org]'>) {
  const { org } = await params;
  await redirectToDefaultWorkspace(org);
  return null;
}
