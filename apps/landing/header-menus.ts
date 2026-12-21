/** The compact header opens the same navigation links as the wide header. */
export function mountHeaderMenus() {
  const toggle = document.querySelector<HTMLButtonElement>(".nav-toggle")!;
  const nav = document.querySelector<HTMLElement>(".landing-nav")!;
  const languages =
    document.querySelector<HTMLDetailsElement>("[data-languages]")!;
  const controller = new AbortController();
  const options = { signal: controller.signal };
  const close = () => toggle.setAttribute("aria-expanded", "false");
  const outside = (event: Event) => {
    const target = event.target as Node;
    if (!toggle.contains(target) && !nav.contains(target)) close();
    if (!languages.contains(target)) languages.open = false;
  };

  toggle.addEventListener(
    "click",
    () => {
      toggle.setAttribute(
        "aria-expanded",
        String(toggle.getAttribute("aria-expanded") !== "true"),
      );
    },
    options,
  );
  nav.addEventListener(
    "click",
    (event) => {
      if ((event.target as Element).closest("a")) close();
    },
    options,
  );
  document.addEventListener("pointerdown", outside, options);
  document.addEventListener("focusin", outside, options);
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape") return;
      if (languages.open) {
        languages.open = false;
        languages.querySelector("summary")?.focus();
      } else if (toggle.getAttribute("aria-expanded") === "true") {
        close();
        toggle.focus();
      }
    },
    options,
  );
  window.addEventListener(
    "resize",
    () => {
      if (!toggle.offsetWidth) close();
    },
    options,
  );
  return () => controller.abort();
}
