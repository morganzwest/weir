// The console's wiring for invite emails (T7.5, D-67, D-163): the members services render the
// invitation through @weir/auth's template and send it with the console's SMTP sender. The
// link's origin is BETTER_AUTH_URL. Addresses and bodies are never logged.

import { invitationEmail } from '@weir/auth';
import type { InvitationEmail, MembersDeps } from '@weir/core';
import { getIdentity } from './identity';

export function membersDeps(): MembersDeps {
  const { sendEmail, baseUrl } = getIdentity();
  return {
    baseUrl,
    sendInvitation: (email: InvitationEmail) => sendEmail(invitationEmail(email)),
  };
}
