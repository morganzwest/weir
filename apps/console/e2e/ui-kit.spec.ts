import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';

// BUILD_PLAN T0.7: `/_ui` shows every component in light and dark, and axe is clean in both.

const THEMES = ['light', 'dark'] as const;

/**
 * Runs axe on the whole page, or only on `include` (a selector). Menus and listboxes are scanned on
 * their own: while one is open Radix marks the rest of the page aria-hidden and traps focus in the
 * popup, which axe reports as page-level issues (aria-hidden-focus, no main landmark, no h1) that
 * a closed page does not have.
 */
async function expectNoAxeViolations(page: Page, include?: string) {
  const builder = new AxeBuilder({ page });
  if (include) builder.include(include);
  const { violations } = await builder.analyze();
  const summary = violations.map((violation) => ({
    rule: violation.id,
    impact: violation.impact,
    targets: violation.nodes.map((node) => node.target.join(' ')),
  }));
  expect(summary).toEqual([]);
}

async function openKit(page: Page, theme: (typeof THEMES)[number]) {
  await page.goto(`/_ui?theme=${theme}`);
  await expect(page.getByRole('heading', { level: 1, name: 'UI kit' })).toBeVisible();
  // The server HTML shows the buttons before React attaches their handlers; a click in that
  // window is lost, so wait for the gallery to mark itself hydrated.
  await expect(page.locator('[data-hydrated]')).toHaveCount(1);
  if (theme === 'dark') await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  else await expect(page.locator('html')).not.toHaveClass(/\bdark\b/);
}

test.describe('UI kit page', () => {
  // Overlays fade and zoom in; with reduced motion they settle at once, so contrast checks see
  // final colours. Motion itself is covered by the last two tests.
  test.use({ reducedMotion: 'reduce' });

  for (const theme of THEMES) {
    test(`has no axe violations in ${theme} theme`, async ({ page }) => {
      await openKit(page, theme);
      await expectNoAxeViolations(page);
    });

    test(`has no axe violations in open overlays in ${theme} theme`, async ({ page }) => {
      // Five overlays and five axe scans of the whole gallery: about 10 s alone, and more than
      // the default 30 s while the other workers scan the same page on the one `next dev`.
      test.setTimeout(90_000);
      await openKit(page, theme);

      await page.getByTestId('open-dialog').click();
      await expect(page.getByRole('dialog', { name: 'Revoke this API key?' })).toBeVisible();
      await expectNoAxeViolations(page);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);

      await page.getByTestId('open-sheet').click();
      await expect(page.getByRole('dialog', { name: 'guest.checkin.early_request' })).toBeVisible();
      await expectNoAxeViolations(page);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);

      await page.getByTestId('open-menu').click();
      await expect(page.getByRole('menu')).toBeVisible();
      await expectNoAxeViolations(page, '[role="menu"]');
      await page.keyboard.press('Escape');
      await expect(page.getByRole('menu')).toHaveCount(0);

      await page.getByRole('combobox', { name: 'Role' }).click();
      await expect(page.getByRole('listbox')).toBeVisible();
      await expectNoAxeViolations(page, '[role="listbox"]');
      await page.keyboard.press('Escape');

      await page.getByTestId('open-palette').click();
      await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
      await expectNoAxeViolations(page);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    });
  }

  test('switches theme from the page toolbar', async ({ page }) => {
    await openKit(page, 'light');
    await page.getByTestId('theme-dark').click();
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
    await expect(page.getByTestId('theme-dark')).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId('theme-light').click();
    await expect(page.locator('html')).not.toHaveClass(/\bdark\b/);
  });

  test('shows every status with an icon and a word', async ({ page }) => {
    await openKit(page, 'light');
    const badges = page.getByRole('list', { name: 'Every status' }).getByRole('listitem');
    await expect(badges).toHaveCount(32);
    for (const badge of await badges.all()) {
      await expect(badge.locator('svg[aria-hidden="true"]')).toHaveCount(1);
      await expect(badge).not.toHaveText('');
    }
  });

  test('stops animation when reduced motion is requested', async ({ page }) => {
    await openKit(page, 'light');
    const dot = page.getByTestId('live-dot').locator('span').first();
    const duration = await dot.evaluate((el) => getComputedStyle(el).animationDuration);
    expect(Number.parseFloat(duration)).toBeLessThan(0.001);
  });
});

test.describe('UI kit motion', () => {
  test.use({ reducedMotion: 'no-preference' });

  test('pulses the live dot', async ({ page }) => {
    await openKit(page, 'light');
    const dot = page.getByTestId('live-dot').locator('span').first();
    const style = await dot.evaluate((el) => {
      const computed = getComputedStyle(el);
      return { name: computed.animationName, duration: computed.animationDuration };
    });
    expect(style).toEqual({ name: 'live-pulse', duration: '1.6s' });
  });

  test('flashes a new table row once', async ({ page }) => {
    await openKit(page, 'light');
    await page.getByTestId('add-row').click();
    const row = page.getByRole('row').nth(1);
    await expect(row).toContainText('guest.message.received');
    const style = await row.evaluate((el) => {
      const computed = getComputedStyle(el);
      return {
        name: computed.animationName,
        duration: computed.animationDuration,
        iterations: computed.animationIterationCount,
      };
    });
    expect(style).toEqual({ name: 'flash', duration: '1.4s', iterations: '1' });
  });
});
