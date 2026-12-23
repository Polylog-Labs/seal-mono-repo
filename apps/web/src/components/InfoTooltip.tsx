import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Info } from "lucide-react";
import { say } from "../../../shared/i18n/core";

/** An info button whose explanation opens on hover, focus or tap. */
export function InfoTooltip({
  label,
  children,
  icon,
  showLabel = false,
}: {
  label: string;
  children: ReactNode;
  icon?: ReactNode;
  showLabel?: boolean;
}) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLSpanElement>(null);
  const dismissOnTap = useRef(false);
  const hoverDismissed = useRef(false);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ left: 0, top: 0, above: false });
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const bounds = button.current?.getBoundingClientRect();
      if (!bounds) return;
      const width = Math.min(280, window.innerWidth - 24);
      const height = panel.current?.getBoundingClientRect().height || 150;
      // When review details sit above a sticky confirmation button, use
      // the space above the label so the explanation leaves the action clear.
      const above =
        bounds.bottom + height + 12 > window.innerHeight ||
        (bounds.top > window.innerHeight / 2 && bounds.top >= height + 18);
      setPosition({
        above,
        left: Math.max(
          12,
          Math.min(bounds.left, window.innerWidth - width - 12),
        ),
        top: above ? Math.max(12, bounds.top - height - 6) : bounds.bottom + 6,
      });
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Dismiss the explanation before the dialog it's in, even on hover.
      event.stopPropagation();
      hoverDismissed.current = !!button.current?.matches(":hover");
      setOpen(false);
    };
    const outside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !button.current?.contains(event.target)
      )
        setOpen(false);
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    document.addEventListener("keydown", escape, true);
    document.addEventListener("pointerdown", outside);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
      document.removeEventListener("keydown", escape, true);
      document.removeEventListener("pointerdown", outside);
    };
  }, [open]);
  return (
    <span
      className={
        showLabel
          ? "info-tooltip-trigger info-tooltip-labelled"
          : "info-tooltip-trigger"
      }
      // Scrolling or switching from the ticket to review may move the label
      // under a stationary pointer. Open only when the pointer actually moves.
      onPointerMove={(event) => {
        if (event.pointerType === "mouse" && !hoverDismissed.current && !open)
          setOpen(true);
      }}
      onPointerLeave={(event) => {
        hoverDismissed.current = false;
        if (event.pointerType === "mouse") setOpen(false);
      }}
    >
      <button
        ref={button}
        type="button"
        aria-label={say(label)}
        // Keep plain-language details available before the tooltip opens.
        aria-description={
          !open && typeof children === "string" ? children : undefined
        }
        aria-describedby={open ? id : undefined}
        aria-expanded={open}
        // Touch browsers can synthesize hover and focus before click.
        onPointerDown={(event) => {
          dismissOnTap.current = event.pointerType === "touch" && open;
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onClick={(event) => {
          event.stopPropagation();
          setOpen(!dismissOnTap.current);
          dismissOnTap.current = false;
        }}
      >
        {showLabel && <span>{say(label)}</span>}
        {icon ?? <Info size={showLabel ? 15 : 12} aria-hidden="true" />}
      </button>
      {open &&
        createPortal(
          <span
            ref={panel}
            id={id}
            role="tooltip"
            className={
              showLabel
                ? "info-tooltip-panel info-tooltip-detail"
                : "info-tooltip-panel"
            }
            data-above={position.above || undefined}
            style={{ left: position.left, top: position.top }}
          >
            {children}
          </span>,
          document.body,
        )}
    </span>
  );
}
