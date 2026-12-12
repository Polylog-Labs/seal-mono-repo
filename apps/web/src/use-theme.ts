import { useEffect, useState } from "react";

export type Appearance = "system" | "light" | "blue";
export function readAppearance(): Appearance {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem("seal:appearance");
  } catch {
    /* Storage may be disabled in a private browser. */
  }
  return saved === "light" || saved === "blue" ? saved : "system";
}
export function applyAppearance(theme: Appearance) {
  const resolved =
    theme === "system"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "blue"
        : "light"
      : theme;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme =
    resolved === "blue" ? "dark" : "light";
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", resolved === "blue" ? "#070e1b" : "#f8fafd");
}
export function useTheme() {
  const [theme, setTheme] = useState<Appearance>(readAppearance);
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => applyAppearance(theme);
    apply();
    try {
      localStorage.setItem("seal:appearance", theme);
    } catch {
      /* The theme still works for this session. */
    }
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme]);
  return [theme, setTheme] as const;
}
