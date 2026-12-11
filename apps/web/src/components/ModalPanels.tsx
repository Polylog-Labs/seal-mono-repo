import {
  useEffect,
  useState,
  type ReactNode,
  type FormEventHandler,
} from "react";
import { ArrowRight } from "lucide-react";
import { t } from "../../../shared/i18n/core";

/** Two columns on desktop; explicit review steps when the viewport is narrow. */
export function ModalPanels({
  children,
  className,
  hidden,
  as,
  id,
  onSubmit,
  review,
}: {
  children: ReactNode;
  className: string;
  hidden?: boolean;
  as?: "form";
  id?: string;
  onSubmit?: FormEventHandler<HTMLFormElement>;
  review?: boolean;
}) {
  const [step, setStep] = useState(review ? 1 : 0);
  useEffect(() => {
    if (review) setStep(1);
  }, [review]);
  const content = (
    <>
      <div
        className="modal-panel-tabs"
        role="group"
        aria-label={t("Order steps")}
      >
        {[t("Amount & details"), t("Fees & review")].map((label, index) => (
          <button
            type="button"
            key={label}
            aria-pressed={step === index}
            onClick={() => setStep(index)}
          >
            {label}
          </button>
        ))}
      </div>
      {children}
      <button
        type="button"
        className="button primary modal-panel-next"
        onClick={() => setStep(1)}
      >
        {t("Continue to review")} <ArrowRight size={16} />
      </button>
    </>
  );
  const props = {
    className: `${className} modal-panels`,
    "data-step": step,
    hidden,
    id,
  };
  return as === "form" ? (
    <form {...props} onSubmit={onSubmit}>
      {content}
    </form>
  ) : (
    <div {...props}>{content}</div>
  );
}
