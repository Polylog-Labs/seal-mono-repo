import { currentLocale } from "../../shared/i18n/core";

const utcDateTime = (locale: string) =>
  new Intl.DateTimeFormat(locale === "en" ? "en-GB" : locale, {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZone: "UTC",
  });
export function formatUtcDateTime(timestampSeconds: number): string {
  return `${utcDateTime(currentLocale()).format(new Date(timestampSeconds * 1000))} UTC`;
}
