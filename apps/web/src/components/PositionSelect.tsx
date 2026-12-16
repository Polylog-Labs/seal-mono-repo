import { popupType } from "../../../shared/apple-webkit";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { Check, ChevronDown } from "lucide-react";
import type { TokenSymbol } from "../types";
import { TokenBadge } from "./TokenBadge";
import "./position-select.css";

export interface PositionOption {
  id: string;
  symbol: TokenSymbol;
  label: string;
  /** Shown on the right, such as the balance. */
  detail?: string;
}

/** A position picker in the app's style: a button that opens a listbox. */
export function PositionSelect({
  label,
  value,
  options,
  onChange,
  disabled = false,
}: {
  label: string;
  value: string;
  options: readonly PositionOption[];
  onChange: (id: string) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  /** Opens above the button when below it would run past the window or the page's end. */
  const [upward, setUpward] = useState(false);
  /** The page's height before the menu opened: once open, the menu itself adds to it. */
  const pageHeight = useRef(0);
  const selected = options.find((option) => option.id === value) ?? options[0];
  useLayoutEffect(() => {
    if (!open || !trigger.current || !menu.current) return;
    const button = trigger.current.getBoundingClientRect();
    const height = menu.current.getBoundingClientRect().height + 6;
    const pageEnd = pageHeight.current - window.scrollY - button.bottom;
    const below = Math.min(window.innerHeight - button.bottom, pageEnd);
    setUpward(below < height && button.top > below);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    root.current
      ?.querySelector<HTMLButtonElement>('[aria-selected="true"]')
      ?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  const close = () => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  };
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    if (!open) {
      pageHeight.current = document.documentElement.scrollHeight;
      return setOpen(true);
    }
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="option"]',
      ),
    );
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) %
            items.length;
    items[next]?.focus();
  };
  if (!selected) return null;
  return (
    <div className="position-select" ref={root} onKeyDown={keys}>
      <span className="position-select-label" id={`${id}-label`}>
        {label}
      </span>
      <button
        ref={trigger}
        type="button"
        className="position-select-trigger"
        aria-haspopup={popupType("listbox")}
        aria-expanded={open}
        aria-labelledby={`${id}-label ${id}-value`}
        disabled={disabled}
        onClick={() => {
          pageHeight.current = document.documentElement.scrollHeight;
          setOpen(!open);
        }}
      >
        <TokenBadge symbol={selected.symbol} />
        <span id={`${id}-value`} className="position-select-value">
          {selected.label}
        </span>
        {selected.detail && (
          <small className="position-select-detail">{selected.detail}</small>
        )}
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      {open && !disabled && (
        <div
          ref={menu}
          className={`position-select-menu${upward ? " opens-up" : ""}`}
          role="listbox"
          aria-labelledby={`${id}-label`}
        >
          {options.map((option) => (
            <button
              type="button"
              key={option.id}
              role="option"
              tabIndex={-1}
              aria-selected={option.id === selected.id}
              className="position-select-option"
              onClick={() => {
                onChange(option.id);
                close();
              }}
            >
              <TokenBadge symbol={option.symbol} />
              <span>{option.label}</span>
              {option.detail && <small>{option.detail}</small>}
              {option.id === selected.id && (
                <Check size={15} aria-hidden="true" />
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
