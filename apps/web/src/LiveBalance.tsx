import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  BalanceDisplay,
  SimulatedBalanceDisplay,
  balanceDigits,
  compactDigits,
  type BalanceQuote,
} from "./balance-display";
import {
  moveFigure,
  rateOf,
  type BalanceMotion,
  type Moment,
} from "./balance-motion";
import { OdometerText, odometerGlyphs } from "./balance-odometer";
import { en, say, t } from "../../shared/i18n/core";

type AnimatedBalanceProps = BalanceQuote & {
  enabled: boolean;
  /** Only the personal estimate needs to show changes smaller than a cent. */
  compact?: "estimate" | "cents";
  hidden: boolean;
  /** A sync is confirming the balance: a figure that would hold still creeps, then rolls to the
   * confirmed one (balance-motion.ts). */
  syncing?: boolean;
  simulated?: boolean;
  simulation?: Pick<SimulatedBalanceDisplay, "value">;
  label?: string;
  testId?: string;
};

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";
const moment = (): Moment => ({ wall: Date.now(), frame: performance.now() });

/** Whether any of `element` is in the viewport now, as the observer will report it. */
function onScreen(element: Element) {
  const box = element.getBoundingClientRect();
  return (
    box.width > 0 &&
    box.height > 0 &&
    box.bottom > 0 &&
    box.right > 0 &&
    box.top < window.innerHeight &&
    box.left < window.innerWidth
  );
}

/**
 * The balance as odometer wheels (balance-odometer.ts), moved by `moveFigure`. React renders the
 * figure's text; the painter then owns the two groups' children and writes only what changed.
 */
export const AnimatedBalance = memo(function AnimatedBalance({
  balance,
  apr,
  fetchedAt,
  holdingsKey,
  enabled,
  compact,
  hidden,
  syncing = false,
  simulated = false,
  simulation,
  label = en("Estimated private balance"),
  testId = "private-balance",
}: AnimatedBalanceProps) {
  // Render known principal even before effects run.
  const accrue = enabled && balance > 0 && apr !== 0;
  const digits = compact
    ? compactDigits(balance, compact === "estimate" && accrue)
    : balanceDigits(balance);
  const model = useRef<Pick<BalanceDisplay, "value"> | null>(null);
  /** What the figure shows over time; the loop paints it. */
  const motion = useRef<BalanceMotion | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const compactAmount = useRef<HTMLSpanElement>(null);
  const main = useRef<HTMLSpanElement>(null);
  const extra = useRef<HTMLSpanElement>(null);
  /** The account the figure shows: another one shows at once, never rolls from this one. */
  const holdings = useRef(holdingsKey);
  const [wheels] = useState(() => ({
    main: new OdometerText(),
    extra: new OdometerText(),
  }));
  const inViewport = useRef(false);
  const displayed = useRef({ balance, accrue });
  /** Restarts the animation loop once the motion changes (it stops while the figure holds still). */
  const wake = useRef(() => {});

  const paint = (at: Moment) => {
    const current = motion.current;
    if (!current) return;
    if (compact) {
      const next = compactDigits(
        model.current?.value(at.wall) ?? displayed.current.balance,
        compact === "estimate" && displayed.current.accrue,
      );
      if (main.current && main.current.textContent !== next.main) {
        main.current.textContent = next.main;
        compactAmount.current?.style.setProperty(
          "--amount-chars",
          String(next.main.length),
        );
      }
      if (extra.current && extra.current.textContent !== next.extra)
        extra.current.textContent = next.extra;
      return;
    }
    // No geometry reads or React state updates in the animation loop.
    const perSecond = rateOf(current, at);
    const glyphs = odometerGlyphs(current.value(at), perSecond);
    wheels.main.paint(main.current, glyphs.main);
    wheels.extra.paint(extra.current, glyphs.extra);
  };

  useLayoutEffect(() => {
    const at = moment();
    displayed.current = { balance, accrue };
    // The figure on screen before this change (read before the estimate updates): a change that
    // would make it jump rolls from here. Another account's figure shows at once.
    const before = motion.current;
    const shown =
      before && holdings.current === holdingsKey
        ? { value: before.value(at), perSecond: rateOf(before, at) }
        : undefined;
    holdings.current = holdingsKey;
    if (!enabled) {
      model.current = null;
    } else {
      const quote = { balance, apr, fetchedAt, holdingsKey };
      if (simulated && simulation) {
        model.current = simulation;
      } else if (
        !(
          model.current instanceof BalanceDisplay ||
          model.current instanceof SimulatedBalanceDisplay
        )
      ) {
        model.current = new (
          simulated ? SimulatedBalanceDisplay : BalanceDisplay
        )(quote);
      } else {
        model.current.update(quote, at.wall);
      }
    }
    motion.current = moveFigure(
      motion.current,
      {
        balance,
        live: model.current,
        apr,
        syncing,
        reduced: matchMedia(REDUCED_MOTION).matches,
      },
      at,
      shown,
    );
    // Initial values and account changes are visible before the first paint.
    paint(at);
    wake.current();
  }, [
    balance,
    compact,
    apr,
    fetchedAt,
    holdingsKey,
    enabled,
    hidden,
    syncing,
    simulated,
    simulation,
  ]);

  useEffect(() => {
    if (hidden) return;
    const element = container.current;
    if (!element) return;
    const reduced = matchMedia(REDUCED_MOTION);
    let request = 0;
    let timer: number | undefined;
    // Retain visibility when the figure is shown again; waiting for a fresh observer callback
    // would introduce an avoidable gap in the digits. A figure that has never been observed is
    // measured now, so it moves from the first frame rather than after the observer's first,
    // asynchronous callback.
    let visible = inViewport.current || onScreen(element);
    inViewport.current = visible;
    let lastPaint = -Infinity;
    const tick = (time: number) => {
      const at = moment();
      const moving = motion.current?.moving(at) ?? false;
      if (moving) request = requestAnimationFrame(tick);
      // Follow display frames, capped at 60 Hz on high-refresh screens. The last paint, once
      // the figure holds still, rests every wheel.
      if (moving && time - lastPaint < 1000 / 60 - 1) return;
      lastPaint = time;
      paint(at);
    };
    const resume = () => {
      cancelAnimationFrame(request);
      window.clearInterval(timer);
      lastPaint = -Infinity;
      if (!visible || document.hidden) return;
      // The compact amount updates in place while visible. A few samples
      // per second show small gains without running an odometer frame loop.
      if (compact) {
        paint(moment());
        if (displayed.current.accrue)
          timer = window.setInterval(
            () => paint(moment()),
            reduced.matches || compact === "cents" ? 1000 : 250,
          );
      } else if (!reduced.matches) request = requestAnimationFrame(tick);
    };
    // No polling or offscreen work; resume from the current estimate, not a
    // backlog of frames. This never changes confirmed balances or RPC cadence.
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      inViewport.current = visible;
      resume();
    });
    observer.observe(element);
    document.addEventListener("visibilitychange", resume);
    reduced.addEventListener("change", resume);
    wake.current = resume;
    resume();
    return () => {
      wake.current = () => {};
      cancelAnimationFrame(request);
      window.clearInterval(timer);
      observer.disconnect();
      document.removeEventListener("visibilitychange", resume);
      reduced.removeEventListener("change", resume);
    };
  }, [hidden, compact]);

  return (
    <div
      ref={container}
      className="live-balance"
      role="group"
      aria-label={hidden ? t("Balance hidden") : say(label)}
      data-testid={testId}
    >
      {hidden ? (
        <span aria-hidden="true">••••••</span>
      ) : compact ? (
        <span
          className="balance-cents"
          ref={compactAmount}
          style={
            { "--amount-chars": digits.main.length } as React.CSSProperties
          }
        >
          <span ref={main}>{digits.main}</span>
          <span ref={extra} className="balance-fraction" aria-hidden="true">
            {digits.extra}
          </span>
        </span>
      ) : (
        <>
          <span ref={main}>{digits.main}</span>
          <span className="micro-digits" aria-hidden="true">
            <span ref={extra} className="micro-digits-value">
              {digits.extra}
            </span>
          </span>
        </>
      )}
    </div>
  );
});

export function LiveBalance({
  value,
  compact = false,
  hidden,
  label = en("Estimated private balance"),
  testId = "private-balance",
}: {
  value: number;
  compact?: boolean;
  hidden: boolean;
  label?: string;
  testId?: string;
}) {
  const digits = balanceDigits(value);
  return (
    <div
      className="live-balance"
      role="group"
      aria-label={hidden ? t("Balance hidden") : say(label)}
      data-testid={testId}
    >
      {hidden ? (
        <span aria-hidden="true">••••••</span>
      ) : compact ? (
        <span>{compactDigits(value).main}</span>
      ) : (
        <>
          <span>{digits.main}</span>
          <span className="micro-digits" aria-hidden="true">
            <span className="micro-digits-value">{digits.extra}</span>
          </span>
        </>
      )}
    </div>
  );
}
