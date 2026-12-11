import { useEffect, useState, type CSSProperties } from "react";
import { t } from "../../../shared/i18n/core";

/** When this page started loading SEAL (the main chunk runs this once). */
const started = performance.now();
/** A load that ends this soon paints the app once, without flashing the boot screen first. */
const GRACE_MS = 300;
/** The progress bar's sweep (`boot-loading` in preview.css). */
const SWEEP_MS = 1500;

/**
 * "Entering the private pool…". Plain, it is the boot screen's content (`LoadingApp` adds the
 * grace period). As a `cover` it is the open account's boot screen: fixed over the app, which
 * loads hidden underneath, and shown once the page has been loading for longer than the grace
 * period, whichever screen showed it first.
 */
export function BootScreen({ cover = false }: { cover?: boolean }) {
  const [shown, setShown] = useState(
    () => !cover || performance.now() - started >= GRACE_MS,
  );
  useEffect(() => {
    if (shown) return;
    const timer = setTimeout(
      () => setShown(true),
      GRACE_MS - (performance.now() - started),
    );
    return () => clearTimeout(timer);
  }, [shown]);
  return (
    <div
      className={`boot-screen${cover ? " boot-cover" : ""}`}
      role="status"
      aria-label={shown ? undefined : t("Loading SEAL…")}
    >
      {shown && (
        <>
          <strong>
            {"seal"}
            <span>.</span>
          </strong>
          <p>{t("Entering the private pool…")}</p>
          <Progress />
        </>
      )}
    </div>
  );
}

/** In step with the page's clock: a boot screen taking over from another carries the bar's sweep
 * on where it was, rather than starting it again. */
function Progress() {
  const [phase] = useState(
    () =>
      ({
        "--boot-phase": `${-(performance.now() % SWEEP_MS)}ms`,
      }) as CSSProperties,
  );
  return <span className="boot-progress" style={phase} />;
}
