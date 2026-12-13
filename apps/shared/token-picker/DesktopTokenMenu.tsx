import { useLayoutEffect, useRef, useState } from "react";
import type { TokenMenuProps } from "./types";

/** Position against the button before the first paint, including on scroll or resize. */
export function DesktopTokenMenu({
  anchor,
  count,
  heading,
  search,
  children,
  close,
  onKeyDown,
}: TokenMenuProps) {
  const menu = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<React.CSSProperties>();
  useLayoutEffect(() => {
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const width = Math.min(340, innerWidth - 24);
      const available = innerHeight - rect.bottom - 16;
      const height = Math.min(408, count * 64 + 110);
      const above = available < Math.min(height, 240) && rect.top > available;
      setPosition({
        left: Math.max(
          12,
          Math.min(rect.right - width, innerWidth - width - 12),
        ),
        top: above ? Math.max(12, rect.top - height - 8) : rect.bottom + 8,
        maxHeight: Math.max(
          100,
          above ? Math.min(height, rect.top - 20) : Math.min(height, available),
        ),
        width,
      });
    };
    place();
    menu.current?.querySelector("input")?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (
        !anchor.contains(event.target as Node) &&
        !menu.current?.contains(event.target as Node)
      )
        close(false);
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchor, count, close]);
  return (
    <div
      ref={menu}
      className="token-select-menu searchable-token-menu"
      style={position}
      onKeyDown={onKeyDown}
    >
      <div className="token-menu-heading">{heading}</div>
      {search}
      {children}
    </div>
  );
}
