import { expect, test } from "./fixtures/test";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import QRCode from "qrcode";
import { paymentRecipient } from "../test-support/payment-recipient.ts";
import mock from "../test-support/fork-deployment.ts";
import { paymentAddress } from "../src/files";
import { addressFrames } from "../src/address-qr";
import { accountWallet } from "./fixtures/account-wallet";
import { installPool } from "./fixtures/seal-pool";
import { createAccount } from "./fixtures/account-setup";
import { navigateMobile } from "./mobile-navigation";

/** What the fake camera films: written before the scanner opens the camera. */
const video = join(tmpdir(), `seal-qr-scan-${process.pid}.y4m`);

/**
 * QR codes shown in turn, as a laptop camera films a phone: each code `side` pixels wide with its
 * quiet zone, centred on a light 1280×720 frame, one video frame each at five a second, as a Y4M
 * video that the fake camera loops.
 */
function filmQr(codes: (string | Uint8Array)[], side = 680) {
  const [width, height, quiet] = [1280, 720, 4];
  const frames = codes.map((content) => {
    // An address's frames all at version 12, as the app draws them.
    const { modules } =
      typeof content === "string"
        ? QRCode.create(content, { errorCorrectionLevel: "L" })
        : QRCode.create([{ data: content, mode: "byte" }], {
            errorCorrectionLevel: "M",
            version: 12,
          });
    const total = modules.size + 2 * quiet;
    const left = Math.floor((width - side) / 2);
    const top = Math.floor((height - side) / 2);
    const luma = Buffer.alloc(width * height, 235);
    // Each pixel takes the module under its centre: the code at the camera's own resolution.
    for (let y = 0; y < side; y++)
      for (let x = 0; x < side; x++) {
        const row = Math.floor(((y + 0.5) * total) / side) - quiet;
        const col = Math.floor(((x + 0.5) * total) / side) - quiet;
        if (
          row >= 0 &&
          col >= 0 &&
          row < modules.size &&
          col < modules.size &&
          modules.get(row, col)
        )
          luma[(top + y) * width + left + x] = 16;
      }
    const chroma = Buffer.alloc((width * height) / 4, 128);
    return Buffer.concat([Buffer.from("FRAME\n"), luma, chroma, chroma]);
  });
  writeFileSync(
    video,
    Buffer.concat([
      Buffer.from(`YUV4MPEG2 W${width} H${height} F5:1 Ip A1:1 C420jpeg\n`),
      ...frames,
    ]),
  );
}
filmQr(["seal_placeholder"]);

test.use({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  launchOptions: {
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      `--use-file-for-fake-video-capture=${video}`,
    ],
  },
});

test("on a phone, the camera collects a SEAL address's codes shown in turn into Send", async ({
  page,
  context,
  browserName,
}, info) => {
  test.skip(browserName !== "chromium", "A fake camera is a Chromium option");
  await accountWallet(context);
  await context.grantPermissions(["camera"]);
  const address = paymentAddress({
    ...paymentRecipient(),
  });
  // Five codes, 240 pixels wide: a phone's screen filmed by a 720p laptop camera at about 20 cm.
  const frames = addressFrames(address);
  expect(frames).toHaveLength(5);
  filmQr(frames, 240);
  await installPool(page, mock);
  await createAccount(page);
  await navigateMobile(page, "Shielded transfers");
  await page.getByRole("tab", { name: "Send", exact: true }).click();
  await page
    .getByRole("button", { name: "Scan SEAL address QR code" })
    .first()
    .click();
  // The camera opens, collects every code within moments, closes, and the address is the recipient.
  const chosen = page.locator(".transfer-recipient-chosen .seal-address-chip");
  await expect(chosen).toHaveAttribute("title", address, { timeout: 20_000 });
  await expect(
    page.getByRole("region", { name: "Scan SEAL address" }),
  ).toHaveCount(0);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await page.screenshot({ path: info.outputPath("scanned-390.png") });
});

test("the scanner shows how many of the codes it has, and waits for the rest", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "A fake camera is a Chromium option");
  await accountWallet(context);
  await context.grantPermissions(["camera"]);
  const frames = addressFrames(paymentAddress(paymentRecipient()));
  filmQr([frames[3], frames[0], frames[4]], 240);
  await installPool(page, mock);
  await createAccount(page);
  await navigateMobile(page, "Shielded transfers");
  await page.getByRole("tab", { name: "Send", exact: true }).click();
  await page
    .getByRole("button", { name: "Scan SEAL address QR code" })
    .first()
    .click();
  const scanner = page.getByRole("region", { name: "Scan SEAL address" });
  await expect(scanner.getByRole("status")).toHaveText(
    "Read 3 of 5 codes. Keep the camera on them.",
  );
  await expect(scanner.getByRole("alert")).toHaveCount(0);
  await expect(page.locator(".transfer-recipient-chosen")).toHaveCount(0);
});
