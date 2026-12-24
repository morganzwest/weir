export type Vals = Record<string, unknown>;

type StatePatch = Vals | ((state: Vals, props: Vals) => Vals | null);

/**
 * Base class of each design page's logic (the `class Component extends DCLogic` in its
 * `data-dc-script`). It keeps props and state; `renderVals()` returns the values the template binds
 * to, and `setState` merges a patch and asks the page to render again.
 * @public Imported by the generated page modules (src/generated).
 */
export class DCLogic {
  props: Vals;
  state: Vals = {};
  #onChange: (() => void) | null = null;

  constructor(props: Vals) {
    this.props = props;
  }

  setState(patch: StatePatch): void {
    const next = typeof patch === 'function' ? patch(this.state, this.props) : patch;
    if (next === null) return;
    this.state = { ...this.state, ...next };
    this.#onChange?.();
  }

  renderVals(): Vals {
    return {};
  }

  /** Called by the renderer: `onChange` runs after every `setState`. */
  connect(onChange: (() => void) | null): void {
    this.#onChange = onChange;
  }
}

export type DCLogicClass = new (props: Vals) => DCLogic;
