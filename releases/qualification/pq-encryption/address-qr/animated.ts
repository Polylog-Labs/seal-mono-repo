// Sketch of the fallback: the same address as a loop of small QR codes.
// Prints frame counts and sizes, then scans synthetic loops with jsQR.
// Not a format: #276 would have to specify one.
import jsQRModule from "jsqr";
import QRCode from "qrcode";
import { base32, candidate, randomSource } from "./candidates.ts";
import { photograph, screen } from "./camera.ts";

const jsQR = ((jsQRModule as any).default ?? jsQRModule) as typeof jsQRModule.default;

/** Frame: "S" | set tag (4) | index | count | chunk, all in alphanumeric mode. */
export function split(payload: string, room: number) {
  const count = Math.ceil(payload.length / (room - 7));
  const size = Math.ceil(payload.length / count);
  const tag = payload.slice(-4);
  return Array.from(
    { length: count },
    (_, i) =>
      `S${tag}${base32(Uint8Array.of(i << 3))[0]}${base32(Uint8Array.of(count << 3))[0]}${payload.slice(i * size, (i + 1) * size)}`,
  );
}
/** Returns the payload once every frame of one set has been seen. */
export function collector() {
  const sets = new Map<string, Map<string, string>>();
  return (frame: string) => {
    const match = /^S([A-Z2-7]{4})([A-Z2-7])([A-Z2-7])([A-Z2-7]+)$/.exec(frame);
    if (!match) return null;
    const [, tag, index, count, chunk] = match;
    const key = tag + count;
    const set = sets.get(key) ?? new Map<string, string>();
    sets.set(key, set.set(index, chunk));
    const ordered = [...set].sort(([a], [b]) => order(a) - order(b));
    return set.size === order(count) ? ordered.map(([, part]) => part).join("") : null;
  };
}
const order = (letter: string) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(letter);

if (import.meta.main) {
  // Alphanumeric capacity of the version and level.
  const shapes = [
    { version: 10, level: "M", room: 311 },
    { version: 13, level: "M", room: 483 },
    { version: 15, level: "M", room: 600 },
    { version: 15, level: "L", room: 758 },
    { version: 20, level: "L", room: 1249 },
  ] as const;
  const FRAME_MS = 400;
  /** The app's scanner waits 200 ms between looks; decoding takes about 100 ms. */
  const LOOK_MS = 300;
  for (const { version, level, room } of shapes) {
    const times: number[] = [];
    let reads = 0,
      looks = 0,
      count = 0;
    for (let run = 0; run < 12; run++) {
      const payload = candidate("xwing-pre-b32-L", 277 + (run % 4)).text.split("seal.")[1];
      const frames = split(payload, room);
      count = frames.length;
      // Whole pixels per module: the app's 640 px image broke 69-module frames.
      const screens = frames.map((text) =>
        screen(
          QRCode.create(text, { errorCorrectionLevel: level, version }),
          280,
          2,
          (25 + 4 * version) * 8,
        ),
      );
      const add = collector();
      const random = randomSource(run + 1);
      let now = random() * FRAME_MS;
      for (let look = 0; look < 100; look++, now += LOOK_MS) {
        const pixels = photograph(
          screens[Math.floor(now / FRAME_MS) % count],
          { width: 720, height: 1280, fill: 0.75, blur: 0.7, noise: 2, tilt: 8, rotate: 6, lens: 0.01 },
          run * 1000 + look,
        );
        const result = jsQR(pixels, 720, 1280, { inversionAttempts: "dontInvert" });
        looks++;
        if (result) reads++;
        const done = result && add(result.data);
        if (done) {
          if (done !== payload) throw new Error("Frames joined wrongly");
          times.push((look + 1) * LOOK_MS);
          break;
        }
      }
    }
    times.sort((a, b) => a - b);
    console.log(
      `version ${version}-${level}: ${17 + 4 * version} modules, ${count} frames, ` +
        `${reads}/${looks} looks read, ${times.length}/12 runs finished, ` +
        `median ${times[times.length >> 1] / 1000} s, slowest ${times.at(-1)! / 1000} s`,
    );
  }
}
