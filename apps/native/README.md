# SEAL app (macOS and iPhone)

The SEAL app is the web UI of `apps/web` in a [Tauri 2](https://tauri.app) window, with proofs
made natively instead of in WebAssembly.

- **One UI.** `apps/web` is built a second time with `build-web.ts --shell app` into
  `apps/web/dist-app`. The app ships that copy inside itself and **never loads the website**, so a
  change to the site, its hosting or its DNS can't reach an installed app. A UI change reaches the
  app when the app is rebuilt from the same commit.
- **Native proofs.** `core/` (`seal-app-core`) calls the browser prover's own Rust functions
  (`crates/seal-wasm`: `prove_transact_json`, `prove_batch_json`, `prove_consolidate_json`) on every
  core. It then checks each proof with the verifier the browser's proof worker uses before the page
  gets it. In the app, `apps/web/src/stark-prover.ts` sends proofs there
  (`apps/web/src/platform/native.ts`). The synchronous helpers still use the pinned WASM build.
- **Face ID and Touch ID by default.** A new account in the app is unlocked with Face ID or
  Touch ID; a password is there if the person picks "Use a password instead". The website's
  passkey unlock does the same job (`apps/web/src/passkey-unlock.ts`): a passkey's PRF output wraps
  the account's vault key. In the app those 32 bytes come from `keychain/`
  (`seal-app-keychain`) instead: HMAC-SHA256 of the account's salt under a random secret in a
  Keychain item that only the current Face ID or Touch ID enrolment opens, kept on this device
  only (never synced, never in a backup). Enrolling another face or finger closes it, and the
  account then opens with its password or its 24 words.
- **The account lives in the app.** There is nothing to download. A few seconds after each
  change, the app saves the encrypted account file to its own data folder, through the website's
  folder auto-save (`account-folder-backup.ts`). It keeps the newest 30 per account, and a restore
  in the app reads them. Removing the account from the device deletes them.
- **Recovery words, no quiz.** The 24 words show on screen, to copy or write down, and the
  website's recovery PDF is one tap away (either restores the account on the website or in the
  app). Nothing is checked and no deposit waits for it: copying the words or saving the PDF only
  ends the reminders (`account-root.ts` `recoveryKept`). The website keeps its own check.
- **Your own words (advanced).** Signup can take 24 BIP39 words instead of fresh ones
  (`OwnRecoveryWords.tsx`). Words that already have a SEAL account, in the app's folder or on a
  backup relayer, go to Restore, which keeps their history.
- **Its own wallets.** The app has no browser extensions, so Connect wallet uses the account's own
  Ethereum wallets (`apps/web/src/ethereum-wallets.ts`, `app-wallet.ts`): a new one gets a 12-word
  seed phrase of its own, BIP-85 child n of the recovery words (the words make it again, and
  exporting it reveals nothing of them), or one is imported from a seed phrase or a private key.
  They are saved in the account (`ethereumWallets` in the account document), so the account file,
  its backups and every client carry them; the website's Settings lists and exports them. Their
  keys are in memory only while the account is unlocked.
- **Share to another device, by QR codes.** Settings → Share to another device moves the account
  to SEAL on a phone or another computer through the screen and the camera, with no network
  (`apps/web/src/account-transfer.ts`). The receiving device (Restore → Receive from another
  device) shows a one-time X-Wing key as QR codes; the sender scans it, both show the same six-digit
  check code, and the sender shows the account (its words and account document, compressed and
  encrypted to that key) as QR codes in turn. Filming the codes gets nothing the one-time key
  doesn't open. The receiver then restores as from the words and an account file. An account too
  large for 255 codes (about 70 kB compressed) is moved with its account file instead.
- **Locked at launch.** With an account saved, the app opens on the locked overview, never on
  the welcome page. Face ID or Touch ID asks only once Unlock is tapped (or a deposit, or a
  payment link, needs the account).
- **A small surface.** The page can call only the commands in `src-tauri/src/lib.rs` (proofs,
  biometrics, account copies by name in the app's own folder, the smoke report) and the opener's
  `open_url` for https links (`src-tauri/capabilities/`). The window never navigates away from
  the app's own pages. A link to another site opens in the system browser. Tauri's
  `freezePrototype` stays off: the QR encoder (`qrcode`) assigns `exports.toString`, which a
  frozen `Object.prototype` rejects, and the website's tests run without it.

## Layout

| Path                     | What it is                                                              |
| ------------------------ | ----------------------------------------------------------------------- |
| `core/`                  | `seal-app-core`: native proving and its checks, with no Tauri types     |
| `keychain/`              | `seal-app-keychain`: the Face ID / Touch ID secret                      |
| `share/`                 | `seal-app-share`: iPhone downloads open the share sheet (Save to Files) |
| `src-tauri/`             | The Tauri app: commands, window, navigation guard, downloads, smoke run |
| `src-tauri/gen/apple/`   | The generated Xcode project for iPhone                                  |
| `apps/web/src/platform/` | The UI's seam: `shell.ts` (web or app, fixed at build) and `native.ts`  |

`apps/native` is its own Cargo workspace, like `seal-cli`. It repeats the `[patch]` entries of
`crates/Cargo.toml` and builds on the repository's stable Rust (`rust-toolchain.toml`).
`keychain/` and `share/` call Apple's frameworks and hold the only `unsafe` code; the other
crates forbid it.

## Build and run

Setup: Node 24 and the repository's npm install, Rust 1.94.1, and Xcode with its license accepted.
For iPhone builds you also need `brew install xcodegen cocoapods` and an Apple ID in Xcode
(Settings, Accounts).

```sh
cd apps/native
npm run build:mac      # the UI for Sepolia, then target/release/bundle/macos/SEAL.app
npm run smoke:mac      # the scripted check below; exits 0 when every check passes
npm run build:ios      # the UI, then an iPhone build (needs a development team)
```

## Smoke run

macOS has no WebDriver for the app's web view, so the app checks itself. Started with
`SEAL_APP_SMOKE=1`, it injects `src-tauri/src/smoke.js`. Once the page has loaded, the script
checks the web view: secure context, Web Crypto, IndexedDB, local storage, workers, a file
download, the native bridge, the Face ID or Touch ID status, an account copy written, read,
listed and deleted, and the receive panel's QR code drawn. It then proves a send, a withdrawal and a combine through the
page's own benchmark code. That code builds witnesses with the WASM helpers, proves natively and
verifies with the WASM verifier. The app prints one `SEAL_SMOKE {...}` line and exits. The run
uses synthetic inputs only: it opens no account and reads no chain.

### In the iPhone simulator

The simulator needs Xcode's iOS simulator runtime (Xcode, Settings, Components). Tauri refuses
to build when no installed runtime matches the version of Xcode's iOS SDK, so update the runtime
with Xcode. No development team is needed for the simulator.

```sh
cd apps/native
npm run build:ui
npx tauri ios build --target aarch64-sim --debug     # gen/apple/build/arm64-sim/SEAL.app
xcrun simctl boot "iPhone 18 Pro"
xcrun simctl install booted src-tauri/gen/apple/build/arm64-sim/SEAL.app
SIMCTL_CHILD_SEAL_APP_SMOKE=1 xcrun simctl launch booted app.sealpool.wallet
cat "$(xcrun simctl get_app_container booted app.sealpool.wallet data)/tmp/seal-smoke.json"
```

On a phone the report is also written to the app's `tmp/seal-smoke.json`, because the
simulator's printed output is hard to catch. The file appears when the run ends, after a few
minutes. The simulator proves on the Mac's own cores, so its proof times say little about a
real iPhone.

Face ID and Touch ID themselves need a person at the sensor. `cargo run -p seal-app-keychain
--example status` shows what the device offers and which keychain the build's secrets go to.

## Known gaps

- The app's wallet sends what SEAL's own review shows, with no second confirmation of its own.
- An unsigned macOS build has no Keychain entitlement, so the data protection keychain refuses
  it. Its secret goes to the login keychain, and the app asks for Touch ID before reading it,
  rather than the Keychain enforcing that. Signed builds and every iPhone build use the
  protected item. macOS may ask for the login password after a rebuild changes the unsigned
  binary.
- Restore in the app protects the account with a device password; Face ID for a restored
  account is still to do.
- The app's storage is its own. Accounts made on the website open here from their 24 words or
  account file.
- The QR transfer's camera asks twice the first time: macOS for the app, then the web view for
  the page. A signed build with the hardened runtime needs the `com.apple.security.device.camera`
  entitlement. A received account unlocks with a device password, as any restore does.
- Builds are unsigned, and there is no updater yet. Signed releases come later (k-of-n release
  manifests, `scripts/release/`).

## Xcode 27.2 strip

Cargo strips release builds on macOS. Xcode 27.2's `strip` leaves some proc-macro libraries that
dyld refuses ("mis-aligned LINKEDIT string pool"), which fails the build at random. The workspace
turns stripping off (`Cargo.toml`, `[profile.release]`).
