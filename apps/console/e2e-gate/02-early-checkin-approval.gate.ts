import { expect, test } from '@playwright/test';
import {
  APPROVER,
  CHAIN,
  literal,
  morningSlot,
  newPage,
  OWNER,
  openApproval,
  openPlayground,
  runReaches,
  SLOW,
  say,
  signIn,
  sql,
  startedRun,
} from './gate';

// Release gate journey 2 (SPEC §12 item 1; FR-73, FR-80..84; prototype agents-pages §3, sim-engine
// §2.9): the Playground early check-in with approval and reply. The guest asks to arrive before
// 12:00; Guest Experience retrieves the check-in policy and calls guest.checkin.early_request; the
// "Early check-in request" run's policy step decides approve_with_fee (D-138), so the condition
// sends it to "Duty manager sign-off" and the run parks. Tom Hughes (Approver) approves it in the
// Approvals inbox in his own browser; the run resumes, updates the arrival time and hands back to
// Guest Experience, and the guest gets the fee reply in the same conversation.

test('journey 2: Playground early check-in, approval in the inbox, the guest gets the reply', async ({
  browser,
}) => {
  test.setTimeout(420_000);
  const guestPage = await newPage(browser);
  const base = await signIn(guestPage, OWNER);
  // A sample guest: "Update arrival time" changes the reservation in the PMS stub, so it must
  // exist. Before noon, so the fee applies and a person signs it off; a new time every run.
  const guest = {
    name: 'Amelia Hart',
    reservationId: 'AA-24811',
    unit: 'Shoreditch 4.12',
    sample: true,
  };
  const time = morningSlot();
  const ask = `Can we check in early at ${time}?`;

  // 1. The guest asks; the agent calls the contract; the run starts.
  const log = await openPlayground(guestPage, base, guest);
  await say(guestPage, log, ask);
  await expect(log.locator('[data-icon="retrieval"]').first()).toContainText(
    'Check-in policy',
    CHAIN,
  );
  const runId = await startedRun(log, 'guest.checkin.early_request', 'Early check-in request');
  await expect(
    log.locator('[data-kind="bot"]', {
      hasText: `Thanks Amelia! I've asked our operations team about checking in at ${time}. I'll message you here as soon as it's confirmed.`,
    }),
  ).toBeVisible(CHAIN);

  // 2. The run parks at the approval after the policy step decided approve_with_fee.
  await runReaches(runId, 'waiting');
  const [decision] = sql<{ decision: string }>(
    `select output->>'decision' as decision from steps
      where run_id = ${literal(runId)} and node_id = 'n4' and status = 'completed'`,
  );
  expect(decision?.decision).toBe('approve_with_fee');

  // 3. A person approves it in the Approvals inbox (another browser, the Approver role).
  const approverPage = await newPage(browser);
  await signIn(approverPage, APPROVER);
  const detail = await openApproval(approverPage, base, runId);
  await expect(detail.getByRole('heading', { level: 2 })).toHaveText(
    'Early check-in needs sign-off',
  );
  await expect(detail).toContainText('Amelia Hart');
  await expect(detail).toContainText('Duty manager sign-off');
  await expect(detail.locator('[data-recommendation]')).toContainText('approve_with_fee');
  await expect(detail).toContainText(guest.reservationId);
  await detail
    .getByLabel('Comment (kept with the approval; only a fingerprint goes on the ledger)')
    .fill('Housekeeping can turn it round by then.');
  await detail.getByRole('button', { name: 'Approve' }).click();
  await expect(
    approverPage.locator('[data-sonner-toast]').filter({ hasText: 'Approved' }),
  ).toContainText('Decision recorded on the ledger.', SLOW);

  // 4. The run resumes on the approved port and completes; the reply chain runs.
  await runReaches(runId, 'completed');
  const steps = sql<{ name: string }>(
    `select s.node_id as name from steps s where s.run_id = ${literal(runId)} and s.status = 'completed' order by s.node_id`,
  ).map((s) => s.name);
  expect(steps).toEqual(expect.arrayContaining(['n6', 'n7', 'n8']));
  expect(steps).not.toContain('n9');

  // 5. The guest gets the reply in the same conversation (live, no reload).
  await expect(
    log.locator('[data-kind="bot"]', {
      hasText: `Hi Amelia, we can welcome you early at ${time}. Arrivals before 12:00 carry a £25 fee, which we've added to your booking.`,
    }),
  ).toBeVisible(CHAIN);

  // The decision is on the ledger, attributed to the approver, with no guest words in it.
  const [entry] = sql<{ type: string; actor: string; summary: string }>(
    `select type, actor->>'label' as actor, summary from ledger_entries
      where subject->>'kind' = 'approval' and type = 'approval.granted'
        and payload->>'runId' = ${literal(runId)}`,
  );
  expect(entry?.actor).toBe('Tom Hughes');
  expect(entry?.summary ?? '').not.toContain('Housekeeping');
  await approverPage.context().close();
  await guestPage.context().close();
});
