import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Progress } from './progress';

const html = (value: number | null | undefined) =>
  renderToStaticMarkup(<Progress value={value} aria-label="Budget used" />);

afterEach(() => vi.restoreAllMocks());

describe('Progress', () => {
  it.each([
    [40, '40', '-60%'],
    [0, '0', '-100%'],
    [100, '100', '-0%'],
    [150, '100', '-0%'],
    [-20, '0', '-100%'],
    [Number.NaN, '0', '-100%'],
  ])('renders %d as aria-valuenow %s and an indicator at translateX(%s)', (value, now, shift) => {
    const markup = html(value);
    expect(markup).toContain(`aria-valuenow="${now}"`);
    expect(markup).toContain('aria-valuemax="100"');
    expect(markup).toContain(`translateX(${shift})`);
  });

  it('passes an over-budget value to Radix without a range error', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(html(250)).toContain('data-state="complete"');
    expect(error).not.toHaveBeenCalled();
  });

  it('stays indeterminate without a value', () => {
    const markup = html(undefined);
    expect(markup).toContain('data-state="indeterminate"');
    expect(markup).not.toContain('aria-valuenow');
  });
});
