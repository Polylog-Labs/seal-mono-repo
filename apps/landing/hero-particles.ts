/** Suspended particles close to the viewer. The water and deeper dust keep
 * their own current in the shared shader, independent of the pointer. */
export function mountParticles(wave: HTMLCanvasElement, signal: AbortSignal) {
  if (!matchMedia("(any-pointer: fine)").matches) return;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  canvas.className = "hero-particles";
  canvas.setAttribute("aria-hidden", "true");
  wave.after(canvas);

  const particles = Array.from({ length: 240 }, () => ({
    x: Math.random(),
    y: Math.random(),
    depth: 0.4 + Math.random() * 0.6,
    dx: 0,
    dy: 0,
    vx: 0,
    vy: 0,
  }));
  const resize = new ResizeObserver(([entry]) => {
    canvas.width = Math.min(1920, entry.contentRect.width);
    canvas.height = Math.min(1080, entry.contentRect.height);
  });
  resize.observe(canvas);
  let frame = 0;
  let last = 0;
  let time = 0;
  let mouse: { x: number; y: number } | undefined;
  let previous: typeof mouse;
  const leave = () => {
    mouse = previous = undefined;
  };
  const hero = wave.parentElement!;
  hero.addEventListener(
    "pointermove",
    (event) => {
      if (!frame || event.pointerType !== "mouse") return;
      mouse = { x: event.clientX, y: event.clientY };
      previous ??= mouse;
    },
    { passive: true, signal },
  );
  hero.addEventListener("pointerleave", leave, { signal });

  const draw = (now: number) => {
    frame = requestAnimationFrame(draw);
    if (now - last < 1000 / 30 - 1) return;
    const dt = Math.min((now - last) / 1000, 0.05);
    last = now;
    time += dt;
    const { width, height } = canvas;
    const bounds = mouse !== previous ? canvas.getBoundingClientRect() : null;
    const decay = Math.exp(-8 * dt);
    const light = document.documentElement.dataset.theme === "light";
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = light ? "#2462ae" : "#80caff";
    const count = Math.min(particles.length, (width * height) / 5600);
    for (let i = 0; i < count; i++) {
      const p = particles[i];
      const x = ((p.x + 1 - ((time * p.depth * 0.003) % 1)) % 1) * width;
      const y = p.y * height + 12 * Math.sin(x * 0.004 + time * 0.3 + i);
      if (bounds && mouse && previous) {
        // Drag only nearby grains. Different depths respond with different inertia.
        const rx = (x * bounds.width) / width + bounds.left - mouse.x;
        const ry = (y * bounds.height) / height + bounds.top - mouse.y;
        const falloff = Math.max(0, 1 - (rx * rx + ry * ry) / (165 * 165));
        const dx = mouse.x - previous.x;
        const dy = mouse.y - previous.y;
        const impulse =
          falloff ** 2 * p.depth * Math.min(2, 85 / Math.hypot(dx, dy));
        p.vx += impulse * dx;
        p.vy += impulse * dy;
      }
      // Damped return to each grain's undisturbed path.
      p.vx = (p.vx - p.dx * 28 * dt) * decay;
      p.vy = (p.vy - p.dy * 28 * dt) * decay;
      p.dx += p.vx * dt;
      p.dy += p.vy * dt;
      ctx.globalAlpha =
        p.depth * (light ? 0.14 : 0.22) +
        Math.min(0.16, Math.hypot(p.dx, p.dy) * 0.01);
      ctx.beginPath();
      ctx.arc(x + p.dx, y + p.dy, 1.35 * p.depth, 0, Math.PI * 2);
      ctx.fill();
    }
    previous = mouse;
  };
  signal.addEventListener(
    "abort",
    () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      canvas.remove();
    },
    { once: true },
  );
  return (active: boolean) => {
    if (active && !frame) frame = requestAnimationFrame(draw);
    if (!active) {
      cancelAnimationFrame(frame);
      frame = 0;
      leave();
    }
  };
}
