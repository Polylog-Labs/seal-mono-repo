// A synthetic camera: shows a QR code on a screen and photographs it.
import type { QRCode as QRCodeType } from "qrcode";
// The renderer the app's `toDataURL` call uses.
import { getOptions, qrToImageData } from "qrcode/lib/renderer/utils.js";
import { randomSource } from "./candidates.ts";

export interface Gray {
  width: number;
  height: number;
  data: Float32Array;
}

/** The image AddressQr.tsx draws: 640 px, 4-module margin, dark green on white. */
function appImage(code: QRCodeType, width: number): Gray {
  const options = getOptions({
    width,
    margin: 4,
    color: { dark: "#102b26", light: "#ffffff" },
  });
  const rgba = new Uint8ClampedArray(width * width * 4);
  qrToImageData(rgba, code, options);
  const data = new Float32Array(width * width);
  for (let i = 0; i < data.length; i++)
    data[i] =
      0.2126 * rgba[i * 4] + 0.7152 * rgba[i * 4 + 1] + 0.0722 * rgba[i * 4 + 2];
  return { width, height: width, data };
}

/** Area-averaged resize, standing in for the browser scaling the image. */
function resize(source: Gray, size: number): Gray {
  if (size === source.width) return source;
  const ratio = source.width / size;
  const weights = Array.from({ length: size }, (_, i) => {
    const from = i * ratio,
      to = Math.min(source.width, from + ratio);
    const list: [number, number][] = [];
    for (let p = Math.floor(from); p < to; p++)
      list.push([p, Math.min(p + 1, to) - Math.max(p, from)]);
    return list;
  });
  const data = new Float32Array(size * size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let sum = 0;
      for (const [sy, wy] of weights[y])
        for (const [sx, wx] of weights[x])
          sum += source.data[sy * source.width + sx] * wx * wy;
      data[y * size + x] = sum / (ratio * ratio);
    }
  return { width: size, height: size, data };
}

/** The code as screen pixels: a `source` px image shown at `css` × `dpr`. */
export function screen(code: QRCodeType, css = 280, dpr = 2, source = 640) {
  return resize(appImage(code, source), Math.round(css * dpr));
}

export interface Shot {
  /** Camera frame, in pixels. */
  width: number;
  height: number;
  /** Image side (with its quiet zone) over the frame's short side. */
  fill: number;
  rotate?: number;
  /** Degrees away from face-on, about a random axis. */
  tilt?: number;
  /** Radial distortion at the frame's half short side. */
  lens?: number;
  /** Gaussian blur, standard deviation in frame pixels. */
  blur?: number;
  /** Gaussian noise, standard deviation in 8-bit levels. */
  noise?: number;
  /** 1 keeps full contrast. */
  contrast?: number;
  /** Brightness lost from one side of the frame to the other, 0 to 1. */
  shade?: number;
}

/** Photographs `display`. Returns RGBA, as `getImageData` would. */
export function photograph(display: Gray, shot: Shot, seed: number) {
  const random = randomSource(seed);
  const gaussian = () =>
    Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const { width, height, fill } = shot;
  const short = Math.min(width, height);
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  // Every shot has a little hand wobble.
  const angle = radians((shot.rotate ?? 0) + (random() - 0.5) * 4);
  const tilt = radians((shot.tilt ?? 0) + random() * 2);
  const axis = random() * 2 * Math.PI;
  const cx = width / 2 + (random() - 0.5) * short * 0.04;
  const cy = height / 2 + (random() - 0.5) * short * 0.04;
  const side = fill * short;
  // Plane through the display, seen from three code-sides away.
  const distance = 3 * side;
  const ax = Math.cos(axis),
    ay = Math.sin(axis),
    c = Math.cos(tilt),
    s = Math.sin(tilt);
  // Display axes in camera space: rotate in plane, then tilt about (ax, ay, 0).
  const tilted = (x: number, y: number) => {
    const dot = ax * x + ay * y,
      cross = ax * y - ay * x;
    return [
      x * c + ax * dot * (1 - c),
      y * c + ay * dot * (1 - c),
      cross * s,
    ] as const;
  };
  const [ux, uy, uz] = tilted(Math.cos(angle), Math.sin(angle));
  const [vx, vy, vz] = tilted(-Math.sin(angle), Math.cos(angle));
  const det = ux * vy - uy * vx;
  const k = shot.lens ?? 0;
  const scale = display.width / side;
  // The lens term uses the undistorted radius, so this is the inverse map.
  const sample = (fx: number, fy: number) => {
    let px = fx - cx,
      py = fy - cy;
    if (k) {
      const rx = (fx - width / 2) / (short / 2),
        ry = (fy - height / 2) / (short / 2);
      const grow = 1 + k * (rx * rx + ry * ry);
      px = (fx - width / 2) * grow + width / 2 - cx;
      py = (fy - height / 2) * grow + height / 2 - cy;
    }
    // Solve px = D·x/(D+z), py = D·y/(D+z) for display coordinates (a, b).
    const m11 = ux - (px * uz) / distance,
      m12 = vx - (px * vz) / distance,
      m21 = uy - (py * uz) / distance,
      m22 = vy - (py * vz) / distance;
    const d = m11 * m22 - m12 * m21;
    const a = (px * m22 - py * m12) / d,
      b = (m11 * py - m21 * px) / d;
    const x = Math.floor(a * scale + display.width / 2),
      y = Math.floor(b * scale + display.width / 2);
    return x < 0 || y < 0 || x >= display.width || y >= display.width
      ? 235
      : display.data[y * display.width + x];
  };
  if (Math.abs(det) < 1e-6) throw new Error("The code is edge-on");
  const supersample = 3;
  let frame = new Float32Array(width * height).fill(235);
  const reach = side * 0.85;
  const x0 = Math.max(0, Math.floor(cx - reach)),
    x1 = Math.min(width, Math.ceil(cx + reach)),
    y0 = Math.max(0, Math.floor(cy - reach)),
    y1 = Math.min(height, Math.ceil(cy + reach));
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      let sum = 0;
      for (let j = 0; j < supersample; j++)
        for (let i = 0; i < supersample; i++)
          sum += sample(x + (i + 0.5) / supersample, y + (j + 0.5) / supersample);
      frame[y * width + x] = sum / supersample ** 2;
    }
  if (shot.blur) frame = blur(frame, width, height, shot.blur);
  const contrast = shot.contrast ?? 1,
    shade = shot.shade ?? 0;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      let value = 128 + (frame[y * width + x] - 128) * contrast;
      value *= 1 - shade * (x / width);
      if (shot.noise) value += gaussian() * shot.noise;
      const at = (y * width + x) * 4;
      out[at] = out[at + 1] = out[at + 2] = value;
      out[at + 3] = 255;
    }
  return out;
}

function blur(source: Float32Array, width: number, height: number, sigma: number) {
  const radius = Math.ceil(sigma * 3);
  const kernel = Array.from({ length: radius * 2 + 1 }, (_, i) =>
    Math.exp(-((i - radius) ** 2) / (2 * sigma * sigma)),
  );
  const total = kernel.reduce((sum, weight) => sum + weight, 0);
  const pass = (from: Float32Array, dx: number, dy: number) => {
    const to = new Float32Array(from.length);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        let sum = 0;
        for (let i = -radius; i <= radius; i++) {
          const sx = Math.min(width - 1, Math.max(0, x + i * dx)),
            sy = Math.min(height - 1, Math.max(0, y + i * dy));
          sum += from[sy * width + sx] * kernel[i + radius];
        }
        to[y * width + x] = sum / total;
      }
    return to;
  };
  return pass(pass(source, 1, 0), 0, 1);
}
