import { useState } from "react";
import { createRoot } from "react-dom/client";
import { PositionSelect } from "../../src/components/PositionSelect";
import "../../src/styles.css";

/** The picker at the bottom of a short page (or, with `?top`, at the top of a long one). */
function Harness() {
  const [value, setValue] = useState("a");
  const top = location.search.includes("top");
  return (
    <main style={{ padding: 24, minHeight: top ? 2000 : undefined }}>
      {!top && <div style={{ height: 900 }} />}
      <div style={{ maxWidth: 420, position: "relative" }}>
        <PositionSelect
          label="Pay the fee from"
          value={value}
          onChange={setValue}
          options={[
            {
              id: "a",
              symbol: "USDC",
              label: "USDC · Aave",
              detail: "$897.34",
            },
            { id: "b", symbol: "USDT", label: "USDT · Idle", detail: "$99.69" },
            {
              id: "c",
              symbol: "USDT",
              label: "USDT · Aave",
              detail: "$4,898.66",
            },
          ]}
        />
      </div>
      {!top && <footer style={{ padding: "16px 0" }}>Footer</footer>}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<Harness />);
