import { needsSetUp } from '@weir/core';
import { redirect } from 'next/navigation';

/** Before set-up there is nobody to sign in: /setup says how to begin (FR-01, ADR 0004). */
export async function redirectIfNotSetUp(): Promise<void> {
  if (await needsSetUp()) redirect('/setup');
}
