/**
 * Settings' "About SEAL": the commit this build was made from and the hash of its files, both
 * written into index.html at build time (vite.config.ts: `seal-source`, `seal-build`), and in the
 * SEAL app its version and platform. The commit links to GitHub, so anyone can read the source
 * that is running.
 */
import { useEffect, useState } from "react";
import { DocumentationLink } from "./DocumentationLink";
import { REPOSITORY } from "./GitHubLink";
import { LegalLinks } from "./LegalLinks";
import { appShell, iPhoneApp } from "../platform/shell";
import type { NativeInfo } from "../platform/native";
import { t } from "../../../shared/i18n/core";

const meta = (name: string) =>
  document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);

const platform = ({ os, arch }: NativeInfo) =>
  os === "macos"
    ? arch === "aarch64"
      ? "macOS · Apple silicon"
      : "macOS · Intel"
    : os === "ios"
      ? "iOS"
      : `${os} · ${arch}`;

export function AboutPanel() {
  const source = meta("seal-source");
  const commit = source?.content;
  const date = source?.dataset.date;
  const modified = source?.dataset.modified === "true";
  const build = meta("seal-build")?.content;
  const [app, setApp] = useState<NativeInfo>();
  useEffect(() => {
    if (import.meta.env.VITE_SHELL !== "app") return;
    let live = true;
    void import("../platform/native")
      .then((native) => native.nativeInfo())
      .then(
        (info) => live && setApp(info),
        () => {},
      );
    return () => {
      live = false;
    };
  }, []);
  return (
    <section className="panel settings-panel" aria-labelledby="about-seal">
      <div className="panel-heading">
        <h2 id="about-seal">{t("About SEAL")}</h2>
      </div>
      <DocumentationLink />
      {appShell && (
        <div className="setting-row">
          <div>
            <strong>{t("App version")}</strong>
            <p translate="no">
              {app ? `${app.version} · ${platform(app)}` : "…"}
            </p>
          </div>
        </div>
      )}
      <div className="setting-row">
        <div>
          <strong>{t("Source")}</strong>
          <p>
            {commit ? (
              <>
                <a
                  href={`${REPOSITORY}/commit/${commit}`}
                  target="_blank"
                  rel="noreferrer"
                  translate="no"
                >
                  {commit.slice(0, 12)}
                </a>
                {date && ` · ${date}`}
                {modified && ` · ${t("with local changes")}`}
              </>
            ) : (
              t("Development build")
            )}
          </p>
        </div>
      </div>
      {build && (
        <div className="setting-row">
          <div>
            <strong>{t("Build")}</strong>
            <p translate="no" className="about-build">
              {build}
            </p>
          </div>
        </div>
      )}
      <LegalLinks support={iPhoneApp()} />
      <p className="fine-print">
        {appShell
          ? t(
              "This app runs the interface built into it. A change to the website reaches it only in a new app release.",
            )
          : t(
              "The commit on GitHub this site was built from, and a hash of the files it serves.",
            )}
      </p>
    </section>
  );
}
