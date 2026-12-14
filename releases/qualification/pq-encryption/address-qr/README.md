# Testing SEAL address QR codes

## Current wallet

The [SDK](../../../../seal-pool/packages/sdk/src/paymentAddressFormat.ts) encodes 1,226 bytes as 1,758 characters, including `SEAL_`. A [share link](../../../../apps/web/src/address-link.ts) carries that text after `#send=`. The [QR display](../../../../apps/web/src/components/AddressQr.tsx) shows the binary payload in [five frames](../../../../apps/web/src/address-qr.ts) at correction level M. Each automatic cycle takes one second. The wallet scanner collects all five parts in any order. Use the in-app scanner for this sequence.

Run these checks from `apps/web` with Playwright's browsers installed.

```sh
SEAL_ACCOUNT_WIDTHS=390 npx playwright test receive-addresses.spec.ts --browser=chromium --browser=webkit
npx playwright test qr-scan.spec.ts --browser=chromium
```

The [recovery test](../../../../apps/web/e2e/receive-addresses.spec.ts) reads the rendered codes, transfers the two downloads to a clean browser context, restores the account and decodes the display again. The [scanner test](../../../../apps/web/e2e/qr-scan.spec.ts) feeds synthetic camera frames to Chromium. Neither measures a phone camera.

## Device check before release

Use disposable test accounts on the candidate wallet. Record the revision, prover version, browser, device model and OS, display size, lighting and number of attempts. Include iPhone and Android as both the displaying and scanning device, and try a laptop camera. Check normal and dim light.

1. Open Receive on the first device and scan from Send on the second. Compare the entire reconstructed address with the copied text locally. Stop before submitting a payment.
2. Pause the display and advance the frames manually. Confirm that repeated or missing frames leave the recipient unselected until the remaining codes arrive. Repeat with reduced motion enabled.
3. Restore from the recovery sheet and account file in a clean profile. Scan again, compare the full address and check the shared link independently.
4. Report time to first success, failed attempts, incorrect recipients and whether the fallback worked. Keep addresses, links, images, recovery files and secrets out of the report. Link aggregate results to the release decision in #127.

## Earlier experiments

The rest of this document records candidate encodings and synthetic tests from before the current format. The sample codes on the historical test page contain throwaway data and cannot be used to qualify the shipped wallet.

## Historical candidate and phone test

- Encode the X-Wing address as base32 in the link inside the QR code, at error-correction level **L**: 125 modules a side. Copied links and files carry the text form (SPEC 4.3).
- Draw it with whole pixels per module. The app's fixed 640 px image makes modules uneven. `jsqr` fails on the test page's X-Wing level L image even unphotographed (one payload), reads 38% of clean photos of it, and handheld frames go from 19% to 55% with whole pixels (all frames and fills). For level M and the larger codes whole pixels made no clear difference (25% to 23% for X-Wing M).
- Show it at 280 CSS px or larger. Test 340 px if 280 is slow.
- Don't decide on the app's scanner from this: `jsqr` is the weak part. macOS Vision read nearly all the larger (1080 × 1920) photos down to 50% fill, though the two were not run on the same frames. If the phone test shows the app's scanner failing while the camera app works, change the scanner (#284), not the address format.
- Keep the animated code as the next fallback, then copy or share link. A server lookup by key hash is out.

## Sizes

Link: `https://app.sealpool.app/#send=seal.` followed by scheme ID (1 byte), key, spend key hash (32), optional precommitment (32) and checksum (4). `qrcode` puts the link in byte mode and base32 in alphanumeric mode by itself. The precommitment is included unless noted.

| Candidate | Characters | Level L | Level M |
| --- | --- | --- | --- |
| Today, no precommitment | 286 | 61 | 65 |
| Today (the app uses level M) | 400 | 69 | **77** |
| X-Wing, base32 | 2,092 | **125** | 141 |
| X-Wing, base32, no precommitment | 2,041 | 125 | 141 |
| X-Wing, base64url | 1,750 | 141 | 157 |
| X-Wing, base64url, no precommitment | 1,707 | 137 | 153 |
| ML-KEM-1024, base32 | 2,656 | 141 | 161 |
| ML-KEM-1024, base64url | 2,219 | 157 | 177 |

The precommitment does not change the base32 size. X-Wing base32 at level L with the precommitment leaves 111 bits of version 27, or 12 payload bytes; more than that makes 129 modules. At 280 CSS px one module is 2.1 CSS px (today 3.3).

`node --experimental-strip-types candidates.ts` prints this table.

## Synthetic decode sweep, jsQR

`sweep.ts` draws the code as `AddressQr.tsx` does, shows it on a simulated screen, photographs it and decodes it with the app's options. 16 photos per cell over 4 payloads, so one cell is uncertain by 10 points or more. The app looks about five times a second, so a 50% rate is still a quick scan if failures are independent; some cells at 0% are a fixed blind spot that only moving the phone changes. Percent of single photos read:

Phone held upright, 720 × 1280, code at 70% and 90% of the width, 280 px at 2×, "handheld" = mild blur, noise, tilt, rotation and lens:

| | Today M | X-Wing L | X-Wing M | X-Wing base64url L | ML-KEM-1024 L |
| --- | --- | --- | --- | --- | --- |
| 640 px image, 70% | 100 | 31 | 88 | 56 | 88 |
| 640 px image, 90% | 94 | 0 | 0 | 0 | 0 |
| Whole pixels, 70% | 100 | 75 | 69 | 62 | 81 |
| Whole pixels, 90% | 100 | 75 | 0 | 0 | 0 |

One condition at a time, upright, whole pixels (today's 640 px in brackets):

| Condition | Today M | X-Wing L | X-Wing M | ML-KEM-1024 L |
| --- | --- | --- | --- | --- |
| Clean | 100 | 97 (34) | 78 (56) | 91 (50) |
| Blur 1.0 px | 100 | 72 (56) | 53 (81) | 59 (81) |
| Blur 1.5 px | 100 | 56 (25) | 53 (38) | 34 (38) |
| Noise 3 | 100 | 94 (25) | 72 (66) | 81 (78) |
| Contrast 35% | 100 | 50 (0) | 38 (28) | 38 (12) |
| Shade 60% | 100 | 97 (25) | 84 (59) | 78 (41) |
| Rotated 15° | 94 | 47 (41) | 47 (34) | 34 (38) |
| Tilted 15° | 100 | 81 (34) | 50 (41) | 53 (75) |
| Tilted 30° | 88 | 41 (25) | 12 (41) | 22 (34) |
| Handheld | 100 | 75 (16) | 34 (44) | 41 (44) |
| Handheld, dim | 100 | 66 (3) | 25 (16) | 16 (9) |

Noise 6 fails every candidate including today's, and lens 2% fails every post-quantum candidate: they are beyond this model's useful range.

The laptop or landscape frame, 960 × 540, is the hard case: X-Wing L handheld reads 38% (70% fill) and 31% (90%) with whole pixels; level M reads 25% and 0%.

With whole pixels nothing reads at 1.5 px per module and almost nothing at 2 px; at 2.5 px today's code reads 50% and X-Wing L 31%. At 4 px per module, whole pixels: today 100, X-Wing L 100, X-Wing M 56, base64url L 62, ML-KEM-1024 L 50.

Handheld, upright, 85% fill, whole pixels. A 1× laptop screen at 280 px: X-Wing L 69, X-Wing M 6, base64url and ML-KEM-1024 0. A 2× screen at 240 px or 3× at 280 px: X-Wing L 100 at both. With the 640 px image X-Wing L never passes 19 at any screen size.

A 1080 × 1920 camera frame raises X-Wing L at 60% fill from 75 to 94. The app asks for 1280 × 720 today.

Full data: `sweep.json`.

## Vision cross-check

`vision.ts` reads 1080 × 1920 handheld photos of the app's 640 px image with macOS Vision, the nearest thing on this machine to an iPhone's camera app. It is not the camera app. 12 photos per cell:

| | Today M | X-Wing L | X-Wing M | ML-KEM-1024 L |
| --- | --- | --- | --- | --- |
| Handheld, 75% and 50% fill | 24/24 | 24/24 | 24/24 | 24/24 |
| Handheld, 35% fill | 12/12 | 11/12 | 11/12 | 11/12 |
| Dim, 75% and 50% fill | 24/24 | 24/24 | 23/24 | 23/24 |
| Dim, 35% fill | 12/12 | 2/12 | 0/12 | 0/12 |

Base64url L: 46/48 at 50% and 75% fill (handheld and dim), 11/24 at 35%. Full data: `vision.json`.

## Animated fallback sketch

`animated.ts` splits the base32 address into a loop of small codes, each carrying set tag, index and count. One sketch run, 12 loops per shape, read in synthetic handheld photos (0.4 s per frame, one look every 0.3 s; no motion blur across frames):

| Frames | Code size | Runs finished | Median |
| --- | --- | --- | --- |
| 7 | 57 modules (10-M) | 12/12 | 2.7 s |
| 5 | 69 modules (13-M) | 12/12 | 1.8 s |
| 4 | 77 modules (15-M) | 12/12 | 1.5 s |
| 3 | 77 modules (15-L) | 12/12 | 0.9 s |
| 2 | 97 modules (20-L) | 12/12 | 0.6 s |

With the 640 px image the 69-module frames read 0 of 1,200 looks; the table uses whole pixels. It is small: two dozen lines. No format is specified here.

## Limits

- Simulated optics only: no real focus, exposure, hand shake across frames, moiré, rolling shutter, screen glare or thermal throttling.
- The conditions are parameters chosen by this script, not measured phone cameras. The noise levels were lowered after a first run where noise 8 stopped `jsqr` reading codes that included today's (it speckles white areas at that level). Lens distortion and tilt were not recalibrated. So treat the ranking as the result, not the absolute percentages.
- Vision cross-check is macOS, not iOS. No Android decoder was tested.
- The app at the time rendered 640 px images at level M.
- The old `parsePaymentAddress` limited addresses to 1,024 characters. The fragment limit in `readAddressLink` was 4,096.

## Historical test page

Two iPhones, two Androids and a laptop: 96 scans. On the Mac, in this folder, run `python3 -m http.server 8277`. Find the Mac's address with `ipconfig getifaddr en0`. The laptop opens `http://localhost:8277/test-page.html`; a phone that shows the code opens `http://<address>:8277/test-page.html` on the same Wi-Fi. Stop the server afterwards.

1. On the showing screen, fill in both device names. Leave 280 px and whole pixels.
2. Do each phone with: native camera and app scanner, normal and dim light (room lights off, screen at lowest brightness), off the laptop and off another phone. That is 8 rounds per phone, 3 codes per round; the page steps through today's code, X-Wing L and X-Wing M.
3. Open the scanner first, then press "Show and start". Hold the phone so the code fills most of the frame.
4. Native camera: press "Scanned" when a sealpool.app link appears. Don't open it. App scanner (Send, "Scan SEAL address QR code"): press "Scanned" when the red error appears; these codes are not valid addresses, so an error means the code was read. Close and reopen the scanner before every code, or the old error hides the new one.
5. Press "Failed" at 15 seconds.
6. Failed X-Wing codes: repeat with 340 px, then with the "640 px" drawing for comparison.
7. Press "Copy results" on each screen that showed codes, and paste the text into #277 with each phone's OS version.

X-Wing L passes if every phone reads it in under 5 seconds in normal light with both scanners, and in dim light with the native camera. If only the app's scanner fails, the scanner needs replacing. If the native camera fails too, test the animated code.
