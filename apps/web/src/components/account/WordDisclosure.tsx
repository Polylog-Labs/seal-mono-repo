import { useId, type CSSProperties } from "react";
import { Check, Copy, Eye, EyeOff } from "lucide-react";
import { t } from "../../../../shared/i18n/core";

/** Only mount the list while the person is reading it. */
function WordGrid({ words }: { words: string[] }) {
  const rows = {
    "--word-rows": Math.ceil(words.length / 3),
    "--narrow-word-rows": Math.ceil(words.length / 2),
  } as CSSProperties;
  return (
    <ol className="recovery-words" style={rows} translate="no" dir="ltr">
      {words.map((word, index) => (
        <li key={index}>
          <span className="recovery-word-number">{index + 1}</span>
          <span className="recovery-word">{word}</span>
        </li>
      ))}
    </ol>
  );
}

export function WordDisclosure({
  words,
  wallet,
  copied,
  disabled,
  onShow,
  onHide,
  onCopy,
}: {
  words?: string[];
  wallet?: boolean;
  copied: boolean;
  disabled?: boolean;
  onShow: () => void;
  onHide: () => void;
  onCopy?: () => void;
}) {
  const privacyHint = useId();
  return (
    <div className="recovery-words-panel">
      <div className="recovery-words-head">
        <button
          type="button"
          className="recovery-words-toggle"
          aria-expanded={!!words}
          aria-describedby={words ? undefined : privacyHint}
          disabled={disabled}
          onClick={words ? onHide : onShow}
        >
          {words ? (
            <>
              <EyeOff size={16} aria-hidden="true" /> {t("Hide")}
            </>
          ) : (
            <>
              <Eye size={18} aria-hidden="true" />{" "}
              {wallet ? t("Show seed phrase") : t("Show my recovery words")}
            </>
          )}
        </button>
        {words ? (
          <>
            {onCopy && (
              <button
                type="button"
                className="recovery-words-toggle"
                disabled={disabled}
                onClick={onCopy}
              >
                {copied ? (
                  <Check size={16} aria-hidden="true" />
                ) : (
                  <Copy size={16} aria-hidden="true" />
                )}{" "}
                {copied ? t("Copied") : t("Copy")}
              </button>
            )}
            <span>
              {wallet
                ? t("Seed phrase, {count} words", { count: words.length })
                : t("In order, down each column")}
            </span>
          </>
        ) : (
          <span id={privacyHint}>
            {wallet
              ? t("Make sure no one can see your screen.")
              : t("Make sure nobody can see your screen.")}
          </span>
        )}
      </div>
      {words && <WordGrid words={words} />}
    </div>
  );
}
