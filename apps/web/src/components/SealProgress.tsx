import { say, t } from "../../../shared/i18n/core";
import { useEffect, useState, type CSSProperties } from "react";

/** A stationary seal for unmeasured actions, or a bar for actions with tracked progress. */
export function SealProgress({
  progress,
  complete = false,
  label = t("Transaction in progress"),
  valueText,
  animateFromStart = false,
}: {
  progress?: number;
  complete?: boolean;
  label?: string;
  valueText?: string;
  animateFromStart?: boolean;
}) {
  const [started, setStarted] = useState(!animateFromStart);
  useEffect(() => {
    if (!animateFromStart) return;
    let next: number | undefined;
    const frame = requestAnimationFrame(() => {
      // Let the starting position paint before transitioning to the latest status.
      next = requestAnimationFrame(() => setStarted(true));
    });
    return () => {
      cancelAnimationFrame(frame);
      if (next !== undefined) cancelAnimationFrame(next);
    };
  }, [animateFromStart]);
  if (progress === undefined) {
    return (
      <div
        className="seal-loader"
        role="progressbar"
        aria-label={say(label)}
        aria-valuetext={valueText && say(valueText)}
      >
        <span className="seal-loader-ring" aria-hidden="true" />
        <img src="/seal-brand-small.webp" width="40" height="40" alt="" />
      </div>
    );
  }
  const visualProgress = started ? progress : 0;
  const swimmer = (
    <span
      className="proof-seal-position"
      style={animateFromStart ? undefined : { left: `${visualProgress}%` }}
      aria-hidden="true"
    >
      <img
        className="proof-swimmer"
        src="/seal-brand-small.webp"
        width="36"
        height="36"
        alt=""
      />
    </span>
  );
  return (
    <div
      className={`proof-progress-track seal-progress-track ${complete ? "is-complete" : ""}${animateFromStart ? " seal-progress-animated" : ""}`}
      style={
        animateFromStart
          ? ({
              "--seal-progress": visualProgress / 100,
              "--seal-progress-position": `${visualProgress}%`,
            } as CSSProperties)
          : undefined
      }
      role="progressbar"
      aria-label={say(label)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.floor(progress)}
      aria-valuetext={valueText && say(valueText)}
    >
      <span
        className="proof-progress-fill"
        style={animateFromStart ? undefined : { width: `${visualProgress}%` }}
      />
      {animateFromStart ? (
        <div className="seal-progress-motion">{swimmer}</div>
      ) : (
        swimmer
      )}
    </div>
  );
}
