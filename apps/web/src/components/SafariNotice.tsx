import { unsupportedBrowser } from "../browser-support";
import { say, t } from "../../../shared/i18n/core";
import "./safari-notice.css";

/** Above the whole app, for a browser missing what an account needs. */
export function UnsupportedBrowserAlert() {
  const missing = unsupportedBrowser();
  return missing ? (
    <div className="unsupported-browser" role="alert">
      <strong>{t("This browser can’t run SEAL.")}</strong> {say(missing)}
    </div>
  ) : null;
}
