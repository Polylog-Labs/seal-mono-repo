import { EXTRA_DIGITS } from "./balance-display";

/**
 * How the balance figure moves over time. Display only: nothing here values or spends funds.
 *
 * A figure is always one of:
 * - following its live estimate (`BalanceDisplay`, or the demo's simulation) once the balance is
 *   confirmed, moving with its rate;
 * - creeping while a sync confirms saved figures: the last digit turns slowly instead of holding
 *   still (`SYNC_CREEP_PER_SECOND`, far under a cent over any sync);
 * - holding still otherwise.
 *
 * The figure never jumps on screen. When a creep ends (the sync confirmed a figure, or ended
 * without one), or the figure would otherwise land somewhere new (a price move, a deposit, a
 * loss), it rolls there, up or down, over `SETTLE_MS`, its speed easing into the new figure's.
 * Another account's figure, and any figure under reduced motion, shows at once. `moveFigure`
 * picks the motion; `LiveBalance.tsx` paints it.
 */
export interface BalanceMotion {
  /** The figure at a moment. */
  value(at: Moment): number;
  /** Whether it is still changing at `at`: the animation loop stops once it isn't. */
  moving(at: Moment): boolean;
}

/**
 * A moment on two clocks, in ms. The wall clock (`Date.now()`) dates the yield estimate; the
 * frame clock (`performance.now()`) times the creep and the roll, which are animations: a clock
 * that is set, or frozen in a test, never stalls or skips them.
 */
export interface Moment {
  wall: number;
  frame: number;
}

/** What the figure is asked to show. */
export interface BalanceFigure {
  /** The balance, confirmed or as saved, in USD. */
  balance: number;
  /** The live estimate (by the wall clock) once the balance may grow with yield; null while it
   * must not. */
  live: { value(now: number): number } | null;
  /** The live estimate's rate: at 0 it holds still. */
  apr: number;
  /** A sync is confirming `balance`. */
  syncing: boolean;
  /** The reader prefers reduced motion: no creep and no roll. */
  reduced: boolean;
}

/** One step of the figure's last digit: $0.00000001. */
export const LAST_DIGIT_STEP = 10 ** -(2 + EXTRA_DIGITS);
/**
 * While a sync confirms saved figures, the last digit turns about three steps a second: visibly
 * alive, yet slower than the yield on any balance over about $20 at 5%.
 */
export const SYNC_CREEP_PER_SECOND = 3 * LAST_DIGIT_STEP;
/** How long the figure takes to roll from a sync's creep to the next figure. */
export const SETTLE_MS = 800;
/** A change smaller than this (a hundred steps of the last digit) is noise, not a jump to roll. */
const JUMP = 100 * LAST_DIGIT_STEP;
/** One display frame at 60 Hz: the span the figure's speed is measured over. */
const FRAME_MS = 1000 / 60;

class HoldStill implements BalanceMotion {
  constructor(readonly balance: number) {}
  value() {
    return this.balance;
  }
  moving() {
    return false;
  }
}

class SyncCreep implements BalanceMotion {
  constructor(
    readonly balance: number,
    readonly startedAt: number,
  ) {}
  value({ frame }: Moment) {
    const seconds = Math.max(0, frame - this.startedAt) / 1000;
    return this.balance + SYNC_CREEP_PER_SECOND * seconds;
  }
  moving() {
    return true;
  }
}

/** The figure as it was a moment ago, carrying on at its pace: where a roll to a jump starts. */
class Drift implements BalanceMotion {
  constructor(
    readonly shown: Shown,
    readonly startedAt: number,
  ) {}
  value({ frame }: Moment) {
    const seconds = (frame - this.startedAt) / 1000;
    return this.shown.value + this.shown.perSecond * seconds;
  }
  moving() {
    return true;
  }
}

class Following implements BalanceMotion {
  constructor(
    readonly live: { value(now: number): number },
    readonly apr: number,
  ) {}
  value({ wall }: Moment) {
    return this.live.value(wall);
  }
  moving() {
    return this.apr !== 0;
  }
}

/** Blends one motion into the next over `SETTLE_MS` of the frame clock, easing in and out. */
class Settle implements BalanceMotion {
  constructor(
    readonly from: BalanceMotion,
    readonly to: BalanceMotion,
    readonly startedAt: number,
  ) {}
  settled({ frame }: Moment) {
    return frame >= this.startedAt + SETTLE_MS;
  }
  value(at: Moment) {
    const t = Math.min(1, Math.max(0, (at.frame - this.startedAt) / SETTLE_MS));
    const eased = t * t * (3 - 2 * t);
    const to = this.to.value(at);
    if (eased === 1) return to;
    return Math.max(0, this.from.value(at) * (1 - eased) + to * eased);
  }
  moving(at: Moment) {
    return !this.settled(at) || this.to.moving(at);
  }
}

/** The motion `figure` asks for; `previous` itself when nothing changed. */
function target(
  previous: BalanceMotion | null,
  { balance, live, apr, syncing, reduced }: BalanceFigure,
  at: Moment,
): BalanceMotion {
  if (live)
    return previous instanceof Following &&
      previous.live === live &&
      previous.apr === apr
      ? previous
      : new Following(live, apr);
  if (syncing && balance > 0 && !reduced)
    return previous instanceof SyncCreep && previous.balance === balance
      ? previous
      : new SyncCreep(balance, at.frame);
  return previous instanceof HoldStill && previous.balance === balance
    ? previous
    : new HoldStill(balance);
}

/** What the figure showed just before a change, and how fast it moved. */
export interface Shown {
  value: number;
  perSecond: number;
}

/**
 * The motion that shows `figure` from `at`, carrying on from `current`: the same motion when
 * nothing changed, a roll when a creep gives way to something new (a roll under way keeps its
 * clock and takes the new figure as its end), and otherwise the new motion at once.
 *
 * With `shown`, a figure that would land somewhere new rolls there from it instead. Leave it out
 * where the figure should change at once: the first paint, or another account.
 */
export function moveFigure(
  current: BalanceMotion | null,
  figure: BalanceFigure,
  at: Moment,
  shown?: Shown,
): BalanceMotion {
  const next = carryOn(current, figure, at);
  if (
    shown &&
    !figure.reduced &&
    Math.abs(next.value(at) - shown.value) >= JUMP
  )
    return new Settle(new Drift(shown, at.frame), next, at.frame);
  return next;
}

function carryOn(
  current: BalanceMotion | null,
  figure: BalanceFigure,
  at: Moment,
): BalanceMotion {
  if (current instanceof Settle && current.settled(at)) current = current.to;
  const previous = current instanceof Settle ? current.to : current;
  const next = target(previous, figure, at);
  if (current && next === previous) return current;
  if (figure.reduced) return next;
  // A roll under way keeps its start and where it began, and heads for the new figure instead:
  // however often the figure changes, it lands within SETTLE_MS.
  if (current instanceof Settle)
    return new Settle(current.from, next, current.startedAt);
  return current instanceof SyncCreep
    ? new Settle(current, next, at.frame)
    : next;
}

/** How fast the figure moves at `at`, in USD a second, over the last display frame. */
export function rateOf(motion: BalanceMotion, at: Moment) {
  if (!motion.moving(at)) return 0;
  const before = { wall: at.wall - FRAME_MS, frame: at.frame - FRAME_MS };
  return ((motion.value(at) - motion.value(before)) * 1000) / FRAME_MS;
}
