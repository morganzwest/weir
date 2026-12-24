import { describe, expect, it } from 'vitest';
import {
  clampInspectorWidth,
  INSPECTOR_DEFAULT_WIDTH,
  INSPECTOR_MIN_WIDTH,
  inspectorMaxWidth,
  inspectorWidthForDrag,
  inspectorWidthForKey,
  parseInspectorWidth,
} from './inspector-width';

describe('inspector width', () => {
  it('caps at 45% of the viewport and never goes below the minimum', () => {
    expect(inspectorMaxWidth(2000)).toBe(900);
    expect(inspectorMaxWidth(1441)).toBe(648);
    // A viewport so narrow that 45% is under the minimum still allows the minimum.
    expect(inspectorMaxWidth(500)).toBe(INSPECTOR_MIN_WIDTH);
  });

  it('clamps a width into range and rounds it', () => {
    expect(clampInspectorWidth(340, 1440)).toBe(340);
    expect(clampInspectorWidth(120, 1440)).toBe(INSPECTOR_MIN_WIDTH);
    expect(clampInspectorWidth(1200, 1440)).toBe(648);
    expect(clampInspectorWidth(412.6, 1440)).toBe(413);
    expect(clampInspectorWidth(Number.NaN, 1440)).toBe(INSPECTOR_DEFAULT_WIDTH);
  });

  it('re-clamps when the window shrinks', () => {
    expect(clampInspectorWidth(600, 1200)).toBe(540);
    expect(clampInspectorWidth(600, 600)).toBe(INSPECTOR_MIN_WIDTH);
  });

  it('parses a stored preference', () => {
    expect(parseInspectorWidth('420')).toBe(420);
    expect(parseInspectorWidth('420.4')).toBe(420);
    expect(parseInspectorWidth(null)).toBeNull();
    expect(parseInspectorWidth('')).toBeNull();
    expect(parseInspectorWidth('wide')).toBeNull();
    expect(parseInspectorWidth('-5')).toBeNull();
  });

  it('moves with the keyboard: Left widens, Right narrows, Shift takes bigger steps', () => {
    expect(inspectorWidthForKey('ArrowLeft', false, 340, 1440)).toBe(356);
    expect(inspectorWidthForKey('ArrowRight', false, 340, 1440)).toBe(324);
    expect(inspectorWidthForKey('ArrowLeft', true, 340, 1440)).toBe(388);
    expect(inspectorWidthForKey('ArrowRight', true, 340, 1440)).toBe(INSPECTOR_MIN_WIDTH);
    expect(inspectorWidthForKey('Home', false, 500, 1440)).toBe(INSPECTOR_MIN_WIDTH);
    expect(inspectorWidthForKey('End', false, 340, 1440)).toBe(648);
    expect(inspectorWidthForKey('Enter', false, 340, 1440)).toBeNull();
  });

  it('follows the pointer: dragging the left edge left widens it', () => {
    expect(inspectorWidthForDrag(340, 1000, 900, 1440)).toBe(440);
    expect(inspectorWidthForDrag(340, 1000, 1100, 1440)).toBe(INSPECTOR_MIN_WIDTH);
    expect(inspectorWidthForDrag(340, 1000, 0, 1440)).toBe(648);
  });
});
