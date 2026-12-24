import { expect, test } from '@playwright/test';
import {
  APPROVER,
  CHAIN,
  literal,
  newGuest,
  newPage,
  OWNER,
  openApproval,
  openPlayground,
  partnerRequests,
  runReaches,
  SLOW,
  say,
  signIn,
  sql,
  startedRun,
} from './gate';

// Release gate journey 4 (SPEC §12 item 1; FR-80..84, D-132, D-135): refund with rejection. The
// guest asks for a refund; Guest Experience calls billing.refund.request; "Refund request"
// calculates the eligible amount, the agent recommends, and "Finance approval" parks the run.
// Tom Hughes (Approver) rejects it: the inbox refuses a rejection without a comment, then records
// it with one. The run takes the rejected branch ("Tell guest refund is declined"), no refund is
// sent to the payment provider, and the guest is told in the conversation.

test('journey 4: refund rejected with a comment, the rejected branch runs, the guest is told', async ({
  browser,
}) => {
  test.setTimeout(420_000);
  const guestPage = await newPage(browser);
  const base = await signIn(guestPage, OWNER);
  const guest = newGuest('Sofia Russo', 'Old Street 6.01');
  const ask = 'We left a night early because of a family emergency. Can we get a refund?';
  const refundsBefore = partnerRequests().filter((r) => r.host === 'api.payments.example').length;

  const log = await openPlayground(guestPage, base, guest);
  await say(guestPage, log, ask);
  const runId = await startedRun(log, 'billing.refund.request', 'Refund request');
  await expect(
    log.locator('[data-kind="bot"]', {
      hasText:
        "I'm sorry to hear that, Sofia. I've passed your refund request to our Finance team, who review every refund.",
    }),
  ).toBeVisible(CHAIN);
  await runReaches(runId, 'waiting');

  // The approver rejects in the inbox; a rejection needs a reason.
  const approverPage = await newPage(browser);
  await signIn(approverPage, APPROVER);
  const detail = await openApproval(approverPage, base, runId);
  await expect(detail).toContainText('Finance approval');
  await expect(detail).toContainText(guest.reservationId);
  await expect(detail.locator('[data-recommendation]')).toContainText('recommend_full');
  const comment = detail.getByLabel(
    'Comment (kept with the approval; only a fingerprint goes on the ledger)',
  );
  await detail.getByRole('button', { name: 'Reject' }).click();
  await expect(detail).toContainText(
    'Add a reason so the guest reply and audit trail explain the decision.',
  );
  await expect(comment).toHaveAttribute('aria-invalid', 'true');
  await expect(comment).toBeFocused();
  await comment.fill('Outside the cancellation window in policy §2.');
  await detail.getByRole('button', { name: 'Reject' }).click();
  await expect(
    approverPage.locator('[data-sonner-toast]').filter({ hasText: 'Rejected' }),
  ).toContainText('Decision recorded on the ledger.', SLOW);

  // The rejected branch runs; nothing reaches the payment provider.
  await runReaches(runId, 'completed');
  const steps = sql<{ node_id: string; port: string | null }>(
    `select node_id, port from steps where run_id = ${literal(runId)} and status = 'completed'`,
  );
  expect(steps.find((s) => s.node_id === 'n4')?.port).toBe('rejected');
  expect(steps.map((s) => s.node_id)).toContain('n7');
  expect(steps.map((s) => s.node_id)).not.toEqual(expect.arrayContaining(['n5']));
  expect(partnerRequests().filter((r) => r.host === 'api.payments.example')).toHaveLength(
    refundsBefore,
  );
  const [approval] = sql<{ status: string; comment: string; decided_by_name: string }>(
    `select a.status, a.comment, u.name as decided_by_name
       from approvals a join users u on u.id = a.decided_by where a.run_id = ${literal(runId)}`,
  );
  expect(approval).toEqual({
    status: 'rejected',
    comment: 'Outside the cancellation window in policy §2.',
    decided_by_name: 'Tom Hughes',
  });
  // The ledger anchors the comment by hash and never copies it (D-132).
  const [entry] = sql<{ summary: string; payload: string }>(
    `select summary, payload::text as payload from ledger_entries
      where type = 'approval.rejected' and payload->>'runId' = ${literal(runId)}`,
  );
  expect(entry?.payload).not.toContain('cancellation window');
  expect(entry?.summary).not.toContain('cancellation window');

  // The guest is told, in the same conversation.
  await expect(
    log.locator('[data-kind="bot"]', {
      hasText:
        "Hi Sofia, I'm sorry, we're not able to refund this under our cancellation policy (§2).",
    }),
  ).toBeVisible(CHAIN);

  // Decided tab shows the rejection with the comment.
  await approverPage.getByRole('tab', { name: /^Decided/ }).click();
  const decided = approverPage.getByRole('list', { name: 'Decided approvals' });
  await expect(decided.getByRole('button').first()).toContainText('Rejected', SLOW);
  await approverPage.context().close();
  await guestPage.context().close();
});
