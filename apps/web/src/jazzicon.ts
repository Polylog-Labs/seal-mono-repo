/**
 * MetaMask's Jazzicon for a wallet (EOA) address, as data for an SVG. It is the icon MetaMask,
 * CoW Swap and most wallets draw for the same address, so a person's wallet looks familiar here.
 * A port of @metamask/jazzicon 2.0.0 (with mersenne-twister 1.1.0 and color 0.11.4's hue
 * rotation), checked against it in jazzicon.test.ts, without its DOM code or dependencies.
 */
const PALETTE = [
  "#01888C",
  "#FC7500",
  "#034F5D",
  "#F73F01",
  "#FC1960",
  "#C7144C",
  "#F3C100",
  "#1598F2",
  "#2465E1",
  "#F19E02",
];
const SHAPES = 3;
const WOBBLE = 30;

/** MT19937, as mersenne-twister 1.1.0 seeds and draws it: random() is int32 / 2^32. */
class MersenneTwister {
  private state = new Uint32Array(624);
  private index = 625;
  constructor(seed: number) {
    this.state[0] = seed >>> 0;
    for (let i = 1; i < 624; i++) {
      const prev = this.state[i - 1] ^ (this.state[i - 1] >>> 30);
      this.state[i] =
        ((((prev & 0xffff0000) >>> 16) * 1812433253) << 16) +
        (prev & 0x0000ffff) * 1812433253 +
        i;
    }
    this.index = 624;
  }
  private int32() {
    const mt = this.state;
    if (this.index >= 624) {
      for (let k = 0; k < 624; k++) {
        const y = (mt[k] & 0x80000000) | (mt[(k + 1) % 624] & 0x7fffffff);
        mt[k] = mt[(k + 397) % 624] ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      }
      this.index = 0;
    }
    let y = mt[this.index++];
    y ^= y >>> 11;
    y ^= (y << 7) & 0x9d2c5680;
    y ^= (y << 15) & 0xefc60000;
    y ^= y >>> 18;
    return y >>> 0;
  }
  random() {
    return this.int32() * (1 / 4294967296);
  }
}

/** color 0.11.4: hex to rounded HSL, rotate the hue, back to rounded RGB, as #RRGGBB. */
function rotateHue(hex: string, degrees: number) {
  const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r, g, b] = rgb;
  const min = Math.min(r, g, b);
  const max = Math.max(r, g, b);
  const delta = max - min;
  let h =
    max === min
      ? 0
      : r === max
        ? (g - b) / delta
        : g === max
          ? 2 + (b - r) / delta
          : 4 + (r - g) / delta;
  h = Math.min(h * 60, 360);
  if (h < 0) h += 360;
  const l = (min + max) / 2;
  const s =
    max === min ? 0 : l <= 0.5 ? delta / (max + min) : delta / (2 - max - min);
  let hue = (Math.round(h) + degrees) % 360;
  if (hue < 0) hue += 360;
  const hsl = [
    Math.round(Math.max(0, Math.min(360, hue))),
    Math.round(s * 100),
    Math.round(l * 100),
  ];
  const out = hslToRgb(hsl);
  return (
    "#" +
    out
      .map((v) =>
        Math.round(Math.max(0, Math.min(255, Math.round(v))))
          .toString(16)
          .toUpperCase()
          .padStart(2, "0"),
      )
      .join("")
  );
}
function hslToRgb([h360, s100, l100]: number[]) {
  const h = h360 / 360;
  const s = s100 / 100;
  const l = l100 / 100;
  if (s === 0) return [l * 255, l * 255, l * 255];
  const t2 = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const t1 = 2 * l - t2;
  return [0, 1, 2].map((i) => {
    let t3 = h + (1 / 3) * -(i - 1);
    if (t3 < 0) t3++;
    if (t3 > 1) t3--;
    const value =
      6 * t3 < 1
        ? t1 + (t2 - t1) * 6 * t3
        : 2 * t3 < 1
          ? t2
          : 3 * t3 < 2
            ? t1 + (t2 - t1) * (2 / 3 - t3) * 6
            : t1;
    return value * 255;
  });
}

export interface Jazzicon {
  background: string;
  /** Square tiles the size of the icon, each moved and turned about its centre. */
  shapes: { x: number; y: number; rotate: number; fill: string }[];
}

/** MetaMask seeds the icon with the address's first four bytes. */
export const jazziconSeed = (address: string) =>
  parseInt(address.slice(2, 10), 16) || 0;

/** The icon for an address, drawn in a `size` × `size` box. */
export function jazzicon(address: string, size = 100): Jazzicon {
  const random = new MersenneTwister(jazziconSeed(address));
  const amount = random.random() * 30 - WOBBLE / 2;
  const colors = PALETTE.map((hex) => rotateHue(hex, amount));
  const pick = () => {
    random.random();
    return colors.splice(Math.floor(colors.length * random.random()), 1)[0];
  };
  const background = pick();
  const shapes = Array.from({ length: SHAPES }, (_, i) => {
    const first = random.random();
    const angle = Math.PI * 2 * first;
    const velocity =
      (size / SHAPES) * random.random() + (i * size) / SHAPES;
    const second = random.random();
    return {
      x: Math.cos(angle) * velocity,
      y: Math.sin(angle) * velocity,
      rotate: Number((first * 360 + second * 180).toFixed(1)),
      fill: pick(),
    };
  });
  return { background, shapes };
}
