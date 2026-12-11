import { useId } from "react";
import { ArrowRight, Check } from "lucide-react";
import { CopyButton } from "./CopyButton";
import { t } from "../../../shared/i18n/core";
import "./request-dialog.css";

export function RequestLinkResult({
  link,
  demo,
}: {
  link: string;
  demo?: boolean;
}) {
  const id = useId();
  return (
    <div className="request-link-result">
      <p className="request-ready">
        <Check size={18} />
        {demo ? t("Demo payment link ready") : t("Payment link ready")}
      </p>
      <div>
        <label className="form-label" htmlFor={id}>
          {demo ? t("Demo payment link") : t("Payment request link")}
        </label>
        <textarea id={id} readOnly value={link} rows={3} />
      </div>
      <CopyButton
        text={link}
        label={demo ? t("Copy demo link") : t("Copy payment link")}
        className="button primary full-width"
      />
      <a
        className="text-button"
        href={link}
        target="_blank"
        rel="noopener noreferrer"
      >
        {demo ? t("Open sender preview") : t("Open payment request")}{" "}
        <ArrowRight size={15} />
      </a>
    </div>
  );
}
