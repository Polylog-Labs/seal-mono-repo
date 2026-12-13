/** `work`, or the signal's reason as soon as it aborts. */
export function abortable<T>(
  work: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    // The work can itself trigger cancellation. Still observe its rejection.
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", stop));
  });
}

/** Resolves after `ms`, or rejects with the signal's reason once one of `signals` aborts. */
export function pause(ms: number, ...signals: (AbortSignal | undefined)[]) {
  const live = signals.filter((s): s is AbortSignal => !!s);
  return new Promise<void>((resolve, reject) => {
    const aborted = live.find((s) => s.aborted);
    if (aborted) return reject(aborted.reason);
    const stop = (signal: AbortSignal) => () => {
      clearTimeout(timer);
      done();
      reject(signal.reason);
    };
    const stops = live.map((s) => [s, stop(s)] as const);
    const done = () =>
      stops.forEach(([s, f]) => s.removeEventListener("abort", f));
    const timer = setTimeout(() => {
      done();
      resolve();
    }, ms);
    stops.forEach(([s, f]) => s.addEventListener("abort", f, { once: true }));
  });
}
