const systemTheme = matchMedia("(prefers-color-scheme: dark)");
let preference: string | null = null;
try {
  preference = localStorage.getItem("seal:landing-theme");
} catch {
  // The policies remain accessible when browser storage is unavailable.
}
function applyTheme() {
  document.documentElement.dataset.theme =
    preference === "light" || preference === "dark"
      ? preference
      : systemTheme.matches
        ? "dark"
        : "light";
}
applyTheme();
systemTheme.addEventListener("change", applyTheme);
