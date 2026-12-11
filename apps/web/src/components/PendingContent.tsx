import { useEffect, useState, type ReactNode } from "react";

/** Fast imports should paint the real view once, without an interim loading card.
 * Slow imports still get feedback; this never delays content that is ready. */
export function PendingContent({
  label,
  children,
}: {
  label: string;
  children?: ReactNode;
}) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 300);
    return () => clearTimeout(timer);
  }, []);
  if (!visible)
    return (
      <span className="visually-hidden" role="status">
        {label}
      </span>
    );
  return (
    <div data-loading-fallback={label} style={{ display: "contents" }}>
      {children ?? (
        <p className="loading-status" role="status">
          {label}
        </p>
      )}
    </div>
  );
}
