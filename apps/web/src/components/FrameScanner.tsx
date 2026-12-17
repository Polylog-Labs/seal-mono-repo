/**
 * The camera reading QR codes shown in turn (address-qr.ts frames) until a whole payload is in:
 * AddressScanner's loop, for any payload `accept` takes (the SEAL app's account transfer).
 */
import { useEffect, useRef, useState } from "react";
import { FrameReader, isFrame } from "../address-qr";
import { en, say, t } from "../../../shared/i18n/core";

export function FrameScanner<T>({
  accept,
  onResult,
  hint,
}: {
  /** The payload's meaning; throws what to tell the person when it isn't the expected kind. */
  accept: (payload: Uint8Array) => T;
  onResult: (value: T) => void;
  /** What to point the camera at. */
  hint: string;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const latest = useRef({ accept, onResult });
  latest.current = { accept, onResult };
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [paused, setPaused] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [progress, setProgress] = useState<{ read: number; count: number }>();
  useEffect(() => {
    let active = true;
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      active = false;
      clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
      const preview = video.current;
      if (preview && preview.srcObject === stream) preview.srcObject = null;
    };
    const pause = () => {
      if (document.hidden && active) {
        stop();
        setReady(false);
        setError("");
        setPaused(true);
      }
    };
    setPaused(false);
    setError("");
    setReady(false);
    setProgress(undefined);
    async function start() {
      try {
        if (!navigator.mediaDevices?.getUserMedia)
          throw new Error(en("This device can’t open a camera here."));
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
        if (!context) throw new Error(en("This device can’t read video here."));
        const frames = new FrameReader();
        let lastInvalid = "";
        function scan() {
          if (!active) return;
          if (element.readyState >= 2 && element.videoWidth) {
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
            if (bytes && isFrame(bytes))
              try {
                const read = frames.read(bytes);
                if ("payload" in read) {
                  const value = latest.current.accept(read.payload);
                  stop();
                  latest.current.onResult(value);
                  return;
                }
                setProgress(read);
                lastInvalid = "";
                setError("");
              } catch (failure) {
                setProgress(undefined);
                const content = bytes.join();
                if (content !== lastInvalid) {
                  lastInvalid = content;
                  setError((failure as Error).message);
                }
              }
          }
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
            ? en(
                "Camera permission was denied. Allow SEAL to use the camera in System Settings, then try again.",
              )
            : name === "NotFoundError"
              ? en("No camera found.")
              : name === "NotReadableError"
                ? en(
                    "The camera is busy. Close other camera apps and try again.",
                  )
                : (failure as Error).message ||
                  en("Could not start the camera."),
        );
      }
    }
    document.addEventListener("visibilitychange", pause);
    if (document.hidden) pause();
    else void start();
    return () => {
      document.removeEventListener("visibilitychange", pause);
      stop();
    };
  }, [attempt]);
  return (
    <div className="address-scanner frame-scanner">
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
            ? say(hint)
            : paused
              ? t("Camera paused")
              : error
                ? t("Camera unavailable")
                : t("Opening camera…")}
      </p>
      {error && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
      {(error || paused) && !ready && (
        <button
          type="button"
          className="button secondary"
          onClick={() => setAttempt((value) => value + 1)}
        >
          {t("Try camera again")}
        </button>
      )}
    </div>
  );
}
