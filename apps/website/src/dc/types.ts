/**
 * The compiled form of a design page (design/*.dc.html), written by scripts/compile-design.mjs.
 *
 * A template value is either static text or a list of parts, where a part is static text or a
 * binding: `{{ name }}` or `{{ item.field }}` read from the values the page's logic returns.
 */
export type Part = string | { readonly b: string };

export type DcNode =
  /** Static text. */
  | string
  /** Text with bindings. */
  | { readonly x: readonly Part[] }
  /** `<sc-if value="{{ path }}">`: the children render when the value is truthy. */
  | { readonly if: string; readonly c: readonly DcNode[] }
  /** `<sc-for list="{{ path }}" as="item">`: the children render once per item. */
  | { readonly for: string; readonly as: string; readonly c: readonly DcNode[] }
  /** An element; attribute names are as the HTML parser gives them (lower case on HTML elements). */
  | {
      readonly el: string;
      readonly a?: Readonly<Record<string, string | readonly Part[]>>;
      readonly c?: readonly DcNode[];
    };

export interface DcPage {
  /** The design file name without `.dc.html`, e.g. `Flows`. */
  readonly file: string;
  readonly title: string;
  /** The page's own style sheet (the `<style>` in its `<helmet>`). */
  readonly css: string;
  /** Default prop values from the page's `data-props`. */
  readonly props: Readonly<Record<string, unknown>>;
  readonly nodes: readonly DcNode[];
}
