import { useEffect, useState } from "react";

export function SealMascot({
  celebration = 0,
  className = "",
}: {
  celebration?: number;
  className?: string;
}) {
  const [playing, setPlaying] = useState(false);
  const [reduced, setReduced] = useState(
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    setPlaying(false);
    if (!celebration || reduced || Date.now() - celebration > 2000) return;
    // Restart even if Preview is pressed during the previous wiggle.
    const frame = requestAnimationFrame(() => setPlaying(true));
    const timer = setTimeout(() => setPlaying(false), 1600);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [celebration, reduced]);
  return (
    <span
      className={`seal-avatar ${className} ${playing ? "is-playing" : ""}`}
      aria-hidden="true"
      data-celebration={celebration}
      data-playing={playing}
    >
      <img
        className="seal-still"
        src="/seal-brand-small.webp"
        alt=""
        width="64"
        height="64"
      />
    </span>
  );
}
