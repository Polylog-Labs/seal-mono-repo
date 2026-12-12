import { useLayoutEffect, useRef } from "react";
import { t } from "../i18n/core";
import type { TokenMenuProps } from "./types";
import "./mobile-token-sheet.css";

/** A native modal keeps focus and taps in the picker, even over a docked form. */
export function MobileTokenSheet({
  anchor,
  count,
  id,
  label,
  heading,
  search,
  children,
  close,
  onKeyDown,
}: TokenMenuProps & { id: string; label: string }) {
  const sheet = useRef<HTMLDialogElement>(null);
  const swipe = useRef<number>(undefined);
  useLayoutEffect(() => {
    const dialog = sheet.current!;
    dialog.showModal();
    return () => {
      dialog.close();
      anchor.focus({ preventScroll: true });
    };
  }, [anchor]);

  function endDrag() {
    swipe.current = undefined;
    sheet.current?.removeAttribute("data-dragging");
    sheet.current?.style.removeProperty("--sheet-drag");
  }

  return (
    <dialog
      id={id}
      ref={sheet}
      className="mobile-token-sheet"
      aria-label={label}
      onKeyDown={onKeyDown}
      onCancel={() => close()}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        className="token-select-menu searchable-token-menu"
        data-short={count <= 4 || undefined}
      >
        {/* First focus target for showModal. Search opens the keyboard only on request. */}
        <div
          className="token-menu-heading"
          tabIndex={-1}
          onTouchStart={(event) => {
            swipe.current =
              event.touches.length === 1 ? event.touches[0].clientY : undefined;
          }}
          onTouchMove={(event) => {
            if (event.touches.length !== 1) return endDrag();
            if (swipe.current === undefined) return;
            const distance = Math.max(
              0,
              event.touches[0].clientY - swipe.current,
            );
            sheet.current?.setAttribute("data-dragging", "");
            sheet.current?.style.setProperty("--sheet-drag", `${distance}px`);
          }}
          onTouchCancel={endDrag}
          onTouchEnd={(event) => {
            const from = swipe.current;
            endDrag();
            if (
              from !== undefined &&
              event.changedTouches[0].clientY - from > 48
            )
              close();
          }}
        >
          <span className="token-sheet-grabber" aria-hidden="true" />
          {heading}
        </div>
        <div className="token-sheet-search">
          {search}
          <button
            type="button"
            className="token-sheet-cancel"
            onClick={() => close()}
          >
            {t("Cancel")}
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
