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
- **iPhone PIN.** Creating or restoring an account requires a six-digit PIN and confirmation.
  Biometric unlock is opt-in on the first PIN screen. Each account has its own PIN.
  Existing users can opt in under **Settings → Account and backup → Set up PIN** after unlocking.
  Changing the PIN verifies the current unlock and keeps the vault.
  The version 4 local record stores a wrap of the vault key, with a separate biometric wrap when
  enabled. Neither is part of an exported account file.
  The Keychain holds a random 32-byte private salt, a verifier and a retry counter in one
  passcode-protected, device-only item. The native plugin derives separate verification and wrapping
  values using PBKDF2-HMAC-SHA256 (600,000 rounds) and labeled HMACs. It records each attempt
  before checking it. Three misses start a 30-second delay, doubling to an hour. This is local
  throttling using the device clock. The PIN cannot restore the account on another phone.
  **Restore account** below the PIN pad accepts the recovery PDF or 24 words. An encrypted account
  copy alone is insufficient. Removing the iPhone passcode can invalidate local unlock credentials.
- **Face ID and Touch ID.** A separate, device-only Keychain item is protected by the current
  biometric enrollment. Its HMAC on the account salt wraps the same vault key as the PIN.
  Enrollment changes invalidate biometric access. Use the PIN, an existing password, or the
  recovery file or words. Unsigned Macs offer password setup. Earlier login-keychain items
  still require a biometric prompt.
- **The account lives in the app.** There is nothing to download. A few seconds after each
  change, the app saves the encrypted account file to its own data folder, through the website's
  folder auto-save (`account-folder-backup.ts`). It keeps the newest 30 per account, and a restore
  in the app reads them. Encrypted uploads to a backup relayer require opting in for each account
  on this device. Turning them off stops new uploads. Restore can still look for existing copies.
  Clearing local data requires confirmation and fresh authentication. It removes local accounts,
  native copies and unlock items. It cannot withdraw funds or erase exported files, copies on
  other devices, relayer backups or blockchain history.
- **Account recovery.** Choose a handwritten backup or a PDF. The 24 words stay hidden until
  requested. Leaving the app hides them again. Either copy restores the account in the app or
  on the website. Checking three words from the paper copy, copying the words or saving the PDF
  clears the shared reminder (`account-root.ts` `recoveryKept`). A cancelled export leaves it in place.
  Only the website requires a recovery check before the first deposit.
- **Your own words (advanced).** Signup can take 24 BIP39 words instead of fresh ones
  (`OwnRecoveryWords.tsx`). Words that already have a SEAL account, in the app's folder or on a
  backup relayer, go to Restore, which keeps their history.
- **Transparent EOA addresses.** Connect wallet uses the account’s own Ethereum addresses
  (`apps/web/src/ethereum-wallets.ts`, `app-wallet.ts`). Each account can add up to three.
  The HD number stays with the address even when another address is removed.
  SEAL derives a separate 12-word phrase for each address it creates, using that HD number
  as the BIP-85 child index. Imported addresses use a seed phrase or private key.
  The account document stores these wallets in `ethereumWallets`, so the encrypted
  account file and its backups include imported wallets. Keep a current backup to restore
  imports. Settings on the website also lists saved addresses and supports export.
  Before signing, the app shows the request for approval. Locking cancels pending approvals.
  Disconnecting leaves the wallet saved. To reconnect after unlocking, tap the wallet icon
  in the header or select **Connect** in **Settings → Transparent EOA addresses**.
- **Share to another device, by QR codes.** Settings → Share to another device moves the account
  to SEAL on a phone or another computer through the screen and the camera, with no network
  (`apps/web/src/account-transfer.ts`). The receiving device (Restore → Receive from another
  device) shows a one-time X-Wing key as QR codes; the sender scans it, both show the same 20-digit
  check code to compare group by group, and the sender shows the account (its words and account
  document, compressed and encrypted to that key) as QR codes in turn. Filming the codes gets
  nothing the one-time key doesn't open. The receiver then restores as from the words and an
  account file. An account too large for 255 codes (about 70 kB compressed) is moved with its
  account file instead.
- **Opening a saved account.** On iPhone, a saved Face ID account asks once on launch while the
  seal stays visible. Cancelling goes straight to the PIN pad with a biometric retry
  and **Restore account**. The lock screen replaces the wallet, open panels and tab bar
  on every page. Back from recovery returns to the lock screen. Accounts created before
  PINs keep their existing unlock methods until the user sets up a PIN.
  Locking the account or returning to the app does not prompt again. On Mac, Touch ID waits
  until you choose Unlock or an action that requires the account. Both apps wait for WebKit
  to lay out the first screen, with a seven-second fallback if the bridge doesn't answer.
- **iPhone navigation.** Apple’s standard `UITabBar` reports its height to the page so the last
  control stays above the bar and home indicator. Web tabs cover startup and remain available
  if the native bar is unavailable. The header fades into the scroll area and honors Reduce
  Transparency.
- **Sharing payments.** On iPhone, use the system share sheet. On Mac, choose Share payment file
  for AirDrop, Mail, an installed sharing extension, or Save. The Mac receipt also offers Telegram
  when the desktop client is available. It opens a recipient chooser with the address payment link.
  The sender still chooses a recipient and confirms. Bearer links have a separate expiry flow.
- **Private exports.** WebKit writes each export to a private temporary directory. The app keeps the
  file until the system reports completion, cancellation or failure. Recovery files use the Save
  panel on Mac. Sharing recovery information gives the destination access to the account.
- **Overview.** Small digits after the cents show estimated interest between syncs. A saved
  balance stays still until the first successful sync. Open an asset for its balance, APY,
  estimated daily earnings in that token and available actions. The balance card has a plain
  edge on iPhone. On Mac its edge follows the pointer and respects Reduce Motion.
  Tap a green payment notice to open Activity. On iPhone it stays visible while you scroll
  and can be swiped away sideways.
- **Refresh.** Pull down on Overview to refresh on iPhone. The ring around the seal gives
  progressively stronger taps as you pull, then one firm tap when it fills. Holding or easing
  back is silent.
- **Documentation.** Open Docs from Settings in either installed app.
- **Sandbox.** Gas uses public Ethereum and Base fee readings and the chosen price source.
  It falls back to labeled examples offline. The demo relayer markup is illustrative.
  Proof of funds, Status and Relayers use local examples. The sample report cannot be signed.
- **Reading size.** The iPhone app and mobile Safari follow increases in the system body
  size. Reading text can double in size. Headings and buttons scale in smaller steps, and
  the tabs and live amounts stay compact. The picker beside **Your experience** jumps
  directly to a Settings section.
- **System integration.** iOS covers the wallet in the app switcher. The Mac sidebar fits large
  windows. The button beside Settings remembers your preference for labels
  or icons. Opening a panel keeps that choice. Use ⌘1–6 for primary pages, ⌘, for
  Settings, ⌘R to refresh and ⌘L to lock. Zoom with ⌘+ or ⌘− and reset with ⌘0. Narrowing
  the window can temporarily reduce zoom. Widen it again to restore the chosen size.
  The window stays on bundled pages. External HTTPS links open in the system browser.
  See `src-tauri/capabilities/` for plugin permissions.

## Switch wallet networks

The release wallet includes Ethereum, Base and Sepolia. Tap the network button on the welcome screen or in the wallet header. Sepolia is the initial selection. The app remembers your choice across launches. Ethereum and Base use real assets and keep separate private balances, even when their pool addresses match. The sandbox is separate.

To browse public pool activity before creating an account, tap **Ethereum** or **Base** beside **Sandbox** on the welcome screen. Tap **Overview** to return to account setup on that network.

On iPhone, choose Ethereum or Base and turn on **Settings → Advanced trading → Margin**.
Open **More → Margin** to review positions. This option starts off, and the sandbox has
its own preference. Turning it off hides the trading page and leaves open positions intact.
Looped yield remains available on Mac.

After the setup below, run these commands in `apps/native` in a clean checkout of the wallet release. They check the mainnet deployments and bundle the three reviewed configurations. They require no signing wallet.

```sh
npm run build:release:mac       # unsigned macOS app
npm run build:networks:ios:sim  # local iPhone simulator
npm run build:release:ios       # unsigned iPhone and iPad device bundle
```

For a fresh simulator, run `npm run test:networks:ios -- "$UDID"` to check switching, relaunch and public pool access. The normal development and smoke commands below keep using Sepolia alone.

## Development

Use an Apple silicon Mac, Xcode with command-line tools and an iOS Simulator runtime,
[the pinned Node.js version](../../config/node-version) and rustup. Run `just install` at the
repository root. This Cargo workspace pins Rust 1.94.1 and the macOS, iOS and simulator
targets. The deployment targets are macOS 13 and iOS 17. All commands below run in `apps/native`.

```sh
npm run build:mac                          # Sepolia UI, signed locally for App Sandbox
npm run smoke:mac
npm run check:apple -- target/release/bundle/macos/SEAL.app
npm run build:ios:sim                     # simulator with local signing, bundled UI
npm run build:ios:unsigned                # unsigned device build for inspection
npm run check:apple -- \
  target/xcode-iphonesimulator/Build/Products/debug-iphonesimulator/SEAL.app \
  target/xcode-iphoneos/Build/Products/release-iphoneos/SEAL.app
```

The local builds in `scripts/build-ios.sh` link the locked Cargo library into the checked-in
Xcode project. The simulator uses Xcode's local signing for a Keychain application identifier.
The device verification build remains unsigned. Both work with a compatible simulator runtime even when the exact SDK patch
version is unavailable. For a **development** build on a phone, configure your development team
in Xcode and use `npm run build:ios` with the matching Tauri tools and runtime. See
[the release checklist](APP_REVIEW.md) for production builds. All normal development commands
above use test tokens.

Edit `src-tauri/gen/apple/project.yml` as the source of the project. After `npm run build:ui`,
regenerate with `(cd src-tauri/gen/apple && xcodegen generate)` (tested with XcodeGen 2.49.1).
Commit the generated project, scheme and Info.plist with the source change. Keep the Cargo,
npm, Tauri and Xcode versions in sync. Increment the platform build number for each upload.

## Regression tests

```sh
npm run build:ui
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo clippy --locked -p seal-app --features smoke --target aarch64-apple-ios-sim -- -D warnings
cargo test --locked --workspace
npm --prefix ../web run test:apple
xcrun simctl list devices available
npm run test:ios -- "$SIMULATOR_UDID"
```

Set `SIMULATOR_UDID` to a **fresh test iPhone simulator** with no accounts. XCUITest launches
the packaged web view, checks the first-run and settings flows, portrait and landscape, tap
targets and the native share sheet. It checks PIN entry, deletion and mismatched confirmation
and stops before creating an account. It saves screenshots in the test result. The separate
Playwright suite runs WebKit against both app and website builds with a simulated native bridge.
It tests phone layout parity, desktop resizing, menus, approvals, biometric cancellation,
backup consent, encrypted copies after wallet changes, account removal and recovery during a
network outage. Use a real phone and signed Mac for hardware checks.

Run `sh scripts/build-ios.sh test-pin "$SIMULATOR_UDID"` after building the UI on a separate,
disposable simulator without accounts or enrolled biometrics. This opt-in check creates an
account and relaunches the installed app. It checks the lock screen, returning from recovery,
wrong and correct PINs against the iOS Keychain and locking again from Settings.
It leaves the synthetic account on that simulator.

Repeat the iPhone tests at the largest text size to check label scaling, recovery controls
and dismissal of a full-height share sheet. The subshell restores the original text size.

```sh
(
  set -e
  xcrun simctl bootstatus "$SIMULATOR_UDID" -b
  original=$(xcrun simctl ui "$SIMULATOR_UDID" content_size)
  trap 'xcrun simctl ui "$SIMULATOR_UDID" content_size "$original"' EXIT
  xcrun simctl ui "$SIMULATOR_UDID" content_size accessibility-extra-extra-extra-large
  npm run test:ios -- "$SIMULATOR_UDID"
)
```

### Smoke tests

The local Mac and simulator commands above enable the `smoke` feature on Sepolia.
The device and production builds omit the script and its command. Mainnet builds with
this feature fail at compile time. In a smoke build, `SEAL_APP_SMOKE=1` opens a private
web view and a separate temporary account-copy directory.
The Mac build runs in App Sandbox, as it does from the App Store.
The run checks Web Crypto, storage, workers, rendering, host integration, a disposable download,
and account-copy I/O. It proves synthetic transfers, withdrawals and combines natively and
verifies the results with the browser verifier. No unlock or real funds are required.
The Mac prints `SEAL_SMOKE` and exits. Use a dedicated simulator for the iOS test. The runner
installs the debug app, starts a new smoke run, verifies the report against the build, checks
that the process is still alive and then stops it. The report remains in the simulator.

```sh
npm run build:ios:sim
npm run smoke:ios -- "$SIMULATOR_UDID"
# Optional detailed timings
data=$(xcrun simctl get_app_container "$SIMULATOR_UDID" com.polyloglabs.seal data)
cat "$data/tmp/seal-smoke.json"
```

Simulator proof times reflect the Mac's hardware. The status check reports the available
biometric method and whether enrollment is protected. It does not authenticate a person.

## Xcode 27.2 strip

Cargo strips release builds on macOS. Xcode 27.2's `strip` leaves some proc-macro libraries that
dyld refuses ("mis-aligned LINKEDIT string pool"), which fails the build at random. The workspace
turns stripping off (`Cargo.toml`, `[profile.release]`).
