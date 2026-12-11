/** Exact decimal text for display/input defaults without loading a contract client. */
export function decimalUnits(value: bigint, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 80)
    throw new RangeError("Invalid token decimals");
  const sign = value < 0n ? "-" : "";
  const digits = (value < 0n ? -value : value)
    .toString()
    .padStart(decimals + 1, "0");
  if (decimals === 0) return sign + digits;
  return `${sign}${digits.slice(0, -decimals)}.${digits.slice(-decimals).replace(/0+$/, "") || "0"}`;
}

/** Group a decimal string without rounding through a JavaScript number. */
export function commify(value: string | number): string {
  const text = String(value);
  if (!/^-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/.test(text))
    throw new Error("Invalid decimal amount");
  const negative = text.startsWith("-");
  const [integer, fraction] = text.replace(/^-/, "").split(".");
  const whole = (integer.replace(/^0+(?=\d)/, "") || "0").replace(
    /\B(?=(\d{3})+(?!\d))/g,
    ",",
  );
  return `${negative ? "-" : ""}${whole}${fraction === undefined ? "" : `.${fraction.replace(/0+$/, "") || "0"}`}`;
}
