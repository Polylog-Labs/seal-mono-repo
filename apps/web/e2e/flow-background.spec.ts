import { expect, test } from "./fixtures/test";

test.beforeEach(async ({ page }) => {
  // Unsupported offscreen rendering must stay static; worker rendering and
  // pause behavior are covered by ui-performance.spec.ts.
  await page.addInitScript(() => {
    Object.defineProperty(
      HTMLCanvasElement.prototype,
      "transferControlToOffscreen",
      { value: undefined },
    );
  });
  await page.route("**/api/market?kind=rates*", (route) =>
    route.fulfill({
      json: {
        rates: ["USDC", "USDT", "WETH", "WBTC", "wstETH"].map((symbol) => ({
          symbol,
          apr: 0.045,
          fetchedAt: Date.now(),
        })),
      },
    }),
  );
});

for (const fallback of ["reduced motion", "unavailable GPU"] as const) {
  test(`${fallback} keeps both cards usable without downloading the renderer`, async ({
    page,
  }) => {
    const requests: string[] = [];
    page.on("request", (request) => requests.push(request.url()));
    if (fallback === "reduced motion") {
      await page.emulateMedia({ reducedMotion: "reduce" });
    } else {
      await page.addInitScript(() =>
        Object.defineProperty(navigator, "gpu", { value: undefined }),
      );
    }
    await page.goto("/sandbox");
    await expect(page.getByTestId("private-balance")).toBeVisible();
    await page.getByRole("button", { name: "Hide balance" }).click();
    await expect(page.getByTestId("private-balance")).toContainText("••••");
    await page.getByRole("button", { name: "Pool", exact: true }).click();
    await expect(page.getByTestId("pool-balance")).toBeVisible();
    await expect(
      page.locator(".balance-card .balance-flow"),
    ).not.toHaveAttribute("data-ready");
    expect(requests.some((url) => url.includes("flow-renderer"))).toBe(false);
  });
}

test("GPU initialization failure preserves the gradient and balance controls", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "gpu", {
      value: { requestAdapter: async () => null },
    });
  });
  await page.goto("/sandbox");
  await expect(page.getByTestId("private-balance")).toBeVisible();
  await page.getByRole("button", { name: "Hide balance" }).click();
  await expect(page.getByTestId("private-balance")).toContainText("••••");
  await expect(page.locator(".balance-card .balance-flow")).not.toHaveAttribute(
    "data-ready",
  );
  expect(errors).toEqual([]);
});

test("flow texture stays continuous across noise grid boundaries", async ({
  page,
}) => {
  await page.addInitScript(() => {
    if (typeof GPUDevice === "undefined") return;
    const create = GPUDevice.prototype.createShaderModule;
    GPUDevice.prototype.createShaderModule = function (descriptor) {
      if (descriptor.code.includes("fn noise(")) {
        Object.assign(window, { flowNoiseShader: descriptor.code });
      }
      return create.call(this, descriptor);
    };
  });
  await page.goto("/sandbox");
  const supported = await page.evaluate(
    async () => !!navigator.gpu && !!(await navigator.gpu.requestAdapter()),
  );
  test.skip(!supported, "This browser has no WebGPU adapter.");
  await page.evaluate(async () => {
    const { createFlowRenderer } = await import(
      /* @vite-ignore */ "/src/components/flow-renderer.ts"
    );
    const canvas = document.createElement("canvas");
    canvas.style.cssText = "width: 200px; height: 100px";
    document.body.append(canvas);
    const renderer = await createFlowRenderer(
      canvas,
      0,
      new AbortController().signal,
      { animated: false },
    );
    renderer?.destroy();
    canvas.remove();
  });

  const result = await page.evaluate(async () => {
    if (
      !("flowNoiseShader" in window) ||
      typeof window.flowNoiseShader !== "string"
    )
      throw new Error("Missing captured noise shader");
    const shader = window.flowNoiseShader;
    const adapter = (await navigator.gpu.requestAdapter())!;
    const device = await adapter.requestDevice();
    const count = 4096;
    const size = count * 16;
    const output = device.createBuffer({
      size,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const readback = device.createBuffer({
      size,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    try {
      // Probe the actual renderer's noise in both directions at shared edges.
      // Tiny movements must not expose cells as drifting rectangles on Metal.
      const module = device.createShaderModule({
        code: `${shader.split("@fragment fn fragment")[0]}
          @group(0) @binding(1) var<storage, read_write> samples: array<vec4f>;
          @compute @workgroup_size(64)
          fn probe(@builtin(global_invocation_id) id: vec3u) {
            let i = id.x;
            if (i >= 4096u) { return; }
            let cell = vec2f(f32(i32((i / 4u) % 32u) - 16), f32(i32(i / 128u) - 16));
            let along = 0.125 + f32(i % 4u) * 0.25;
            samples[i] = vec4f(
              noise(cell + vec2f(-0.0001, along)), noise(cell + vec2f(0.0001, along)),
              noise(cell + vec2f(along, -0.0001)), noise(cell + vec2f(along, 0.0001)));
          }`,
      });
      const pipeline = await device.createComputePipelineAsync({
        layout: "auto",
        compute: { module, entryPoint: "probe" },
      });
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [{ binding: 1, resource: { buffer: output } }],
        }),
      );
      pass.dispatchWorkgroups(count / 64);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, 0, size);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const values = new Float32Array(readback.getMappedRange());
      let maxJump = 0;
      for (let i = 0; i < values.length; i += 2) {
        maxJump = Math.max(maxJump, Math.abs(values[i] - values[i + 1]));
      }
      return {
        finite: values.every(Number.isFinite),
        range: Math.max(...values) - Math.min(...values),
        maxJump,
      };
    } finally {
      readback.destroy();
      output.destroy();
      device.destroy();
    }
  });
  expect(result.finite).toBe(true);
  expect(result.range).toBeGreaterThan(0.8);
  expect(result.maxJump).toBeLessThan(0.001);
});

test("unsupported offscreen rendering stays static through resizing and navigation", async ({
  page,
}) => {
  const requests: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  await page.goto("/sandbox");
  await expect(page.getByTestId("private-balance")).toBeVisible();
  await page.getByRole("button", { name: "Hide balance", exact: true }).click();
  await expect(page.getByTestId("private-balance")).toContainText("••••");
  await page.getByRole("button", { name: "Pool", exact: true }).click();
  await expect(page.getByTestId("pool-balance")).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".balance-card .balance-flow")).not.toHaveAttribute(
    "data-ready",
  );
  expect(requests.some((url) => /flow-renderer\.ts/.test(url))).toBe(false);
  // The top bar refits to the new width on its next resize observation.
  await expect
    .poll(() =>
      page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    )
    .toBe(true);
});
