// The same synthetic photos, read with macOS Vision as a stand-in for the
// iPhone camera app. It is not the camera app. macOS only. Writes vision.json.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { candidate, matrix } from "./candidates.ts";
import { photograph, screen } from "./camera.ts";

const TRIALS = 12,
  PAYLOADS = 4;
const ids = [
  "today-pre-M",
  "xwing-pre-b32-L",
  "xwing-pre-b32-M",
  "xwing-pre-b64-L",
  "mlkem1024-pre-b32-L",
];
const handheld = { blur: 0.7, noise: 2, tilt: 8, rotate: 6, lens: 0.01 };
const conditions = {
  handheld,
  "handheld, dim": { ...handheld, blur: 1, noise: 4, contrast: 0.5, shade: 0.3 },
};
const folder = mkdtempSync(join(tmpdir(), "seal-qr-"));
const rows: object[] = [];
let seed = 1;
try {
  execFileSync("swiftc", [
    "-O",
    fileURLToPath(new URL("vision-decode.swift", import.meta.url)),
    "-o",
    join(folder, "decode"),
  ]);
  for (const id of ids)
    for (const [condition, values] of Object.entries(conditions))
      for (const fill of [0.75, 0.5, 0.35]) {
        const expected = new Map<string, string>();
        for (let i = 0; i < TRIALS; i++) {
          const entry = candidate(id, 277 + (i % PAYLOADS));
          const size = { width: 1080, height: 1920 };
          const png = new PNG(size);
          png.data = Buffer.from(
            photograph(screen(matrix(entry)), { ...size, fill, ...values }, seed++),
          );
          writeFileSync(join(folder, `${i}.png`), PNG.sync.write(png));
          expected.set(`${i}.png`, entry.text);
        }
        const out = execFileSync(
          join(folder, "decode"),
          [...expected.keys()].map((name) => join(folder, name)),
          { encoding: "utf8" },
        );
        const passed = out
          .trimEnd()
          .split("\n")
          .filter((line) => {
            const [name, payload] = line.split("\t");
            return payload === expected.get(name);
          }).length;
        rows.push({
          candidate: id,
          condition,
          fill,
          pxPerModule: Number(
            ((fill * 1080) / (matrix(candidate(id)).modules.size + 8)).toFixed(2),
          ),
          passed,
          trials: TRIALS,
        });
        console.error(id, condition, fill, passed);
      }
} finally {
  rmSync(folder, { recursive: true });
}
writeFileSync(
  new URL("vision.json", import.meta.url),
  `${JSON.stringify({ synthetic: true, decoder: "macOS Vision", frame: "1080×1920", draw: "640 px", rows }, null, 1)}\n`,
);
