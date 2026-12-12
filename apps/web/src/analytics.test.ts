import { describe, expect, it } from "vitest";
import { sanitizeAnalyticsEvent } from "../../shared/analytics";

describe("analytics privacy", () => {
  it("strips payment request fragments and query data from pageviews", () => {
    expect(
      sanitizeAnalyticsEvent({
        type: "pageview",
        url: "https://sealpool.app/?recipient=seal.private&amount=100#request=private-payload",
      }),
    ).toEqual({ type: "pageview", url: "https://sealpool.app/" });
  });

  it("retains page paths without URL credentials", () => {
    expect(
      sanitizeAnalyticsEvent({
        type: "pageview",
        url: "https://user:password@sealpool.app/help?account=private",
      }),
    ).toEqual({ type: "pageview", url: "https://sealpool.app/help" });
  });

  it("drops custom events and invalid URLs", () => {
    expect(
      sanitizeAnalyticsEvent({ type: "event", url: "https://sealpool.app/" }),
    ).toBeNull();
    for (const url of [
      "not a URL",
      "javascript:alert(1)",
      "file:///private/account",
    ]) {
      expect(sanitizeAnalyticsEvent({ type: "pageview", url })).toBeNull();
    }
  });
});
