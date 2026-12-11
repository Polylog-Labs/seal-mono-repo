// Shared by the landing page, live app, and sandbox. ?pool=1 and ?pool=2 compare
// pool variations.
const current = {
  savings: new URL(
    "../web/public/illustrations/seal-savings.webp",
    import.meta.url,
  ).href,
  overview: new URL(
    "../web/public/illustrations/seal-savings.webp",
    import.meta.url,
  ).href,
  ethereum: new URL(
    "../web/public/illustrations/seal-ethereum.webp",
    import.meta.url,
  ).href,
  transfer: new URL(
    "../web/public/illustrations/seal-transfer.webp",
    import.meta.url,
  ).href,
  privacy: new URL(
    "../web/public/illustrations/seal-privacy.webp",
    import.meta.url,
  ).href,
  poolLanding: new URL(
    "../web/public/illustrations/seal-pool-1.webp",
    import.meta.url,
  ).href,
  poolApp: new URL(
    "../web/public/illustrations/seal-pool-2.webp",
    import.meta.url,
  ).href,
  party: new URL("../web/public/illustrations/seal-party.webp", import.meta.url)
    .href,
};

export const illustrations = { ...current };
const pool = new URLSearchParams(window.location.search).get("pool");
if (pool === "1" || pool === "2") {
  illustrations.poolLanding = illustrations.poolApp =
    pool === "1" ? current.poolLanding : current.poolApp;
}
