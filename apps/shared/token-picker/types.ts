import type { KeyboardEventHandler, ReactNode } from "react";

/** Only the menu container differs. Both layouts use the same search, list and keyboard selection. */
export interface TokenMenuProps {
  anchor: HTMLButtonElement;
  count: number;
  heading: ReactNode;
  search: ReactNode;
  children: ReactNode;
  onKeyDown: KeyboardEventHandler<HTMLElement>;
  close: (focus?: boolean) => void;
}
