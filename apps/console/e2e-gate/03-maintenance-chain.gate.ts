import { expect, test } from '@playwright/test';
import {
  CHAIN,
  literal,
  live,
  newGuest,
  newPage,
  OWNER,
  openPlayground,
  partnerRequests,
  runReaches,
  SLOW,
  say,
  signIn,
  sql,
  startedRun,
} from './gate';

// Release gate journey 3 (SPEC §12 item 1; FR-23, FR-61, FR-73; T4.3, D-134; prototype
// sim-engine "await reply" chain): the guest reports a fault; Guest Experience calls
// guest.issue.report; "Maintenance triage" classifies it, raises a work order, emits
// maintenance.dispatch.requested and waits for maintenance.dispatch.confirmed in its correlation.
// "Contractor dispatch" starts from that event, chooses a contractor, books it through the SMS
// gateway (the partner stub, D-138) and emits the confirmation, which resumes the waiting triage
// run in the publish transaction; triage asks Guest Experience to update the guest, and "Guest
// reply" sends the update into the conversation.

test('journey 3: maintenance triage waits for the dispatch confirmation, then completes', async ({
  browser,
}) => {
  test.setTimeout(420_000);
  const page = await newPage(browser);
  const base = await signIn(page, OWNER);
  const guest = newGuest('Jonas Weber', 'Shoreditch 2.03');
  const report = "The heating isn't working and it's freezing.";

  const log = await openPlayground(page, base, guest);
  await say(page, log, report);
  const triageId = await startedRun(log, 'guest.issue.report', 'Maintenance triage');
  await expect(
    log.locator('[data-kind="bot"]', {
      hasText: "I'm sorry about that, Jonas. I've reported it to maintenance",
    }),
  ).toBeVisible(CHAIN);

  // The triage run completes only after the other flow confirmed the dispatch.
  await runReaches(triageId, 'completed');
  const [triage] = sql<{ correlation_id: string }>(
    `select correlation_id from runs where id = ${literal(triageId)}`,
  );
  const correlation = literal(triage?.correlation_id ?? '');
  const runs = sql<{ id: string; flow: string; status: string; hop: number }>(
    `select r.id, f.name as flow, r.status, r.hop from runs r join flows f on f.id = r.flow_id
      where r.correlation_id = ${correlation} order by r.created_at`,
  );
  const dispatch = runs.find((r) => r.flow === 'Contractor dispatch');
  expect(dispatch?.status).toBe('completed');
  expect(runs.find((r) => r.flow === 'Guest reply')?.status).toBe('completed');

  // The wait step: parked on the confirmation, resumed by the dispatch flow's event.
  const [wait] = sql<{
    status: string;
    output: { event?: string; eventId?: string; data?: { workOrderId?: string } };
  }>(`select status, output from steps where run_id = ${literal(triageId)} and node_id = 'n5'`);
  expect(wait?.status).toBe('completed');
  expect(wait?.output?.event).toBe('maintenance.dispatch.confirmed');
  const workOrderId = wait?.output?.data?.workOrderId ?? '';
  expect(workOrderId).not.toBe('');
  const [confirmed] = sql<{ id: string; source: string }>(
    `select id, source->>'kind' as source from events
      where correlation_id = ${correlation} and name = 'maintenance.dispatch.confirmed'`,
  );
  expect(confirmed?.source).toBe('flow');
  expect(wait?.output?.eventId).toBe(confirmed?.id);
  // The contractor was booked once through the SMS gateway, with the step's idempotency key.
  const booked = partnerRequests().filter(
    (r) => r.host === 'api.sms-gateway.example' && r.path === '/v1/messages',
  );
  expect(booked.some((r) => r.idempotencyKey?.startsWith(dispatch?.id ?? '-'))).toBe(true);

  // The guest is told, in the same conversation.
  await expect(
    log.locator('[data-kind="bot"]', { hasText: 'Hi Jonas, thanks for flagging this.' }),
  ).toBeVisible(CHAIN);
  await expect(
    log.locator('[data-kind="bot"]', { hasText: `Your reference is ${workOrderId}.` }),
  ).toBeVisible();

  // The Run page shows the wait step and the chain.
  await page.goto(`${base}/runs/${triageId}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Maintenance triage' })).toBeVisible(
    SLOW,
  );
  await live(page);
  const steps = page.getByRole('list', { name: 'Steps' });
  await expect(steps).toContainText('Await dispatch confirmation');
  await expect(steps).toContainText('Ask Guest Experience to update guest');
  await expect(steps).toContainText('Run completed at', SLOW);
  const trace = page.getByTestId('causation-trace');
  await expect(trace).toContainText('Contractor dispatch', SLOW);
  await expect(trace).toContainText('maintenance.dispatch.confirmed');
  await page.context().close();
});
