import { mountPointerHighlight } from "../shared/pointer-highlight";

export function mountCardHighlight(host: HTMLElement) {
  return mountPointerHighlight(host, document.documentElement, 600);
}
