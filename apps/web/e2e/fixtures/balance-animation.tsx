import { Profiler, StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { AnimatedBalance } from "../../src/LiveBalance";
import "../../src/styles.css";

(window as any).balanceCommits = 0;
function Fixture() {
  const [hidden, setHidden] = useState(false);
  const [apr, setApr] = useState(0.045);
  const [fetchedAt] = useState(Date.now);
  return (
    <div style={{ padding: 30 }}>
      <AnimatedBalance
        balance={12500.00999998}
        fetchedAt={fetchedAt}
        holdingsKey="animation-test"
        apr={apr}
        hidden={hidden}
        enabled
      />
      <label>
        Amount <input aria-label="Amount" />
      </label>
      <button onClick={() => setHidden(!hidden)}>
        {hidden ? "Show" : "Hide"}
      </button>
      <button onClick={() => setApr(apr ? 0 : 0.045)}>Toggle yield</button>
      <div style={{ height: "200vh" }} />
      <p>Below the balance</p>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Profiler id="balance" onRender={() => (window as any).balanceCommits++}>
      <Fixture />
    </Profiler>
  </StrictMode>,
);
