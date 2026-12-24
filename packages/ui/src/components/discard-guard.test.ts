import { describe, expect, it } from 'vitest';
import { isTypingTarget } from './discard-guard';

const el = (tagName: string, extra: Record<string, unknown> = {}) => ({
  tagName,
  getAttribute: (name: string) => (name === 'role' ? ((extra.role as string) ?? null) : null),
  ...extra,
});

describe('isTypingTarget', () => {
  it('counts text inputs, text areas and editable text', () => {
    expect(isTypingTarget(el('INPUT', { type: 'text' }))).toBe(true);
    expect(isTypingTarget(el('INPUT', { type: 'email' }))).toBe(true);
    expect(isTypingTarget(el('INPUT', { type: 'password' }))).toBe(true);
    expect(isTypingTarget(el('TEXTAREA'))).toBe(true);
    expect(isTypingTarget(el('DIV', { isContentEditable: true }))).toBe(true);
  });
  it('ignores pickers, filters and read-only fields', () => {
    expect(isTypingTarget(el('INPUT', { type: 'checkbox' }))).toBe(false);
    expect(isTypingTarget(el('INPUT', { type: 'radio' }))).toBe(false);
    expect(isTypingTarget(el('INPUT', { type: 'search' }))).toBe(false);
    expect(isTypingTarget(el('INPUT', { type: 'text', role: 'combobox' }))).toBe(false);
    expect(isTypingTarget(el('INPUT', { type: 'text', readOnly: true }))).toBe(false);
    expect(isTypingTarget(el('BUTTON'))).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
});
