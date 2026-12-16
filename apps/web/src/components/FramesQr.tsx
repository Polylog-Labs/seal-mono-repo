/**
 * Any payload as QR codes shown in turn (address-qr.ts frames), for SEAL's own scanner: what
 * AddressQr does for an address, for the SEAL app's account transfer (account-transfer.ts).
 */
import { useEffect, useRef, useState } from "react";
import { FRAME_ERROR_CORRECTION, FRAME_INTERVAL_MS } from "../address-qr";
import { qrModulePixels } from "../qr-size";
import { en, say, t } from "../../../shared/i18n/core";

/** Quiet zone, in modules on each side. */
const MARGIN = 4;

export function FramesQr({
  frames,
  label,
}: {
  frames: Uint8Array[];
  /** What the codes are, for the image's text alternative. */
  label: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [image, setImage] = useState<{
    frames: Uint8Array[];
    urls: string[];
    css: number;
  }>();
  const [error, setError] = useState("");
  const [shown, setShown] = useState(0);
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    let active = true;
    let drawn = "";
    setError("");
    setShown(0);
    const draw = async () => {
      try {
        const qr = await import("qrcode");
        const segments = frames.map((data) => [
          { data, mode: "byte" as const },
        ]);
        const level = { errorCorrectionLevel: FRAME_ERROR_CORRECTION } as const;
        // Every frame the same size: the last, shorter part takes the others' version.
        const first = qr.create(segments[0], level);
        const modules = first.modules.size + 2 * MARGIN;
        const ratio = window.devicePixelRatio || 1;
        const scale = qrModulePixels(modules, ratio, element.clientWidth);
        const key = `${scale}:${ratio}`;
        if (!active || key === drawn) return;
        drawn = key;
        const urls = await Promise.all(
          segments.map((segment) =>
            qr.toDataURL(segment, {
              ...level,
              version: first.version,
              scale,
              margin: MARGIN,
              color: { dark: "#102b26", light: "#ffffff" },
            }),
          ),
        );
        if (active && key === drawn)
          setImage({ frames, urls, css: (modules * scale) / ratio });
      } catch {
        if (active) setError(en("QR code unavailable."));
      }
    };
    void draw();
    const observer = new ResizeObserver(() => void draw());
    observer.observe(element);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [frames]);
  const urls = image?.frames === frames ? image.urls : undefined;
  const count = urls?.length ?? 0;
  useEffect(() => {
    if (count < 2) return;
    const timer = setInterval(
      () => setShown((at) => (at + 1) % count),
      FRAME_INTERVAL_MS,
    );
    return () => clearInterval(timer);
  }, [count]);
  return (
    <div className="address-qr frames-qr" ref={box}>
      {urls ? (
        <img
          src={urls[shown % count]}
          style={{ width: image!.css, height: image!.css }}
          alt={label}
        />
      ) : (
        <div className="address-qr-placeholder" role="status">
          {say(error) || t("Preparing your QR code…")}
        </div>
      )}
      {count > 1 && (
        <p className="frames-qr-count" aria-live="off">
          {t("Code {at} of {count}", { at: (shown % count) + 1, count })}
        </p>
      )}
    </div>
  );
}
