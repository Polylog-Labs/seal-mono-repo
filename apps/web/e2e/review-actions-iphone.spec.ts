import { devices, test } from "./fixtures/test";
import { PHONES, checkReview, reviewedActions } from "./fixtures/phone-reviews";

/**
 * review-actions-phone.spec.ts on iPhone Safari: WebKit with iPhone 13 emulation (Safari's user
 * agent, touch, and the 390x664 a page gets between Safari's bars), then the other phones' sizes.
 * Each review's Back and primary action are tapped. Playwright's WebKit must be installed.
 */
const { defaultBrowserType: _, ...iPhone } = devices["iPhone 13"];
test.use({ ...iPhone, browserName: "webkit" });

for (const action of Object.keys(reviewedActions))
  test(`on an iPhone the ${action} review's primary action and Back stay in reach and return to the original form`, ({
    page,
    context,
    hasTouch,
  }) =>
    checkReview({ page, context, hasTouch }, action, [
      iPhone.viewport,
      ...PHONES,
    ]));
