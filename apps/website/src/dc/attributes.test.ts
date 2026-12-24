import { describe, expect, it } from 'vitest';
import { parseStyle, reactPropName, reactPropValue } from './attributes';

describe('parseStyle', () => {
  it('turns declarations into a React style object', () => {
    expect(
      parseStyle("display: flex; font-family: 'Hanken Grotesk', sans-serif; z-index: 20"),
    ).toEqual({
      display: 'flex',
      fontFamily: "'Hanken Grotesk', sans-serif",
      zIndex: '20',
    });
  });

  it('keeps semicolons inside url() and quotes', () => {
    const style = parseStyle('background: url("data:image/svg+xml;utf8,<svg/>"); color: red');
    expect(style).toEqual({ background: 'url("data:image/svg+xml;utf8,<svg/>")', color: 'red' });
  });

  it('keeps custom properties and capitalises vendor prefixes', () => {
    expect(parseStyle('--ring: #C6F432; -webkit-backdrop-filter: blur(4px); -ms-flex: 1')).toEqual({
      '--ring': '#C6F432',
      WebkitBackdropFilter: 'blur(4px)',
      msFlex: '1',
    });
  });

  it('skips empty declarations', () => {
    expect(parseStyle('color: red;; ;transform: ')).toEqual({ color: 'red' });
  });
});

describe('reactPropName', () => {
  it('maps HTML attribute names to React props', () => {
    expect(reactPropName('div', 'class')).toBe('className');
    expect(reactPropName('label', 'for')).toBe('htmlFor');
    expect(reactPropName('div', 'tabindex')).toBe('tabIndex');
    expect(reactPropName('path', 'stroke-width')).toBe('strokeWidth');
    expect(reactPropName('button', 'aria-expanded')).toBe('aria-expanded');
    expect(reactPropName('div', 'data-x')).toBe('data-x');
  });

  it('maps lower-cased event attributes and drops unknown ones', () => {
    expect(reactPropName('button', 'onclick')).toBe('onClick');
    expect(reactPropName('div', 'onmouseenter')).toBe('onMouseEnter');
    expect(reactPropName('div', 'onbogus')).toBeNull();
  });

  it('makes a form field value its default value', () => {
    expect(reactPropName('input', 'value')).toBe('defaultValue');
    expect(reactPropName('input', 'checked')).toBe('defaultChecked');
    expect(reactPropName('option', 'value')).toBe('value');
  });
});

describe('reactPropValue', () => {
  it('treats present boolean attributes as true', () => {
    expect(reactPropValue('open', '')).toBe(true);
    expect(reactPropValue('disabled', 'disabled')).toBe(true);
    expect(reactPropValue('hidden', false)).toBe(false);
  });

  it('passes handlers and refs only when they are functions', () => {
    const fn = () => undefined;
    expect(reactPropValue('onclick', fn)).toBe(fn);
    expect(reactPropValue('onclick', '')).toBeUndefined();
    expect(reactPropValue('ref', undefined)).toBeUndefined();
  });
});
