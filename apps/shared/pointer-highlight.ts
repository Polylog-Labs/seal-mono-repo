/** Aim the card's edge lighting toward the pointer without rerendering its form. */
export function mountPointerHighlight(
  host: HTMLElement,
  region: HTMLElement = host,
  followMilliseconds = 300,
  touch = false,
) {
  const motion = matchMedia(
    "(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)",
  );
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const restingAngle = 315;
  let current = restingAngle;
  let target = restingAngle;
  let frame: number | undefined;
  let previousFrame: number | undefined;
  let pointer: { x: number; y: number; touch: boolean } | undefined;

  const render = (now: number) => {
    frame = undefined;
    const elapsed =
      previousFrame === undefined
        ? 1000 / 60
        : Math.min(now - previousFrame, 64);
    previousFrame = now;
    if (pointer) {
      const bounds = host.getBoundingClientRect();
      const x = pointer.x - bounds.left - bounds.width / 2;
      const y = pointer.y - bounds.top - bounds.height / 2;
      // Keep a steady direction when the pointer crosses the card's center.
      if (Math.hypot(x, y) > 8)
        target = ((Math.atan2(y, x) * 180) / Math.PI + 450) % 360;
    }
    // For direct touch, update only on contact. No motion sensors or
    // trailing animation while the finger rests or the page is idle.
    if (pointer?.touch) current = target;
    const distance = ((target - current + 540) % 360) - 180;
    // Keep the gentle follow speed consistent across display refresh rates.
    const follow = 1 - Math.exp(-elapsed / followMilliseconds);
    current =
      Math.abs(distance) < 0.1
        ? target
        : (current + distance * follow + 360) % 360;
    host.style.setProperty("--card-edge-angle", `${current.toFixed(2)}deg`);
    if (Math.abs(distance) >= 0.1) frame = requestAnimationFrame(render);
    else previousFrame = undefined;
  };
  const schedule = () => {
    if (frame === undefined) frame = requestAnimationFrame(render);
  };
  const move = (event: PointerEvent) => {
    if (!motion.matches || event.pointerType !== "mouse") return;
    pointer = { x: event.clientX, y: event.clientY, touch: false };
    schedule();
  };
  const contact = (event: PointerEvent) => {
    if (event.pointerType !== "touch" || !event.isPrimary || reduced.matches)
      return;
    pointer = { x: event.clientX, y: event.clientY, touch: true };
    schedule();
  };
  const leave = () => {
    if (!motion.matches) return;
    pointer = undefined;
    target = restingAngle;
    schedule();
  };
  const reset = () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    previousFrame = undefined;
    pointer = undefined;
    current = target = restingAngle;
    host.style.removeProperty("--card-edge-angle");
  };
  region.addEventListener("pointermove", move, { passive: true });
  region.addEventListener("pointerleave", leave);
  if (touch) {
    host.addEventListener("pointerdown", contact, { passive: true });
    host.addEventListener("pointermove", contact, { passive: true });
    reduced.addEventListener("change", reset);
  }
  motion.addEventListener("change", reset);

  return () => {
    reset();
    region.removeEventListener("pointermove", move);
    region.removeEventListener("pointerleave", leave);
    if (touch) {
      host.removeEventListener("pointerdown", contact);
      host.removeEventListener("pointermove", contact);
      reduced.removeEventListener("change", reset);
    }
    motion.removeEventListener("change", reset);
  };
}
