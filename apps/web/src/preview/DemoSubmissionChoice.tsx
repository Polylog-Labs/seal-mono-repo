import { SubmissionChoice } from "../components/SubmissionChoice";
import type { DemoProving } from "./use-demo-proving";

export function DemoSubmissionChoice({
  proving,
  relayerOnly = false,
}: {
  proving: DemoProving;
  relayerOnly?: boolean;
}) {
  return (
    <SubmissionChoice
      demo
      autoDisabled
      relayAvailable
      relayerOnly={relayerOnly}
      value={relayerOnly ? "relayer" : proving.method}
      onChange={proving.setMethod}
      disabled={proving.running}
    />
  );
}
