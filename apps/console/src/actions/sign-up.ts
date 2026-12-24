'use server';

// The four-step sign-up wizard's submit (T7.5, FR-01, FR-121, auth.md §7, D-02, D-03, D-35,
// D-163). Steps 1 and 2 are `signUpSchema` (account and organisation); steps 3 and 4 are
// `signUpExtrasSchema` (provider keys and teammates). Every entered key is tested through the
// adapters before anything is created (auth#12): a failing key sends the wizard back to step 3.
// The organisation, workspace, Owner membership and the teammates' invitations are one
// transaction; keys are saved after it through the providers service (`provider.connected`).
// Invite emails wait until the owner verifies their address (verify-email page). An address that
// already has an account sees the same screen and gets the D-84 email; nothing else happens.
// Once the install has its organisation every attempt is refused (ADR 0004): here before any key is
// tested, and again inside signUpOwner's transaction, which settles two people finishing together.

import { clientIp, existingAccountEmail, isPasswordBreached } from '@weir/auth';
import { connectProvider, createSignUpInvitations, isSignUpOpen, signUpOwner } from '@weir/core';
import {
  AUTH_COPY,
  isWeirError,
  PROVIDER_LABELS,
  providerApiKeySchema,
  type SignUpProvider,
  signUpExtrasSchema,
  signUpSchema,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { headers } from 'next/headers';
import { getIdentity } from '../server/identity';
import { providerKeyDeps } from '../server/model-providers';

export type SignUpWizardResult =
  | { ok: true; email: string }
  | {
      ok: false;
      /** The first step with an error (1 to 4), so the wizard can go back to it. */
      step?: number;
      formError?: string;
      fieldErrors?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({ component: 'sign-up' });

const STEP_OF_FIELD: Record<string, number> = {
  name: 1,
  email: 1,
  password: 1,
  terms: 1,
  organisationName: 2,
};

function issuesToFields(issues: readonly { path: readonly PropertyKey[]; message: string }[]) {
  const fields: Record<string, string> = {};
  for (const issue of issues) {
    const key = issue.path.map(String).join('.');
    if (key && !(key in fields)) fields[key] = issue.message;
  }
  return fields;
}

const KEY_TEST_TIMEOUT_MS = 15_000;

/** Tests each entered key; returns field errors keyed `key.{provider}`. */
async function testKeys(
  keys: { provider: SignUpProvider; apiKey: string }[],
): Promise<Record<string, string>> {
  const errors: Record<string, string> = {};
  const { keyTesters } = providerKeyDeps();
  await Promise.all(
    keys.map(async ({ provider, apiKey }) => {
      const format = providerApiKeySchema.safeParse(apiKey);
      if (!format.success) {
        errors[`key.${provider}`] = format.error.issues[0]?.message ?? 'Check the key.';
        return;
      }
      try {
        await keyTesters[provider].testKey(format.data, {
          signal: AbortSignal.timeout(KEY_TEST_TIMEOUT_MS),
        });
      } catch (error) {
        errors[`key.${provider}`] =
          isWeirError(error) && error.code === 'provider_error'
            ? error.detail
            : `${PROVIDER_LABELS[provider]} did not accept the key. Check it, or leave it empty and add it later.`;
      }
    }),
  );
  return errors;
}

export async function signUpWizardAction(input: unknown): Promise<SignUpWizardResult> {
  const raw = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const { providers, invites, ...account } = raw;
  const parsedAccount = signUpSchema.safeParse(account);
  const parsedExtras = signUpExtrasSchema.safeParse({ providers, invites });
  if (!parsedAccount.success || !parsedExtras.success) {
    const fieldErrors = {
      ...(parsedAccount.success ? {} : issuesToFields(parsedAccount.error.issues)),
      ...(parsedExtras.success ? {} : issuesToFields(parsedExtras.error.issues)),
    };
    const steps = Object.keys(fieldErrors).map((key) =>
      key.startsWith('invites') ? 4 : key.startsWith('providers') ? 3 : (STEP_OF_FIELD[key] ?? 1),
    );
    return { ok: false, step: Math.min(...steps, 4), fieldErrors };
  }
  const data = parsedAccount.data;
  const extras = parsedExtras.data;
  const { auth, throttle, breachCheck, baseUrl, sendEmail, newOrgRequiresMfa } = getIdentity();
  const requestHeaders = await headers();

  try {
    if (await throttle.hit('signUpIp', clientIp(requestHeaders))) {
      return { ok: false, formError: AUTH_COPY.signUpLimited };
    }
    if (!(await isSignUpOpen())) return { ok: false, formError: AUTH_COPY.signUpClosed };
    if (await isPasswordBreached(data.password, { enabled: breachCheck, logger })) {
      return { ok: false, step: 1, fieldErrors: { password: AUTH_COPY.passwordBreached } };
    }
    const keys = extras.providers.filter((p) => p.apiKey !== '');
    const keyErrors = await testKeys(keys);
    if (Object.keys(keyErrors).length > 0) return { ok: false, step: 3, fieldErrors: keyErrors };

    const context = await auth.$context;
    const result = await signUpOwner(data, {
      hashPassword: (p) => context.password.hash(p),
      requireMfa: newOrgRequiresMfa,
      afterProvision: async (tx, created) => {
        await createSignUpInvitations(
          tx,
          created,
          { name: data.name, email: data.email },
          extras.invites,
        );
      },
    });

    if (result.kind === 'closed') return { ok: false, formError: AUTH_COPY.signUpClosed };
    if (result.kind === 'created') {
      logger.info(
        {
          orgId: result.orgId,
          userId: result.userId,
          invites: extras.invites.length,
          keys: keys.length,
        },
        'organisation created',
      );
      const tenant = {
        orgId: result.orgId,
        workspaceIds: [result.workspaceId],
        userId: result.userId,
        actor: { kind: 'user', id: result.userId, label: data.name },
      };
      for (const { provider, apiKey } of keys) {
        try {
          await connectProvider({ tenant, role: 'owner' }, { provider, apiKey }, providerKeyDeps());
        } catch (error) {
          // Tested a moment ago; the owner can connect it from Settings > Model providers.
          logger.warn(
            {
              orgId: result.orgId,
              provider,
              err: error instanceof Error ? { name: error.name } : {},
            },
            'provider key from sign-up not saved',
          );
        }
      }
      await auth.api.sendVerificationEmail({
        body: { email: data.email },
        headers: requestHeaders,
      });
    } else if (!(await throttle.hit('verificationEmail', data.email))) {
      const user = result.userId ? await context.internalAdapter.findUserById(result.userId) : null;
      await sendEmail(
        existingAccountEmail({
          to: data.email,
          name: user?.name ?? data.name,
          signInUrl: `${baseUrl}/sign-in`,
          forgotUrl: `${baseUrl}/forgot-password`,
        }),
      );
    }
    return { ok: true, email: data.email };
  } catch (error) {
    logger.error(
      { action: 'sign-up', err: error instanceof Error ? { name: error.name } : {} },
      'sign-up failed',
    );
    return { ok: false, formError: AUTH_COPY.somethingWentWrong };
  }
}
