const MIN_CSS = 280;

/**
 * Device pixels per module for a code of `modules` a side (its quiet zone included): whole, so every
 * module is equally wide, and enough to show the code at 280 CSS pixels or more. In a narrower
 * space it is the largest whole number that fits.
 */
export function qrModulePixels(modules: number, ratio: number, space: number) {
  const wanted = Math.ceil((MIN_CSS * ratio) / modules);
  const fits = Math.floor((space * ratio) / modules);
  return Math.max(1, Math.min(wanted, fits));
}
