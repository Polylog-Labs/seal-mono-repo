/** Reveal each item once; keep the document fully readable without JS or motion. */
export function mountLandingMotion() {
  if (!("IntersectionObserver" in window)) return () => {};
  const preference = matchMedia("(prefers-reduced-motion: reduce)");
  const items = [
    ...document.querySelectorAll<HTMLElement>(
      ".section-intro, .account-card-heading, .account-card dl > div, .feature, .trading-capability, .trade-calculator, .build-card, .simple-steps > li, .recovery-section > div, .principles-art, .principle-heading, .principle-copy, .principle-art, .security-section > div, .closing-content > h2, .closing-content > .actions",
    ),
  ];
  const show = (item: Element) => {
    item.classList.add("is-visible");
    reveals.unobserve(item);
  };
  const reveals = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) if (entry.isIntersecting) show(entry.target);
    },
    // Start just inside the viewport so the animation is actually seen.
    { threshold: 0, rootMargin: "0px 0px -16px 0px" },
  );
  if (!preference.matches) {
    for (const item of items) {
      if (item.getBoundingClientRect().top < innerHeight) continue;
      const stagger = item.matches(
        ".account-card dl > div, .feature, .build-card, .simple-steps > li",
      );
      const index = stagger
        ? [...item.parentElement!.children].indexOf(item)
        : 0;
      item.style.setProperty("--reveal-delay", `${Math.min(index, 3) * 90}ms`);
      item.classList.add("reveal-pending");
      reveals.observe(item);
    }
  }
  const revealAll = () => {
    if (preference.matches) {
      reveals.disconnect();
      for (const item of items) item.classList.remove("reveal-pending");
    }
  };
  const focus = (event: FocusEvent) => {
    if (!(event.target instanceof Element)) return;
    const item = event.target.closest<HTMLElement>(".reveal-pending");
    if (item) {
      item.style.setProperty("--reveal-delay", "0ms");
      show(item);
    }
  };
  preference.addEventListener("change", revealAll);
  document.addEventListener("focusin", focus);

  const links = [
    ...document.querySelectorAll<HTMLAnchorElement>(
      ".landing-nav a[href^='#']",
    ),
  ];
  const sections = [
    ["why-seal", 0],
    ["possibilities", 0],
    ["trading", 1],
    ["agents", 2],
    ["build", 3],
    ["how-it-works", 4],
    ["principles", 5],
  ] as const;
  const targets = sections.map(([id, index]) => ({
    element: document.getElementById(id)!,
    index,
  }));
  let navigation: IntersectionObserver | undefined;
  const alignmentLine = () => {
    const offset = parseFloat(
      getComputedStyle(document.documentElement).scrollPaddingTop,
    );
    const padding = parseFloat(getComputedStyle(targets[0].element).paddingTop);
    return Math.max(0, Math.min(innerHeight - 1, offset - padding));
  };
  const update = () => {
    let active = 0;
    const line = alignmentLine();
    for (const { element, index } of targets) {
      if (element.getBoundingClientRect().top <= line + 1) active = index;
    }
    links.forEach((link, index) => {
      if (index === active) link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    });
  };
  const observeNavigation = () => {
    const line = Math.round(alignmentLine());
    // WebKit can run the module before the stylesheet sets scroll-padding-top.
    // Wait for the layout instead of passing "auto" through as a pixel offset.
    if (!Number.isFinite(line)) {
      if (document.readyState !== "complete")
        window.addEventListener("load", observeNavigation, { once: true });
      return;
    }
    navigation?.disconnect();
    navigation = new IntersectionObserver(update, {
      rootMargin: `-${line}px 0px -${Math.max(0, innerHeight - line - 1)}px 0px`,
    });
    for (const { element } of targets) navigation.observe(element);
    update();
  };
  observeNavigation();
  window.addEventListener("resize", observeNavigation);
  return () => {
    reveals.disconnect();
    navigation?.disconnect();
    window.removeEventListener("load", observeNavigation);
    preference.removeEventListener("change", revealAll);
    document.removeEventListener("focusin", focus);
    window.removeEventListener("resize", observeNavigation);
    for (const item of items) item.classList.remove("reveal-pending");
  };
}
