import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  BalanceDisplay,
  SimulatedBalanceDisplay,
  balanceDigits,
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
  /** Mark-to-market equity does not earn the private balance's APY. */
  equity?: number;
  enabled: boolean;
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
  equity = 0,
  apr,
  fetchedAt,
  holdingsKey,
  enabled,
  hidden,
  syncing = false,
  simulated = false,
  simulation,
  label = en("Estimated private balance"),
  testId = "private-balance",
}: AnimatedBalanceProps) {
  // Render known principal even before effects run.
  const digits = balanceDigits(balance + equity);
  const model = useRef<Pick<BalanceDisplay, "value"> | null>(null);
  /** What the figure shows over time; the loop paints it. */
  const motion = useRef<BalanceMotion | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const mainLength = useRef(0);
  const main = useRef<HTMLSpanElement>(null);
  const extra = useRef<HTMLSpanElement>(null);
  /** The account the figure shows: another one shows at once, never rolls from this one. */
  const holdings = useRef(holdingsKey);
  const [wheels] = useState(() => ({
    main: new OdometerText(),
    extra: new OdometerText(),
  }));
  const inViewport = useRef(false);
  /** Restarts the animation loop once the motion changes (it stops while the figure holds still). */
  const wake = useRef(() => {});

  const caption = say(label);
  const captionRef = useRef(caption);
  const paint = (at: Moment, reduced = false) => {
    const current = motion.current;
    if (!current || !main.current) return;
    // No geometry reads or React state updates in the animation loop.
    const perSecond = reduced ? 0 : rateOf(current, at);
    const glyphs = odometerGlyphs(current.value(at), perSecond);
    // Only a carry across a place boundary can change how much room the amount needs.
    if (mainLength.current !== glyphs.main.length) {
      mainLength.current = glyphs.main.length;
      container.current?.style.setProperty(
        "--amount-chars",
        String(mainLength.current),
      );
    }
    wheels.main.paint(main.current, glyphs.main);
    wheels.extra.paint(extra.current, glyphs.extra);
    // VoiceOver reads the whole amount once, instead of stopping on every
    // wheel. Keep the hidden state free of amounts, including on a late frame.
    const name = `${captionRef.current} ${glyphs.amount}`;
    if (container.current && container.current.ariaLabel !== name) {
      container.current.ariaLabel = name;
    }
  };

  useLayoutEffect(() => {
    captionRef.current = caption;
    const at = moment();
    const reduced = matchMedia(REDUCED_MOTION).matches;
    if (hidden) {
      mainLength.current = 0;
      container.current?.style.removeProperty("--amount-chars");
    }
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
    const principal = model.current;
    motion.current = moveFigure(
      motion.current,
      {
        balance: balance + equity,
        live:
          principal && equity
            ? { value: (now) => principal.value(now) + equity }
            : principal,
        apr,
        syncing,
        reduced,
      },
      at,
      shown,
    );
    // Initial values and account changes are visible before the first paint.
    paint(at, reduced);
    wake.current();
  }, [
    balance,
    equity,
    apr,
    caption,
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
      lastPaint = -Infinity;
      if (!visible || document.hidden) return;
      if (reduced.matches) paint(moment(), true);
      else request = requestAnimationFrame(tick);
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
      observer.disconnect();
      document.removeEventListener("visibilitychange", resume);
      reduced.removeEventListener("change", resume);
    };
  }, [hidden]);

  return (
    <div
      ref={container}
      className="live-balance"
      role="group"
      aria-label={hidden ? t("Balance hidden") : `${caption} ${digits.main}`}
      data-testid={testId}
    >
      {hidden ? (
        <span aria-hidden="true">••••••</span>
      ) : (
        <>
          <span ref={main} aria-hidden="true">
            {digits.main}
          </span>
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
  hidden,
  label = en("Estimated private balance"),
  testId = "private-balance",
}: {
  value: number;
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
