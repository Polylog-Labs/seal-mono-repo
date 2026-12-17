import {
  lazy,
  Suspense,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from "react";
import { Camera } from "lucide-react";
import { illustrations } from "../../../../shared/illustrations";
import { say, t } from "../../../../shared/i18n/core";
import { scanAddress } from "../../address-link";
import { pasteText } from "../../clipboard";
import { normalizeAmountInput } from "../../math";
import {
  addressName,
  SealAddressChip,
  type KnownAddress,
} from "../SealAddressChip";

const AddressScanner = lazy(() => import("../AddressScanner"));

export function SendHeading({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="shield-card-heading">
      <div>
        <h3>{title}</h3>
        <p>{children}</p>
      </div>
      <img src={illustrations.transfer} width="72" height="52" alt="" />
    </div>
  );
}

/** Each recipient owns its scanner, clipboard feedback and accessible error description. */
export function RecipientAddress({
  labelledBy,
  placeholder,
  value,
  error,
  known,
  disabled,
  onChange,
}: {
  labelledBy: string;
  placeholder: string;
  value: string;
  error?: string;
  known: readonly KnownAddress[];
  disabled: boolean;
  onChange: (address: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const [pasteProblem, setPasteProblem] = useState("");
  const [scanning, setScanning] = useState(false);
  const problem = error || pasteProblem;
  const takeAddress = (text: string) => {
    setPasteProblem("");
    try {
      onChange(scanAddress(text));
    } catch (failure) {
      onChange(text.trim());
      setPasteProblem((failure as Error).message);
    }
  };

  if (value && !error)
    return (
      <div className="transfer-recipient-chosen">
        <SealAddressChip address={value} name={addressName(value, known)} />
        <button
          type="button"
          className="text-button"
          disabled={disabled}
          aria-label={t("Change recipient")}
          onClick={() => {
            onChange("");
            setPasteProblem("");
          }}
        >
          {t("Change")}
        </button>
      </div>
    );
  return (
    <>
      <div className="transfer-recipient-entry">
        <input
          ref={input}
          className="transfer-address"
          aria-labelledby={labelledBy}
          placeholder={placeholder}
          spellCheck={false}
          autoCapitalize="none"
          autoComplete="off"
          value={value}
          disabled={disabled}
          aria-invalid={Boolean(error)}
          aria-describedby={problem ? errorId : undefined}
          onPaste={(event) => {
            event.preventDefault();
            takeAddress(event.clipboardData.getData("text/plain"));
          }}
          onChange={(event) => {
            setPasteProblem("");
            onChange(event.target.value.trim());
          }}
        />
        <button
          type="button"
          className="button secondary"
          disabled={disabled}
          onClick={() =>
            void pasteText()
              .then(takeAddress)
              .catch((failure) => setPasteProblem((failure as Error).message))
          }
        >
          {t("Paste")}
        </button>
        <button
          type="button"
          className="button secondary icon-only"
          disabled={disabled}
          aria-label={t("Scan SEAL address QR code")}
          title={t("Scan a QR code")}
          onClick={() => setScanning(true)}
        >
          <Camera size={18} aria-hidden="true" />
        </button>
      </div>
      {scanning && !disabled && (
        <Suspense
          fallback={<p className="fine-print">{t("Opening camera…")}</p>}
        >
          <AddressScanner
            close={() => {
              setScanning(false);
              if (!document.hidden) input.current?.focus();
            }}
            onScan={(address) => {
              setScanning(false);
              takeAddress(address);
            }}
          />
        </Suspense>
      )}
      {problem && (
        <small id={errorId} className="transfer-error" role="alert">
          {say(problem)}
        </small>
      )}
    </>
  );
}

/** Single payments choose a token. In a batch every row spends the same token. */
export function SendAmount({
  id,
  label,
  value,
  onChange,
  disabled,
  balance,
  inputRef,
  children,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (amount: string) => void;
  disabled: boolean;
  balance?: ReactNode;
  inputRef?: Ref<HTMLInputElement>;
  children: ReactNode;
}) {
  return (
    <div className="shield-amount">
      <div className="shield-amount-label">
        <label htmlFor={id}>{label}</label>
        {balance}
      </div>
      <div className="shield-amount-row">
        <div
          className="send-value"
          style={{ "--digits": Math.max(1, value.length) } as CSSProperties}
        >
          <input
            id={id}
            ref={inputRef}
            inputMode="decimal"
            autoComplete="off"
            placeholder="0"
            value={value}
            disabled={disabled}
            onChange={(event) =>
              onChange(normalizeAmountInput(event.target.value))
            }
          />
        </div>
        {children}
      </div>
    </div>
  );
}
