import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Pause, Play } from "lucide-react";
import { addressLink } from "../address-link";
import {
  FRAME_ERROR_CORRECTION,
  FRAME_INTERVAL_MS,
  addressFrames,
} from "../address-qr";
import { qrModulePixels } from "../qr-size";
import { CopyButton } from "./CopyButton";
import { ShareButton } from "./ShareButton";
import { en, say, t } from "../../../shared/i18n/core";

/** Quiet zone, in modules on each side. */
const MARGIN = 4;

const reducedMotion = () =>
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/**
 * The address as QR codes shown in turn, for SEAL's own scanner (`address-qr.ts`). A phone's
 * camera app reads one code at a time, so the link is what others get: copied or shared.
 */
export function AddressQr({ address }: { address: string }) {
  const link = addressLink(address);
  const box = useRef<HTMLDivElement>(null);
  const [image, setImage] = useState<{
    address: string;
    urls: string[];
    css: number;
  }>();
  const [error, setError] = useState("");
  const [shown, setShown] = useState(0);
  const [playing, setPlaying] = useState(() => !reducedMotion());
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
        const frames = addressFrames(address).map((data) => [
          { data, mode: "byte" as const },
        ]);
        const level = { errorCorrectionLevel: FRAME_ERROR_CORRECTION } as const;
        // Every frame the same size: the last, shorter part takes the others' version.
        const first = qr.create(frames[0], level);
        const modules = first.modules.size + 2 * MARGIN;
        const ratio = window.devicePixelRatio || 1;
        const scale = qrModulePixels(modules, ratio, element.clientWidth);
        const key = `${scale}:${ratio}`;
        if (!active || key === drawn) return;
        drawn = key;
        const urls = await Promise.all(
          frames.map((segments) =>
            qr.toDataURL(segments, {
              ...level,
              version: first.version,
              scale,
              margin: MARGIN,
              color: { dark: "#102b26", light: "#ffffff" },
            }),
          ),
        );
        // A resize meanwhile draws again at its own scale.
        if (active && key === drawn)
          setImage({ address, urls, css: (modules * scale) / ratio });
      } catch {
        if (active)
          setError(
            en("QR code unavailable. You can still copy your address below."),
          );
      }
    };
    void draw();
    const observer = new ResizeObserver(() => void draw());
    observer.observe(element);
    // Zooming changes the pixel ratio without resizing the box.
    const redraw = () => void draw();
    window.addEventListener("resize", redraw);
    return () => {
      active = false;
      observer.disconnect();
      window.removeEventListener("resize", redraw);
    };
  }, [address]);
  const urls = image?.address === address ? image.urls : undefined;
  const count = urls?.length ?? 0;
  useEffect(() => {
    if (!playing || count < 2) return;
    const timer = setInterval(
      () => setShown((at) => (at + 1) % count),
      FRAME_INTERVAL_MS,
    );
    return () => clearInterval(timer);
  }, [playing, count]);
  const step = (by: number) => {
    setPlaying(false);
    setShown((at) => (at + by + count) % count);
  };
  return (
    <div className="address-qr" ref={box}>
      {urls ? (
        <img
          src={urls[shown % count]}
          style={{ width: image!.css, height: image!.css }}
          alt={t("Scan to send to your SEAL address")}
        />
      ) : (
        <div className="address-qr-placeholder" role="status">
          {say(error) || t("Preparing your QR code…")}
        </div>
      )}
      {count > 1 && (
        <div className="address-qr-steps">
          <button
            type="button"
            className="icon-button"
            onClick={() => step(-1)}
            aria-label={t("Previous code")}
          >
            <ChevronLeft size={18} aria-hidden="true" />
          </button>
          <span>
            {t("Code {index} of {count}", { index: shown + 1, count })}
          </span>
          <button
            type="button"
            className="icon-button"
            onClick={() => setPlaying((value) => !value)}
            aria-label={playing ? t("Pause the codes") : t("Play the codes")}
          >
            {playing ? (
              <Pause size={18} aria-hidden="true" />
            ) : (
              <Play size={18} aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            className="icon-button"
            onClick={() => step(1)}
            aria-label={t("Next code")}
          >
            <ChevronRight size={18} aria-hidden="true" />
          </button>
        </div>
      )}
      <p>
        {t(
          "Scan it in SEAL, with the camera button on Send: the codes read in any order. A phone’s camera app can’t read them. For anyone else, copy or share the link: it opens Send with your address filled in.",
        )}
      </p>
      <div className="address-qr-actions">
        <CopyButton
          text={link}
          label={t("Copy link")}
          className="text-button"
        />
        <ShareButton
          text={link}
          label={t("Share link")}
          className="text-button"
        />
      </div>
    </div>
  );
}
