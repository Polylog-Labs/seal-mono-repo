/**
 * An on-screen keyboard on a phone. Safari and Chrome leave the layout viewport as it is and
 * shrink only the visual viewport, so the bottom navigation and anything stuck to the bottom
 * of the screen end up behind the keyboard. While one is open, the root element gets
 * `data-keyboard="open"` and `--keyboard-inset` (how much of the screen's bottom it covers):
 * phone styles hide the navigation then and lift the ticket's action above the keyboard.
 */

/** Toolbars that come and go change the visual viewport by less than this. */
const KEYBOARD_MIN = 120;

/**
 * How many CSS pixels the keyboard covers at the bottom of the layout viewport,
 * or null without a keyboard. Safari can pan a focused field up far enough
 * to leave zero overlap while the keyboard still occupies most of the screen.
 */
export function keyboardInset(
  layoutHeight: number,
  visual:
    | Pick<VisualViewport, "height" | "offsetTop" | "scale">
    | null
    | undefined,
  editing: boolean,
) {
  if (!visual || !editing || visual.scale > 1.05) return null;
  const lost = layoutHeight - visual.height;
  if (lost < KEYBOARD_MIN) return null;
  return Math.max(0, Math.round(lost - visual.offsetTop));
}

/** A field that brings up the keyboard. */
function editable(element: Element | null) {
  if (!(element instanceof HTMLElement)) return false;
  if (element.isContentEditable || element instanceof HTMLTextAreaElement)
    return true;
  if (!(element instanceof HTMLInputElement)) return false;
  return ![
    "button",
    "checkbox",
    "color",
    "file",
    "hidden",
    "image",
    "radio",
    "range",
    "reset",
    "submit",
  ].includes(element.type);
}

/** Keeps the root element's keyboard state current. Returns the function that stops it. */
export function watchKeyboard(view: Window = window) {
  const visual = view.visualViewport;
  if (!visual) return () => {};
  const root = view.document.documentElement;
  const update = () => {
    const inset = keyboardInset(
      view.innerHeight,
      visual,
      editable(view.document.activeElement),
    );
    if (inset !== null) {
      root.style.setProperty("--keyboard-inset", `${inset}px`);
      root.dataset.keyboard = "open";
    } else if (root.dataset.keyboard) {
      root.style.removeProperty("--keyboard-inset");
      delete root.dataset.keyboard;
    }
  };
  visual.addEventListener("resize", update);
  visual.addEventListener("scroll", update);
  view.addEventListener("focusin", update);
  view.addEventListener("focusout", update);
  update();
  return () => {
    visual.removeEventListener("resize", update);
    visual.removeEventListener("scroll", update);
    view.removeEventListener("focusin", update);
    view.removeEventListener("focusout", update);
    root.style.removeProperty("--keyboard-inset");
    delete root.dataset.keyboard;
  };
}
