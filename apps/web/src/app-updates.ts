import { useCallback, useState } from "react";
import type { Config } from "./types";

export interface AppUpdate {
  id: string;
  title: string;
  body: string;
  /** Shown only where it applies. */
  applies?: (config: Config) => boolean;
}

/**
 * Rare news, shipped with the release itself: the app fetches nothing to show
 * it, so no server learns who read what. Keep this list short, and remove an
 * entry once it is old news.
 */
export const APP_UPDATES: readonly AppUpdate[] = [];

const KEY = "seal:dismissed-updates";

function readDismissed(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(value)
      ? value.filter((id): id is string => typeof id === "string")
      : [];
  } catch {
    return [];
  }
}

/** The first update this viewer hasn't dismissed, kept in this browser only. */
export function useAppUpdate(config: Config, updates = APP_UPDATES) {
  const [dismissed, setDismissed] = useState(readDismissed);
  const update = updates.find(
    (entry) =>
      !dismissed.includes(entry.id) && (entry.applies?.(config) ?? true),
  );
  const dismiss = useCallback((id: string) => {
    setDismissed((current) => {
      const next = [...new Set([...current, id])];
      try {
        localStorage.setItem(KEY, JSON.stringify(next));
      } catch {
        // Storage can be unavailable; the update stays hidden for this visit.
      }
      return next;
    });
  }, []);
  return { update, dismiss };
}
