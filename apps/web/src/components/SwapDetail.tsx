import type { ReactNode } from "react";
import { say } from "../../../shared/i18n/core";

export function SwapDetail({
  label,
  children,
  emphasis = false,
  title,
}: {
  label: ReactNode;
  children: ReactNode;
  emphasis?: boolean;
  /** The exact figure, or what the row means, on hover. */
  title?: string;
}) {
  return (
    <div className={`swap-detail${emphasis ? " swap-detail-primary" : ""}`}>
      <dt>{typeof label === "string" ? say(label) : label}</dt>
      <dd title={title && say(title)}>
        {typeof children === "string" ? say(children) : children}
      </dd>
    </div>
  );
}
