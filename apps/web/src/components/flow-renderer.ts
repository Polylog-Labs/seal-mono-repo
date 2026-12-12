// Original procedural artwork: blue currents, suspended particles and fine grain.
// This module is imported only once an eligible card is visible and the UI is idle.
const shader = /* wgsl */ `
struct Scene { size: vec2f, time: f32, phase: f32, lightTheme: f32 }
@group(0) @binding(0) var<uniform> scene: Scene;
override heroPalette: bool = false;

@vertex fn vertex(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let x = f32((index << 1u) & 2u);
  let y = f32(index & 2u);
  return vec4f(x * 2.0 - 1.0, y * 2.0 - 1.0, 0.0, 1.0);
}

fn hash(p: vec2f) -> f32 {
  var v = fract(vec3f(p.x, p.y, p.x) * 0.1031);
  v += vec3f(dot(v, v.yzx + vec3f(33.33)));
  return fract((v.x + v.y) * v.z);
}

fn gridHash(cell: vec2i) -> f32 {
  // Adjacent noise cells must agree exactly on their shared corners. Floating
  // hashes can diverge when Metal contracts their arithmetic, exposing the grid.
  let p = bitcast<vec2u>(cell);
  var h = p.x * 374761393u + p.y * 668265263u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  h ^= h >> 16u;
  return f32(h >> 8u) * (1.0 / 16777216.0);
}

fn noise(p: vec2f) -> f32 {
  let cell = vec2i(floor(p));
  let f = fract(p);
  let w = f * f * (3.0 - 2.0 * f);
  return mix(mix(gridHash(cell), gridHash(cell + vec2i(1, 0)), w.x),
    mix(gridHash(cell + vec2i(0, 1)), gridHash(cell + vec2i(1)), w.x), w.y);
}

fn cloud(p: vec2f) -> f32 {
  var q = p;
  var value = 0.0;
  var weight = 0.57;
  for (var i = 0; i < 3; i++) {
    value += noise(q) * weight;
    q = mat2x2f(1.6, 1.2, -1.2, 1.6) * q + vec2f(3.7);
    weight *= 0.48;
  }
  return value;
}

fn particles(p: vec2f, time: f32, density: f32) -> f32 {
  let q = p * density + vec2f(time * 0.28, time * 0.07);
  let cell = floor(q);
  let seed = hash(cell);
  let center = vec2f(0.2) + 0.6 * vec2f(seed, hash(cell + vec2f(19.7)));
  let d = length(fract(q) - center);
  let radius = mix(0.018, 0.065, seed);
  let dot = 1.0 - smoothstep(radius * 0.2, radius, d);
  let shimmer = 0.65 + 0.35 * sin(time * 0.7 + seed * 40.0);
  return dot * smoothstep(0.67, 0.94, seed) * shimmer;
}

fn wave(distance: f32) -> f32 {
  // Wave distances cross zero. WGSL pow has no defined result for negative
  // bases, even with an exponent of 2; multiplication is safe on mobile GPUs.
  return exp(-(distance * distance));
}

@fragment fn fragment(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let uv = position.xy / scene.size;
  let aspect = scene.size.x / scene.size.y;
  let p = (uv - vec2f(0.56, 0.47)) * vec2f(aspect, 1.0);
  let t = scene.time * 0.12 + scene.phase;

  let warp = vec2f(cloud(p * 1.7 + vec2f(t * 0.22, -t * 0.12)),
    cloud(p * 1.6 + vec2f(7.3, 2.8) + vec2f(t * 0.14)));
  let field = cloud(p * 2.1 + warp * 1.6 + vec2f(-t * 0.16, t * 0.08));
  let bend = p.y + 0.23 * sin(p.x * 1.9 - t * 0.6)
    + 0.26 * (warp.x - 0.5) + 0.09 * sin(p.x * 4.1 + t * 0.3);
  let ribbon = wave((bend + 0.05) * 4.5);
  let edge = wave((bend - 0.075) * 13.0);
  let echo = wave((bend - 0.42) * 6.0);
  let crest = wave((bend + 0.43) * 6.5);
  let light = 0.78 + 0.22 * smoothstep(0.0, 1.0, uv.x);

  // Steel and ocean blues echo the adjacent panels, with currents across the card.
  var color = mix(vec3f(0.063, 0.15, 0.28), vec3f(0.09, 0.22, 0.38), field);
  color += vec3f(0.045, 0.13, 0.20) * ribbon * (0.45 + field) * light;
  color += vec3f(0.055, 0.18, 0.25) * edge * light * (0.5 + field * 0.5);
  color += vec3f(0.035, 0.10, 0.18) * echo * light * 0.8;
  color += vec3f(0.045, 0.14, 0.22) * crest * light * 0.8;

  if (heroPalette) {
    // Anchor the spaces between waves to the landing header's #0b1729 navy.
    let current = clamp(ribbon * 0.7 + edge * 0.42 + echo * 0.4 + crest * 0.5, 0.0, 1.0);
    let strength = smoothstep(0.1, 0.85, current * (0.65 + field * 0.35));
    color = mix(vec3f(0.0431, 0.0902, 0.1608), vec3f(0.14, 0.36, 0.60), strength);
    color += vec3f(0.025, 0.065, 0.10) * edge * light;
    if (scene.lightTheme > 0.5) {
      // Broaden the dark theme's currents, mapping their depth into blue and white.
      let wideRibbon = wave((bend + 0.05) * 3.6);
      let wideEcho = wave((bend - 0.42) * 4.7);
      let wideCrest = wave((bend + 0.43) * 5.0);
      let broadCurrent = clamp(wideRibbon * 0.75 + wideEcho * 0.50
        + wideCrest * 0.55, 0.0, 1.0);
      let blueDepth = smoothstep(0.30, 0.76, broadCurrent * (0.7 + field * 0.3));
      color = mix(vec3f(1.0), vec3f(0.43, 0.69, 0.99), blueDepth * 0.88);

      // Smaller currents travel through the broad blue fields across the section.
      let drift = 0.065 * sin(p.x * 2.6 + t * 0.4)
        + 0.04 * sin(p.x * 4.0 - t * 0.65 + p.y * 2.0);
      let ripples = (bend + drift) * 24.0 - t * 0.25;
      let currentBand = pow(0.5 + 0.5 * cos(ripples), 3.0);
      let currentLight = pow(0.5 + 0.5 * cos(ripples - 0.8), 9.0);
      color = mix(color, vec3f(0.47, 0.72, 0.99), currentBand * 0.22);
      color = mix(color, vec3f(0.97, 0.99, 1.0), currentLight * 0.14);
      // Fine surface grain, without individual floating particles.
      color += vec3f((hash(position.xy) - 0.5) * 0.012 * blueDepth);
    }
  }

  if (!(heroPalette && scene.lightTheme > 0.5)) {
    let flow = vec2f(p.x, bend) + warp * 0.12;
    let dust = particles(flow, scene.time * 0.35, 23.0)
      + particles(flow + vec2f(8.9), scene.time * 0.18, 41.0) * 0.5;
    color += vec3f(0.35, 0.65, 0.85) * dust * (0.15 + ribbon * 0.4 + crest * 0.2) * light;
    color += vec3f((hash(position.xy) - 0.5) * 0.026);
  }
  return vec4f(max(color, vec3f(0.0)), 1.0);
}
`;

export interface FlowRenderer {
  setActive: (active: boolean) => void;
  setTheme: (theme: "light" | "dark") => void;
  destroy: () => void;
}

export interface FlowOptions {
  animated?: boolean;
  palette?: "panel" | "hero";
  speed?: number;
}

export interface CanvasFlowRenderer extends FlowRenderer {
  resize: (width: number, height: number) => void;
}

export async function createFlowRenderer(
  canvas: HTMLCanvasElement,
  phase: number,
  signal: AbortSignal,
  options: FlowOptions = {},
): Promise<FlowRenderer | undefined> {
  const renderer = await createCanvasFlowRenderer(
    canvas,
    phase,
    signal,
    options,
    (ready) => {
      if (ready) canvas.dataset.ready = "true";
      else delete canvas.dataset.ready;
    },
  );
  if (!renderer) return;
  const resize = () => {
    const { width, height } = canvas.getBoundingClientRect();
    renderer.resize(width, height);
  };
  const observer = new ResizeObserver(resize);
  const disconnect = () => observer.disconnect();
  signal.addEventListener("abort", disconnect, { once: true });
  observer.observe(canvas);
  resize();
  return {
    ...renderer,
    destroy() {
      disconnect();
      signal.removeEventListener("abort", disconnect);
      renderer.destroy();
    },
  };
}

/** GPU drawing has no DOM dependencies and can run in a dedicated worker. */
export async function createCanvasFlowRenderer(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  phase: number,
  signal: AbortSignal,
  { animated = true, palette = "panel", speed = 1 }: FlowOptions = {},
  onReady: (ready: boolean, reason?: string) => void = () => {},
): Promise<CanvasFlowRenderer | undefined> {
  const adapter = await navigator.gpu.requestAdapter({
    powerPreference: "low-power",
  });
  if (signal.aborted) return;
  if (!adapter) throw new Error("No graphics adapter");
  const device = await adapter.requestDevice();
  if (signal.aborted) {
    device.destroy();
    return;
  }

  let context: GPUCanvasContext | null = null;
  let uniform: GPUBuffer | undefined;
  let frame = 0;
  let running = false;
  let destroyed = false;
  let lastFrame = 0;
  let lastRender = 0;
  let elapsed = 0;
  let revealed = false;
  let submitted = false;
  const values = new Float32Array(8);

  const destroy = (reason?: string) => {
    if (destroyed) return;
    destroyed = true;
    running = false;
    cancelAnimationFrame(frame);
    onReady(false, reason);
    context?.unconfigure();
    uniform?.destroy();
    device.destroy();
    signal.removeEventListener("abort", aborted);
  };
  const aborted = () => destroy("stopped by the page");
  signal.addEventListener("abort", aborted, { once: true });
  void device.lost.then((info) =>
    destroy(`graphics device lost (${info.reason}): ${info.message}`),
  );

  try {
    context = canvas.getContext("webgpu") as GPUCanvasContext | null;
    if (!context) throw new Error("No graphics context");
    const format = navigator.gpu.getPreferredCanvasFormat();
    const module = device.createShaderModule({ code: shader });
    const pipeline = await device.createRenderPipelineAsync({
      layout: "auto",
      vertex: { module, entryPoint: "vertex" },
      fragment: {
        module,
        entryPoint: "fragment",
        targets: [{ format }],
        constants: { heroPalette: palette === "hero" ? 1 : 0 },
      },
      primitive: { topology: "triangle-list" },
    });
    if (destroyed) return;
    context.configure({ device, format, alphaMode: "opaque" });
    uniform = device.createBuffer({
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: uniform } }],
    });

    const resize = (width: number, height: number) => {
      if (destroyed) return;
      // Soft light needs no Retina multiplier. Bound both allocation and fill rate.
      const scale = Math.min(
        1,
        960 / Math.max(width, 1),
        Math.sqrt(280_000 / Math.max(width * height, 1)),
      );
      const nextWidth = Math.max(1, Math.floor(width * scale));
      const nextHeight = Math.max(1, Math.floor(height * scale));
      const changed =
        canvas.width !== nextWidth || canvas.height !== nextHeight;
      if (canvas.width !== nextWidth) canvas.width = nextWidth;
      if (canvas.height !== nextHeight) canvas.height = nextHeight;
      values[0] = canvas.width;
      values[1] = canvas.height;
      // Illustration panels keep a still frame, redrawing only when resized.
      if (changed && !animated && running) {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(tick);
      }
    };

    const tick = (now: number) => {
      if (!running || destroyed) return;
      frame = animated ? requestAnimationFrame(tick) : 0;
      // Do not queue decoration faster than a busy GPU can finish it.
      if (animated && submitted) return;
      const delta = now - lastFrame;
      if (animated && lastFrame && delta < 1000 / 30) return;
      elapsed += lastRender ? Math.min(now - lastRender, 100) / 1000 : 0;
      lastRender = now;
      lastFrame = now - (delta % (1000 / 30));
      values[2] = animated ? elapsed * speed : 0;
      values[3] = phase;
      try {
        device.queue.writeBuffer(uniform!, 0, values);
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: context!.getCurrentTexture().createView(),
              loadOp: "clear",
              storeOp: "store",
              clearValue: { r: 0.063, g: 0.15, b: 0.28, a: 1 },
            },
          ],
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.draw(3);
        pass.end();
        device.queue.submit([encoder.finish()]);
        submitted = true;
        void device.queue
          .onSubmittedWorkDone()
          .then(() => {
            submitted = false;
          })
          .catch((error) => destroy(`frame failed: ${String(error)}`));
        if (!revealed) {
          onReady(true);
          revealed = true;
        }
      } catch (error) {
        destroy(`frame failed: ${String(error)}`);
      }
    };
    return {
      resize,
      setTheme(theme) {
        values[4] = theme === "light" ? 1 : 0;
        if (!animated && running && !destroyed) {
          cancelAnimationFrame(frame);
          frame = requestAnimationFrame(tick);
        }
      },
      setActive(active) {
        if (destroyed || active === running) return;
        running = active;
        lastFrame = 0;
        lastRender = 0;
        if (active) frame = requestAnimationFrame(tick);
        else cancelAnimationFrame(frame);
      },
      destroy: () => destroy(),
    };
  } catch (error) {
    destroy(`setup failed: ${String(error)}`);
    throw error;
  }
}
