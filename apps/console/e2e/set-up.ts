// Creates an organisation through the first-run set-up page (/setup, FR-01, ADR 0004) and leaves its
// Owner signed in on Overview. The suite's server allows many organisations (WEIR_ORGANISATIONS), so
// one set-up token works for every spec; a real install's link works once.

import { expect, type Page } from '@playwright/test';

export const SETUP_TOKEN =
  process.env.WEIR_SETUP_TOKEN ?? 'e2e-only-setup-token-0123456789abcdef0123456789';
export const SETUP_PATH = `/setup?token=${SETUP_TOKEN}`;

/** `next dev` may compile the page, the action and Overview first. */
const SLOW = { timeout: 30_000 };

export interface NewOrganisation {
  name: string;
  email: string;
  password: string;
  organisation: string;
}

/**
 * React's development build times server components with `performance.measure`, and that throws "cannot
 * have a negative time stamp" when a page redirects while it renders. Next then covers the page with
 * its error overlay, which takes every click. Neither exists in production. Ignores that error only.
 */
async function ignoreNegativeTimings(page: Page): Promise<void> {
  await page.context().addInitScript(() => {
    const measure = performance.measure.bind(performance);
    performance.measure = (...args: Parameters<Performance['measure']>) => {
      try {
        return measure(...args);
      } catch (error) {
        if (!String(error).includes('negative time stamp')) throw error;
        return measure(args[0]);
      }
    };
  });
}

/** Fills in and sends the form; the caller says where it should lead. */
export async function submitSetUp(page: Page, input: NewOrganisation): Promise<void> {
  await ignoreNegativeTimings(page);
  await page.goto(SETUP_PATH);
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('form')).some((form) =>
      Object.keys(form).some((key) => key.startsWith('__react')),
    ),
  );
  await page.getByLabel('Full name').fill(input.name);
  await page.getByLabel('Work email').fill(input.email);
  await page.getByLabel('Password', { exact: true }).fill(input.password);
  await page.getByLabel('Organisation name').fill(input.organisation);
  await page.getByRole('button', { name: 'Create organisation' }).click();
}

export async function setUpOrganisation(page: Page, input: NewOrganisation): Promise<void> {
  await submitSetUp(page, input);
  await expect(page).toHaveURL(/\/[a-z0-9-]+\/ws_[0-9a-z]{26}\/overview$/, SLOW);
}
