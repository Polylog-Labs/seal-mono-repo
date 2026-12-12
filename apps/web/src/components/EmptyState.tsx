import type { ReactNode } from "react";
import { say } from "../../../shared/i18n/core";
export function EmptyState({
  title,
  description,
  illustration,
  action,
}: {
  title: string;
  description: string;
  illustration?: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      {illustration && (
        <img
          src={illustration}
          alt=""
          width="160"
          height="160"
          loading="lazy"
        />
      )}
      <h3>{say(title)}</h3>
      <p>{say(description)}</p>
      {action}
    </div>
  );
}
