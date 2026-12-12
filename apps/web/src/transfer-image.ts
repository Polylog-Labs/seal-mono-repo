import { readTransferLink } from "./transfer-link";
import type { Config } from "./types";

export const MAX_TRANSFER_IMAGE_BYTES = 12_000_000;
export async function readTransferImage(file: File, config: Config) {
  if (file.size > MAX_TRANSFER_IMAGE_BYTES)
    throw new Error("Choose a QR image smaller than 12 MB.");
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode().catch(() => {
      throw new Error(
        "This image could not be opened. Use the original PNG, JPG, or transfer file.",
      );
    });
    const scale = Math.min(
      1,
      1800 / Math.max(image.naturalWidth, image.naturalHeight),
    );
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context)
      throw new Error(
        "This browser cannot read QR images. Upload the transfer file instead.",
      );
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
    const { default: decode } = await import("jsqr");
    const qr = decode(pixels.data, pixels.width, pixels.height);
    if (!qr)
      throw new Error(
        "No readable QR code found. Choose the original image or upload the transfer file.",
      );
    const text = readTransferLink(qr.data, config);
    if (!text)
      throw new Error(
        "This image does not contain a SEAL transfer. Address QR codes are used on Send.",
      );
    return text;
  } finally {
    URL.revokeObjectURL(url);
  }
}
