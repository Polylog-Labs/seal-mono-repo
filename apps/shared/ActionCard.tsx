import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { en, say, t } from "./i18n/core";
import "./action-card.css";

export const ACTIONS = ["deposit", "withdraw", "send", "swap"] as const;
export type AccountAction = (typeof ACTIONS)[number];
export const isAccountAction = (value: unknown): value is AccountAction =>
  ACTIONS.includes(value as AccountAction);
export type CardAction = AccountAction | "receive";
export const ACTION_LABELS: Record<CardAction, string> = {
  deposit: en("Shield"),
  withdraw: en("Unshield"),
  send: en("Send"),
  swap: en("Swap"),
  receive: en("Receive"),
};
export type ActionNavigation<Action extends CardAction = AccountAction> = {
  value: Action;
  onChange: (action: Action) => void;
  actions?: readonly Action[];
  disabled?: boolean;
  unavailable?: Action[];
};

export function ActionTabs<Action extends CardAction = AccountAction>({
  value,
  onChange,
  disabled,
  unavailable = [],
  panelId,
  actions,
}: ActionNavigation<Action> & { panelId: string }) {
  const items = actions ?? (ACTIONS as unknown as readonly Action[]);
  return (
    <div
      className="action-tabs"
      role="tablist"
      aria-label={t("Account actions")}
      style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}
    >
      {items.map((action) => (
        <button
          key={action}
          id={`${panelId}-${action}`}
          type="button"
          role="tab"
          aria-selected={value === action}
          aria-controls={panelId}
          tabIndex={value === action ? 0 : -1}
          disabled={disabled || unavailable.includes(action)}
          onClick={() => onChange(action)}
          onKeyDown={(event) => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
              return;
            event.preventDefault();
            const enabled = items.filter((item) => !unavailable.includes(item));
            const index = enabled.indexOf(action);
            const next =
              event.key === "Home"
                ? enabled[0]
                : event.key === "End"
                  ? enabled.at(-1)!
                  : enabled[
                      (index +
                        (event.key === "ArrowRight" ? 1 : -1) +
                        enabled.length) %
                        enabled.length
                    ];
            document.getElementById(`${panelId}-${next}`)?.focus();
            onChange(next);
          }}
        >
          {say(ACTION_LABELS[action])}
        </button>
      ))}
    </div>
  );
}

/** Small shared shell; transaction state and submission remain owned by each flow. */
export function ActionCard<Action extends CardAction = AccountAction>({
  children,
  className = "",
  animateHeight = false,
  ...navigation
}: ActionNavigation<Action> & {
  children: ReactNode;
  className?: string;
  animateHeight?: boolean;
}) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!animateHeight || !panel.current || !content.current) return;
    const frame = panel.current;
    const measure = () => {
      if (!content.current?.getClientRects().length) return;
      frame.style.height = `${content.current!.getBoundingClientRect().height}px`;
    };
    measure();
    const ready = requestAnimationFrame(
      () => (frame.dataset.motionReady = "true"),
    );
    const observer = new ResizeObserver(measure);
    observer.observe(content.current);
    return () => {
      cancelAnimationFrame(ready);
      observer.disconnect();
    };
  }, [animateHeight]);
  return (
    <section
      className={`action-card ${className}`}
      aria-label={t("Private account actions")}
    >
      <ActionTabs {...navigation} panelId={id} />
      <div
        ref={panel}
        className={animateHeight ? "action-card-height" : undefined}
        id={id}
        role="tabpanel"
        aria-labelledby={`${id}-${navigation.value}`}
      >
        {animateHeight ? (
          <div ref={content} className="action-card-content">
            {children}
          </div>
        ) : (
          children
        )}
      </div>
    </section>
  );
}
