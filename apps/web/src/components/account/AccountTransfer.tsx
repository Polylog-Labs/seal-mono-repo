/**
 * Moving an account between two SEAL apps by QR codes, with no network (account-transfer.ts).
 * `ShareAccountFlow` is the sending device's account panel; `ReceiveAccount` is the receiving
 * device's restore step. Loaded only in the app build.
 */
import { useEffect, useMemo, useState } from "react";
import { Camera, MonitorSmartphone, QrCode, ShieldCheck } from "lucide-react";
import {
  TransferReceiver,
  readOffer,
  sealTransfer,
} from "../../account-transfer";
import { splitFrames } from "../../address-qr";
import {
  importVaultKey,
  openAccountFile,
  parseSealedAccountFile,
  sealAccountFile,
} from "../../account-file";
import { readAccountDocument } from "../../account-document";
import { vaultKeysFromPhrase } from "../../account-root";
import { exportAccountFile } from "../../private-account";
import { FramesQr } from "../FramesQr";
import { FrameScanner } from "../FrameScanner";
import { accountError } from "./account-actions";
import type { Json } from "../../account-codec";
import type { Session } from "../../types";
import { en, say, t } from "../../../../shared/i18n/core";
import "./account-transfer.css";

/** The sending device: scan the other's offer, compare the codes, show the account. */
export function ShareAccountFlow({
  session,
  onBusy,
  done,
}: {
  session: Session;
  onBusy: (busy: boolean) => void;
  done: () => void;
}) {
  const [offer, setOffer] = useState<{
    publicKey: Uint8Array;
    check: string;
  }>();
  const [frames, setFrames] = useState<Uint8Array[]>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [scan, setScan] = useState(0);

  async function share() {
    if (!offer || working) return;
    setWorking(true);
    setError("");
    onBusy(true);
    try {
      const { text } = await exportAccountFile(session);
      const document = await openAccountFile<Json>(
        parseSealedAccountFile(text),
        session.encryptionKey,
      );
      const root = session.vault.keys.root;
      if (!(root instanceof Uint8Array) || root.length !== 32)
        throw new Error(en("This account has no recovery words."));
      const payload = await sealTransfer(offer.publicKey, root, document);
      setFrames(splitFrames(payload));
    } catch (failure) {
      setError(accountError(failure));
    } finally {
      setWorking(false);
      onBusy(false);
    }
  }

  if (frames)
    return (
      <div className="account-flow account-transfer">
        <p className="account-lede">
          {t(
            "Hold this screen in front of the other device’s camera until it says it has your account.",
          )}
        </p>
        <FramesQr frames={frames} label={t("Your account, as QR codes")} />
        <p className="field-note">
          {t(
            "Only the other device can open these codes: they are encrypted to the key it showed you.",
          )}
        </p>
        <button
          type="button"
          className="button primary full-width"
          onClick={done}
        >
          {t("Done")}
        </button>
      </div>
    );

  if (offer)
    return (
      <div className="account-flow account-transfer">
        <span className="account-step-icon">
          <ShieldCheck size={22} />
        </span>
        <p className="account-lede">
          {t("Does the other device show the same 20 digits?")}
        </p>
        <p className="transfer-check" translate="no">
          {offer.check}
        </p>
        <p className="field-note">
          {t(
            "Compare all five groups. If any digit differs, the codes you scanned didn’t come from that screen. Scan again.",
          )}
        </p>
        {error && (
          <p className="form-error" role="alert">
            {say(error)}
          </p>
        )}
        <button
          type="button"
          className="button primary full-width"
          disabled={working}
          onClick={() => void share()}
        >
          {working ? t("Preparing your account…") : t("They match")}
        </button>
        <button
          type="button"
          className="text-button"
          disabled={working}
          onClick={() => {
            setOffer(undefined);
            setError("");
            setScan((value) => value + 1);
          }}
        >
          {t("Scan again")}
        </button>
      </div>
    );

  return (
    <div className="account-flow account-transfer">
      <ol className="transfer-steps">
        <li>
          <MonitorSmartphone size={16} aria-hidden="true" />
          {t(
            "On the other device, open SEAL and choose Restore, then Receive from another device.",
          )}
        </li>
        <li>
          <Camera size={16} aria-hidden="true" />
          {t("Point this device’s camera at the codes it shows.")}
        </li>
      </ol>
      <FrameScanner
        key={scan}
        accept={readOffer}
        onResult={setOffer}
        hint={en("Point the camera at the other device’s codes.")}
      />
      <p className="field-note">
        {t(
          "Nothing goes over the network: your account moves through the screen and the camera.",
        )}
      </p>
    </div>
  );
}

/** The receiving device: show a one-time key, then scan the account the other device shows. */
export function ReceiveAccount({
  onReceived,
  cancel,
}: {
  /** The account's words and its account file, as a restore takes them. */
  onReceived: (phrase: string, accountFile: string) => void;
  cancel: () => void;
}) {
  const receiver = useMemo(() => new TransferReceiver(), []);
  useEffect(() => () => receiver.close(), [receiver]);
  const offer = useMemo(() => splitFrames(receiver.offer), [receiver]);
  const [scanning, setScanning] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [scan, setScan] = useState(0);

  async function received(payload: Uint8Array) {
    setWorking(true);
    setError("");
    try {
      const { phrase, document } = await receiver.open(payload);
      readAccountDocument(document);
      const { root } = await vaultKeysFromPhrase(phrase);
      const key = await importVaultKey(new Uint8Array(root.vaultKey));
      const text = await sealAccountFile(key, document);
      receiver.close();
      onReceived(phrase, text);
    } catch (failure) {
      setError(accountError(failure));
      setScan((value) => value + 1);
    } finally {
      setWorking(false);
    }
  }

  return (
    <div className="account-step account-transfer">
      {!scanning ? (
        <>
          <ol className="transfer-steps">
            <li>
              <MonitorSmartphone size={16} aria-hidden="true" />
              {t(
                "On the device that has your account, open Settings and choose Share to another device.",
              )}
            </li>
            <li>
              <QrCode size={16} aria-hidden="true" />
              {t(
                "Let it scan these codes, then check that it shows all five groups of digits below.",
              )}
            </li>
          </ol>
          <p className="transfer-check" translate="no">
            {receiver.check}
          </p>
          <FramesQr
            frames={offer}
            label={t("This device’s one-time key, as QR codes")}
          />
          <button
            type="button"
            className="button primary full-width"
            onClick={() => setScanning(true)}
          >
            {t("Next: scan its codes")}
          </button>
        </>
      ) : (
        <>
          <p className="account-lede">
            {t(
              "Point this device’s camera at the codes the other device shows now.",
            )}
          </p>
          {working ? (
            <p role="status">{t("Opening your account…")}</p>
          ) : (
            <FrameScanner
              key={scan}
              accept={(payload) => payload}
              onResult={(payload) => void received(payload)}
              hint={en("Point the camera at the other device’s codes.")}
            />
          )}
          {error && (
            <p className="form-error" role="alert">
              {say(error)}
            </p>
          )}
          <button
            type="button"
            className="text-button"
            disabled={working}
            onClick={() => {
              setScanning(false);
              setError("");
            }}
          >
            {t("Show this device’s codes again")}
          </button>
        </>
      )}
      <button
        type="button"
        className="text-button"
        disabled={working}
        onClick={cancel}
      >
        {t("Cancel")}
      </button>
    </div>
  );
}
