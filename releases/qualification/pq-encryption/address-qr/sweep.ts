// Synthetic decode sweep with the app's jsQR. Writes sweep.json.
import { writeFileSync } from "node:fs";
import jsQRModule from "jsqr";
import { candidate, matrix } from "./candidates.ts";
import { photograph, screen, type Gray, type Shot } from "./camera.ts";

// jsQR is CommonJS: Node gives the module object as the default import.
const jsQR = ((jsQRModule as any).default ?? jsQRModule) as typeof jsQRModule.default;

const TRIALS = Number(process.env.TRIALS ?? 16);
/** Each cell spreads its trials over this many throwaway payloads. */
const PAYLOADS = 4;
const ids = [
  "today-pre-M",
  "xwing-pre-b32-L",
  "xwing-pre-b32-M",
  "xwing-pre-b64-L",
  "mlkem1024-pre-b32-L",
];
/** What AddressScanner.tsx hands jsQR: at most 960 px wide. */
const frames = {
  "phone held upright, 720×1280": { width: 720, height: 1280 },
  "phone on its side or laptop, 960×540": { width: 960, height: 540 },
};
const fills = [0.9, 0.7];
/** 640 px: what AddressQr.tsx draws. Whole: 8 px per module, so no uneven modules. */
const draws = ["640 px", "whole"] as const;
type Draw = (typeof draws)[number];
const handheld = { blur: 0.7, noise: 2, tilt: 8, rotate: 6, lens: 0.01 };
export const conditions: Record<string, Partial<Shot>> = {
  clean: {},
  "blur 1.0 px": { blur: 1 },
  "blur 1.5 px": { blur: 1.5 },
  "noise 3": { noise: 3 },
  "noise 6": { noise: 6 },
  "contrast 35%": { contrast: 0.35 },
  "shade 60%": { shade: 0.6 },
  "rotated 15°": { rotate: 15 },
  "tilted 15°": { tilt: 15 },
  "tilted 30°": { tilt: 30 },
  "lens 2%": { lens: 0.02 },
  handheld,
  "handheld, dim": { ...handheld, blur: 1, noise: 4, contrast: 0.5, shade: 0.3 },
};

const rows: object[] = [];
let seed = 1;
const modules = (id: string) => matrix(candidate(id)).modules.size;
function displays(id: string, draw: Draw, css = 280, dpr = 2) {
  return Array.from({ length: PAYLOADS }, (_, i) => {
    const entry = candidate(id, 277 + i);
    const code = matrix(entry);
    const source = draw === "whole" ? (code.modules.size + 8) * 8 : 640;
    return { text: entry.text, display: screen(code, css, dpr, source) };
  });
}
function cell(id: string, shot: Shot, shown: { text: string; display: Gray }[], extra: object) {
  let passed = 0;
  const times: number[] = [];
  for (let i = 0; i < TRIALS; i++) {
    const { text, display } = shown[i % PAYLOADS];
    const pixels = photograph(display, shot, seed++);
    const start = performance.now();
    const result = jsQR(pixels, shot.width, shot.height, {
      inversionAttempts: "dontInvert",
    });
    times.push(performance.now() - start);
    if (result?.data === text) passed++;
  }
  times.sort((a, b) => a - b);
  rows.push({
    candidate: id,
    ...extra,
    passed,
    trials: TRIALS,
    medianMs: Math.round(times[times.length >> 1]),
  });
}
const pxPerModule = (id: string, side: number) =>
  Number((side / (modules(id) + 8)).toFixed(2));

for (const id of ids)
  for (const draw of draws) {
    const shown = displays(id, draw);
    for (const [frame, size] of Object.entries(frames))
      for (const fill of fills)
        for (const [condition, values] of Object.entries(conditions))
          cell(id, { ...size, fill, ...values }, shown, {
            test: "conditions",
            draw,
            frame,
            fill,
            pxPerModule: pxPerModule(id, fill * Math.min(size.width, size.height)),
            condition,
          });
    console.error(id, draw);

    // How far each code drops: shrink it in an upright frame, handheld.
    for (const modulePx of [1.5, 2, 2.5, 3, 3.5, 4, 4.5]) {
      const side = modulePx * (modules(id) + 8);
      if (side > 720 * 0.95) continue;
      cell(id, { width: 720, height: 1280, fill: side / 720, ...handheld }, shown, {
        test: "module size",
        draw,
        pxPerModule: modulePx,
        fill: Number((side / 720).toFixed(2)),
      });
    }

    // CSS size and pixel density of the screen showing the code.
    for (const [css, dpr] of [
      [240, 1],
      [280, 1],
      [340, 1],
      [420, 1],
      [240, 2],
      [340, 2],
      [280, 3],
      [340, 3],
    ])
      cell(id, { width: 720, height: 1280, fill: 0.85, ...handheld }, displays(id, draw, css, dpr), {
        test: "screen",
        draw,
        css,
        dpr,
        screenPxPerModule: pxPerModule(id, css * dpr),
      });
  }

// A camera asked for more pixels than the app asks for now.
for (const id of ids) {
  const shown = displays(id, "whole");
  for (const [width, height] of [
    [720, 1280],
    [1080, 1920],
  ])
    for (const fill of [0.75, 0.6, 0.45])
      cell(id, { width, height, fill, ...handheld }, shown, {
        test: "camera resolution",
        draw: "whole",
        frame: `${width}×${height}`,
        fill,
        pxPerModule: pxPerModule(id, fill * width),
      });
}

writeFileSync(
  new URL("sweep.json", import.meta.url),
  `${JSON.stringify({ synthetic: true, decoder: "jsqr 1.4.0", trialsPerCell: TRIALS, payloads: PAYLOADS, rows }, null, 1)}\n`,
);
