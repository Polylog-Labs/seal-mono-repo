import { useLayoutEffect, useRef, useState } from "react";
import { FlowingBackground } from "./FlowingBackground";
import "./signup.css";

/** Only the decorative wave stays for the fade. Account fields leave immediately. */
export function SignupWave({ active }: { active: boolean }) {
  const [visible, setVisible] = useState(active);
  const wave = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (active) {
      setVisible(true);
      return;
    }
    if (!visible) return;
    if (
      !wave.current?.animate ||
      matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      setVisible(false);
      return;
    }
    const fade = wave.current.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: 500,
      easing: "ease-out",
      fill: "forwards",
    });
    fade.onfinish = () => setVisible(false);
    return () => fade.cancel();
  }, [active, visible]);

  if (!active && !visible) return null;
  return (
    <div
      ref={wave}
      className="signup-wave"
      data-leaving={!active || undefined}
      aria-hidden="true"
    >
      <FlowingBackground />
    </div>
  );
}
