import { useEffect, useState } from "react";

const preferenceKey = "seal:payment-sounds";
let memoryPreference = true;
let context: AudioContext | undefined;
let implementation: Promise<typeof import("./sound-synthesis")> | undefined;
export type PaymentSound = "received" | "sent";

export function soundsEnabled() {
  try {
    return localStorage.getItem(preferenceKey) !== "off";
  } catch {
    return memoryPreference;
  }
}

/** Call during a tap/key event. No audio implementation or media loads at boot. */
export function preparePaymentSounds() {
  if (!soundsEnabled()) return;
  try {
    context ??= new AudioContext();
    implementation ??= import("./sound-synthesis").catch((error) => {
      implementation = undefined;
      throw error;
    });
    void implementation.catch(() => {});
    // A chime a sync found while sound wasn't allowed yet plays now, once.
    if (context.state === "suspended")
      void context
        .resume()
        .then(() => arrivals.release())
        .catch(() => {});
    else arrivals.release();
  } catch {
    /* Sound is optional, including on browsers without Web Audio. */
  }
}

export function playPaymentSound(sound: PaymentSound) {
  if (!soundsEnabled() || !context || !implementation || document.hidden)
    return;
  const audio = context;
  void implementation
    .then(({ play }) => {
      if (soundsEnabled() && audio.state === "running" && !document.hidden)
        play(audio, sound);
    })
    .catch(() => {});
}

export function usePaymentSounds() {
  const [enabled, setEnabled] = useState(soundsEnabled);
  useEffect(() => {
    const update = () => setEnabled(soundsEnabled());
    const prepare = () => preparePaymentSounds();
    window.addEventListener("storage", update);
    window.addEventListener("seal:sound-preference", update);
    window.addEventListener("pointerdown", prepare, {
      passive: true,
    });
    window.addEventListener("keydown", prepare);
    return () => {
      window.removeEventListener("storage", update);
      window.removeEventListener("seal:sound-preference", update);
      window.removeEventListener("pointerdown", prepare);
      window.removeEventListener("keydown", prepare);
    };
  }, []);
  return {
    enabled,
    setEnabled: (next: boolean) => {
      memoryPreference = next;
      try {
        localStorage.setItem(preferenceKey, next ? "on" : "off");
      } catch {
        /* Optional preference. */
      }
      setEnabled(next);
      window.dispatchEvent(new Event("seal:sound-preference"));
      if (next) preparePaymentSounds();
    },
  };
}

/** Payments found within this long of the last chime are part of its burst: no second chime. */
export const ARRIVAL_BURST_MS = 5_000;
/** A chime the browser held back plays at the next tap or key only this soon after. */
export const HELD_CHIME_MS = 60_000;

/**
 * The chime for payments a sync found, which no tap of the owner's set off: one per burst, and
 * none with sounds off. A browser that keeps audio off until the page is used (autoplay rules)
 * holds one chime, never a queue, for the next tap or key, if that comes soon.
 */
export class ArrivalChime {
  private last = -Infinity;
  private held?: number;
  constructor(
    private readonly io: {
      enabled: () => boolean;
      /** The browser lets the page play sound now. */
      ready: () => boolean;
      play: () => void;
      now: () => number;
    },
  ) {}
  ring(): "off" | "burst" | "played" | "held" {
    if (!this.io.enabled()) return "off";
    const now = this.io.now();
    if (now - this.last < ARRIVAL_BURST_MS) return "burst";
    this.last = now;
    if (this.io.ready()) {
      this.held = undefined;
      this.io.play();
      return "played";
    }
    this.held = now;
    return "held";
  }
  /** Sound is allowed now (a tap or key): a held chime plays, once. */
  release() {
    const held = this.held;
    this.held = undefined;
    if (
      held !== undefined &&
      this.io.now() - held < HELD_CHIME_MS &&
      this.io.enabled()
    )
      this.io.play();
  }
}

const arrivals = new ArrivalChime({
  enabled: soundsEnabled,
  ready: () =>
    context?.state === "running" &&
    implementation !== undefined &&
    !document.hidden,
  play: () => playPaymentSound("received"),
  now: () => Date.now(),
});

/** Payments a sync found arrived: the "received" chime, once for them all. */
export function playArrivalSound() {
  return arrivals.ring();
}
