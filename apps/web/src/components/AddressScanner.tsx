import { appShell } from "../platform/shell";
import { useEffect, useRef, useState } from "react";
import { Camera } from "lucide-react";
import { CloseLabel } from "./CloseLabel";

import { scanAddress } from "../address-link";
import { FrameReader, frameAddress, isFrame } from "../address-qr";
import type { Config } from "../types";
import { en, say, t } from "../../../shared/i18n/core";

export default function AddressScanner({
  config,
  onScan,
  close,
}: {
  /** Reopens the camera when the deployment changes; the scanner works without one. */
  config?: Config;
  onScan: (address: string) => void;
  close: () => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const latest = useRef({ onScan, close });
  latest.current = { onScan, close };
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [attempt, setAttempt] = useState(0);
  /** The parts read so far of a code shown in turn. */
  const [progress, setProgress] = useState<{ read: number; count: number }>();
  useEffect(() => {
    let active = true;
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      active = false;
      clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
      // A late permission response from a cancelled attempt must not detach
      // the preview belonging to a newer attempt (including StrictMode replay).
      const preview = video.current;
      if (preview && preview.srcObject === stream) preview.srcObject = null;
    };
    const hide = () => {
      if (document.hidden) {
        stop();
        latest.current.close();
      }
    };
    document.addEventListener("visibilitychange", hide);
    setError("");
    setReady(false);
    setProgress(undefined);
    async function start() {
      try {
        if (!navigator.mediaDevices?.getUserMedia)
          throw new Error(
            appShell
              ? en("Camera unavailable. Paste the recipient’s address instead.")
              : en(
                  "Camera access requires HTTPS and a supported browser. Paste the address instead.",
                ),
          );
        // Request permission before loading the optional decoder.
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: "environment" },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
          },
          audio: false,
        });
        if (!active) {
          stop();
          return;
        }
        const element = video.current!;
        element.srcObject = stream;
        await element.play();
        const { default: decode } = await import("jsqr");
        if (!active) return;
        setReady(true);
        const canvas = document.createElement("canvas");
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context)
          throw new Error(
            appShell
              ? en("Camera unavailable. Paste the recipient’s address instead.")
              : en(
                  "This browser cannot scan video. Paste the address instead.",
                ),
          );
        let lastInvalid = "";
        const refuse = (content: string, failure: unknown) => {
          if (content === lastInvalid) return;
          lastInvalid = content;
          setError((failure as Error).message);
        };
        const frames = new FrameReader();
        const found = (address: string) => {
          stop();
          latest.current.onScan(address);
        };
        function scan() {
          if (!active) return;
          if (element.readyState >= 2 && element.videoWidth) {
            // A dense code needs the pixels: up to 1080 on the short side.
            const scale = Math.min(
              1,
              1080 / Math.min(element.videoWidth, element.videoHeight),
            );
            canvas.width = Math.round(element.videoWidth * scale);
            canvas.height = Math.round(element.videoHeight * scale);
            context!.drawImage(element, 0, 0, canvas.width, canvas.height);
            const pixels = context!.getImageData(
              0,
              0,
              canvas.width,
              canvas.height,
            );
            const result = decode(pixels.data, pixels.width, pixels.height, {
              inversionAttempts: "dontInvert",
            });
            const bytes = result && Uint8Array.from(result.binaryData);
            if (bytes && isFrame(bytes)) {
              // One of an address's codes shown in turn: they are collected in any order.
              try {
                const read = frames.read(bytes);
                if ("payload" in read) {
                  found(frameAddress(read.payload));
                  return;
                }
                setProgress(read);
                lastInvalid = "";
                setError("");
              } catch (failure) {
                setProgress(undefined);
                refuse(bytes.join(), failure);
              }
            } else if (result?.data) {
              try {
                found(scanAddress(result.data));
                return;
              } catch (failure) {
                refuse(result.data, failure);
              }
            }
          }
          // Often enough to catch each of the codes as they change, five a second.
          timer = setTimeout(scan, 50);
        }
        scan();
      } catch (failure) {
        if (!active) return;
        stop();
        setReady(false);
        const name = (failure as Error).name;
        setError(
          name === "NotAllowedError"
            ? appShell
              ? en(
                  "Allow SEAL to use the camera in Settings, then try again. You can also paste the address.",
                )
              : en(
                  "Camera permission was denied. Allow camera access in your browser, then try again, or paste the address.",
                )
            : name === "NotFoundError"
              ? en("No camera found. Paste the recipient’s address instead.")
              : name === "NotReadableError"
                ? en(
                    "The camera is busy. Close other camera apps and try again.",
                  )
                : (failure as Error).message ||
                  en("Could not start the camera. Paste the address instead."),
        );
      }
    }
    void start();
    return () => {
      stop();
      document.removeEventListener("visibilitychange", hide);
    };
  }, [config, attempt]);
  return (
    <section className="address-scanner" aria-label={t("Scan SEAL address")}>
      <div className="scanner-heading">
        <strong>
          <Camera size={16} /> {t("Scan SEAL address")}
        </strong>
        <button
          type="button"
          className="icon-button"
          onClick={close}
          aria-label={t("Close camera")}
        >
          <CloseLabel size={20} />
        </button>
      </div>
      <video
        ref={video}
        autoPlay
        playsInline
        muted
        aria-label={t("Camera preview")}
      />
      <p role="status">
        {ready && progress
          ? t(
              "Read {read} of {count} codes. Keep the camera on them.",
              progress,
            )
          : ready
            ? t("Point your camera at a SEAL address QR code.")
            : error
              ? t("Camera unavailable")
              : t("Opening camera…")}
      </p>
      {error && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
      <div className="scanner-actions">
        {error && (
          <button
            type="button"
            className="button secondary"
            onClick={() => setAttempt((value) => value + 1)}
          >
            {t("Try camera again")}
          </button>
        )}
        <button type="button" className="text-button" onClick={close}>
          {t("Paste address instead")}
        </button>
      </div>
    </section>
  );
}
