// First-run set-up (FR-01, ADR 0004). The installer prints /setup?token=..., the only way to create
// the install's Owner. Without the right token there is no form, so a stranger who finds a new
// server cannot claim it. Once an organisation exists every link gets the same answer.

import { hasSetUpToken, isSetUpToken, isSignUpOpen } from '@weir/core';
import { Button } from '@weir/ui';
import { Check, Lock, Unlink } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { getIdentity } from '../../../server/identity';
import { AUTH_BUTTON, AuthHeading, AuthIcon, AuthStep } from '../_components/fields';
import { redirectIfSignedIn } from '../_components/redirect-if-signed-in';
import { SetUpForm } from './set-up-form';

export const metadata: Metadata = { title: 'Set up Weir', referrer: 'no-referrer' };
export const dynamic = 'force-dynamic';

type Search = Promise<Record<string, string | string[] | undefined>>;

export default async function SetUpPage({ searchParams }: { searchParams: Search }) {
  await redirectIfSignedIn();
  const { token } = await searchParams;
  if (!(await isSignUpOpen())) {
    return (
      <AuthStep>
        <AuthIcon>
          <Check aria-hidden="true" />
        </AuthIcon>
        <AuthHeading
          title="This server is already set up"
          subtitle="The set-up link works only once. Sign in, or ask an owner or admin for an invitation."
        />
        <Button asChild size="lg" className={AUTH_BUTTON}>
          <Link href="/sign-in">Sign in</Link>
        </Button>
      </AuthStep>
    );
  }

  const { baseUrl } = getIdentity();
  if (typeof token === 'string' && isSetUpToken(token)) {
    return <SetUpForm token={token} host={new URL(baseUrl).host} />;
  }
  const wrong = token !== undefined && token !== '';
  return (
    <AuthStep>
      <AuthIcon>{wrong ? <Unlink aria-hidden="true" /> : <Lock aria-hidden="true" />}</AuthIcon>
      {wrong ? (
        <AuthHeading
          title="This set-up link does not work"
          subtitle="Part of it may be missing. Copy the whole link from the installer and open it again."
        />
      ) : (
        <AuthHeading
          title="This server is not set up yet"
          subtitle="Whoever installed Weir has a one-time set-up link. Open that link to create the first account."
        />
      )}
      <FindTheLink link={`${baseUrl}/setup?token=…`} hasToken={hasSetUpToken()} />
    </AuthStep>
  );
}

function Setting({ children }: { children: ReactNode }) {
  return <code className="wa-mono text-[13px] text-[var(--wa-ink)]">{children}</code>;
}

/** Where the person who installed the server finds the link. Says nothing secret. */
function FindTheLink({ link, hasToken }: { link: string; hasToken: boolean }) {
  return (
    <section
      aria-label="Did you install this server?"
      className="rounded-xl border p-3.5 text-[var(--wa-muted)] text-sm leading-[1.55]"
    >
      <h2 className="mb-1 font-semibold text-[var(--wa-ink)]">Did you install this server?</h2>
      <p>
        {hasToken ? (
          'The installer printed the link when it finished:'
        ) : (
          <>
            Set <Setting>WEIR_SETUP_TOKEN</Setting> on the server to at least 32 random characters
            and restart Weir. Then open:
          </>
        )}
      </p>
      <code className="wa-mono my-2 block rounded-lg bg-[var(--wa-subtle)] px-2.5 py-2 text-[12.5px] text-[var(--wa-ink)] [overflow-wrap:anywhere]">
        {link}
      </code>
      <p>
        {hasToken ? (
          <>
            If you no longer have it, add the value of <Setting>WEIR_SETUP_TOKEN</Setting> from the
            server’s .env file after “token=”.
          </>
        ) : (
          'Put the same characters after “token=”.'
        )}
      </p>
    </section>
  );
}
