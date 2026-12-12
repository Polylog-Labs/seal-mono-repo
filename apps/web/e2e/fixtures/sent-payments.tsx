import { createRoot } from "react-dom/client";
import { CopyButton } from "../../src/components/CopyButton";
import { SentPaymentsTable } from "../../src/components/transfers/SentPaymentsTable";
import "../../src/styles.css";
import "../../src/account-polish.css";
import "../../src/shell.css";

/** The Activity page's sent payments, as the app passes them: waiting, past its reclaim window, confirming. */
const link = `${location.origin}/?deployment=sepolia#payment=${"Aa9_-".repeat(40)}`;
const downloads: number[] = [];
const reclaims: number[] = [];
Object.assign(window, { downloads, reclaims });

createRoot(document.getElementById("root")!).render(
  <main className="page">
    <SentPaymentsTable
      note="Delivered automatically through the relayer. If it can’t reach your recipient, send them the link or the file."
      rows={[
        {
          commitment: BigInt(`0x256a15b9${"0".repeat(48)}e6ea6870`),
          number: 1,
          symbol: "WBTC",
          amount: "0.02 WBTC",
          recipient: {
            address:
              "seal_1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
            name: "Alice",
          },
          status: "Awaiting recipient",
          tone: "soon",
          copyLink: (
            <CopyButton
              text={link}
              label="Copy link"
              className="button secondary small-button"
            />
          ),
          onDownload: () => downloads.push(1),
        },
        {
          commitment: 0x5678n,
          number: 3,
          status: "Ready to reclaim",
          tone: "wait",
          onReclaim: () => reclaims.push(3),
          onDownload: () => downloads.push(3),
        },
        {
          commitment: 0x1234n,
          number: 2,
          status: "Awaiting confirmation",
          tone: "soon",
        },
      ]}
    />
  </main>,
);
