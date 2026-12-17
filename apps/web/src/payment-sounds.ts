import { useEffect, useState } from "react";
import type { ListedOrder } from "./order-history";
import successSound from "./action-success.mp3";

const preferenceKey = "seal:payment-sounds";
let memoryPreference = true;
let context: AudioContext | undefined;
let recording: Promise<AudioBuffer> | undefined;
let playing: AudioBufferSourceNode | undefined;

async function loadRecording(audio: AudioContext) {
  const response = await fetch(successSound);
  if (!response.ok) throw new Error("Could not load the notification sound");
  return audio.decodeAudioData(await response.arrayBuffer());
}

export function soundsEnabled() {
  try {
    return localStorage.getItem(preferenceKey) !== "off";
  } catch {
    return memoryPreference;
  }
}

/** Call during a tap/key event. The bundled recording loads once, after a gesture. */
export function preparePaymentSounds() {
  if (!soundsEnabled()) return;
  try {
    context ??= new AudioContext();
    if (!recording) {
      recording = loadRecording(context);
      void recording.catch(() => {
        recording = undefined;
      });
    }
    // A chime a sync found while sound wasn't allowed yet plays now, once.
    if (context.state !== "running")
      void context
        .resume()
        .then(() => arrivals.release())
        .catch(() => {});
    else arrivals.release();
  } catch {
    /* Sound is optional, including on browsers without Web Audio. */
  }
}

export function playPaymentSound() {
  if (!soundsEnabled() || !context || !recording || document.hidden) return;
  const audio = context;
  void recording
    .then((buffer) => {
      if (!soundsEnabled() || audio.state !== "running" || document.hidden)
        return;
      // A batch can finish several payments in a single tick. Play one clear cue.
      if (playing) return;
      const source = audio.createBufferSource();
      source.buffer = buffer;
      source.connect(audio.destination);
      source.onended = () => {
        source.disconnect();
        playing = undefined;
      };
      source.start();
      playing = source;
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
    // Touchscreens may withhold user activation until the finger lifts.
    window.addEventListener("pointerup", prepare);
    window.addEventListener("keydown", prepare);
    return () => {
      window.removeEventListener("storage", update);
      window.removeEventListener("seal:sound-preference", update);
      window.removeEventListener("pointerdown", prepare);
      window.removeEventListener("pointerup", prepare);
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
      else playing?.stop();
    },
  };
}

/** Follow only orders opened in this session. Re-reading old fills stays silent. */
export class OrderFillChime {
  private readonly pending = new Set<string>();

  published(id: string) {
    this.pending.add(id.toLowerCase());
  }

  update(rows: readonly Pick<ListedOrder, "id" | "status" | "fill">[]) {
    let filled = false;
    for (const row of rows) {
      const id = row.id.toLowerCase();
      if (row.fill || row.status === "filled") {
        if (this.pending.delete(id)) filled = true;
      } else if (row.status === "open") this.pending.add(id);
      // A sync can see the note spent ("withdrawn") before the fill event arrives.
      else if (row.status === "cancelled" || row.status === "expired")
        this.pending.delete(id);
    }
    return filled;
  }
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
    context?.state === "running" && recording !== undefined && !document.hidden,
  play: playPaymentSound,
  now: () => Date.now(),
});

/** Payments a sync found arrived: the "received" chime, once for them all. */
export function playArrivalSound() {
  return arrivals.ring();
}
