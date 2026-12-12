import type { PaymentSound } from "./payment-sounds";

/** Original, generic cues. No recordings, third-party assets or network calls. */
export function play(context: AudioContext, sound: PaymentSound) {
  const at = context.currentTime;
  const tone = (
    frequency: number,
    start: number,
    duration: number,
    volume: number,
    end = frequency,
  ) => {
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(frequency, start);
    oscillator.frequency.exponentialRampToValueAtTime(end, start + duration);
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(volume, start + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    oscillator.connect(gain).connect(context.destination);
    oscillator.onended = () => {
      oscillator.disconnect();
      gain.disconnect();
    };
    oscillator.start(start);
    oscillator.stop(start + duration);
  };
  if (sound === "received") {
    tone(660, at, 0.28, 0.08);
    tone(880, at + 0.12, 0.42, 0.065);
    tone(1320, at + 0.13, 0.3, 0.015);
    return;
  }
  // A soft, upward mail-send swoosh with a brief tonal finish.
  const duration = 0.32;
  const buffer = context.createBuffer(
    1,
    Math.ceil(context.sampleRate * duration),
    context.sampleRate,
  );
  const samples = buffer.getChannelData(0);
  for (let index = 0; index < samples.length; index++)
    samples[index] =
      (Math.random() * 2 - 1) *
      Math.sin((Math.PI * index) / samples.length) ** 2;
  const source = context.createBufferSource();
  const filter = context.createBiquadFilter();
  const gain = context.createGain();
  source.buffer = buffer;
  filter.type = "bandpass";
  filter.Q.value = 0.7;
  filter.frequency.setValueAtTime(700, at);
  filter.frequency.exponentialRampToValueAtTime(2600, at + duration);
  gain.gain.value = 0.07;
  source.connect(filter).connect(gain).connect(context.destination);
  source.onended = () => {
    source.disconnect();
    filter.disconnect();
    gain.disconnect();
  };
  source.start(at);
  tone(700, at + 0.08, 0.28, 0.025, 1200);
}
