// Better Auth HTTP routes under /api/auth (session, sign-in, verification, reset). Sign-up and
// the organization plugin's routes answer 404 (D-81); the console's forms use server actions.
import { toNextJsHandler } from 'better-auth/next-js';
import { getIdentity } from '../../../../server/identity';

export const dynamic = 'force-dynamic';

const handler = (request: Request) => getIdentity().auth.handler(request);

export const { GET, POST } = toNextJsHandler(handler);
