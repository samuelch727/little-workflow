// The cursor of a person who writes something stays where it is while a page is tried. So nothing in the frame gets the
// real focus. This keeps one of its own there: the page and its parts see it, and the browser doesn't.

const canHave = "a[href], area[href], button, input, select, textarea, iframe, [tabindex], [contenteditable], audio[controls], video[controls], summary";

export function keepOwnFocus() {
  let now: HTMLElement | undefined;
  const here = () => now?.isConnected ? now : undefined;
  const tell = (element: Element, types: string[], relatedTarget: Element | null) => { for (const type of types) element.dispatchEvent(new FocusEvent(type, { bubbles: type.startsWith("focus") && type !== "focus", composed: true, relatedTarget })); };
  const move = (to?: HTMLElement) => {
    const from = here();
    if (from === to) return;
    now = to;
    if (from) tell(from, ["blur", "focusout"], to ?? null);
    if (to && now === to) tell(to, ["focus", "focusin"], from ?? null);
  };
  Object.defineProperty(document, "activeElement", { configurable: true, get: () => here() ?? document.body });
  document.hasFocus = () => true;
  for (const { prototype } of [HTMLElement, SVGElement]) {
    prototype.focus = function () { if (this.matches(canHave) && !this.matches(":disabled") && !this.closest("[inert]")) move(this as HTMLElement); };
    prototype.blur = function () { if (here() === this) move(); };
  }
}
