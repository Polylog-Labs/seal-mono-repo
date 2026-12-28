# Apple release and review checklist

The iOS Sepolia edition is a wallet for test tokens with a separate local sandbox.
Use TestFlight for beta builds. For an App Store submission, ship a complete, supported
product, describe the network limits clearly and keep its services available to reviewers.
Check sections 2.1, 2.2 and 3.1.5 of the
[App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/)
against the final binary and its distribution territories.
See the [English listing and screenshot instructions](APP_STORE.md) for iPhone and iPad.

## Before a production build

- [ ] Use an organization enrolled in the Apple Developer Program for this cryptocurrency
  wallet. Confirm the submitting entity, wallet functionality and regional authorization for
  the actual swap, exchange, yield and other financial features with the compliance owner.
  Restrict distribution and feature availability as required. See 3.1.5 and 3.2.1.
- [ ] For Sepolia, review the catalog, relayer pins and receipts in `config/sepolia/`.
  Check that the relayer serves the configured pool on chain 11155111 and can process
  test transfers. Arrange a verified way for reviewers to obtain test tokens. Confirm
  that the listing, terms and screens distinguish the test network from the sandbox.
- [ ] For the combined wallet, review the contracts, relayer keys and operational
  services for Ethereum and Base. Check the catalog, relayer pins and deployment receipts
  under `config/ethereum/`, `config/base/` and `config/sepolia/`. The native client does not use the website's hosted
  deposit-screening endpoint. Confirm that the chosen configuration meets launch requirements.
- [ ] Use a clean checkout of the reviewed release commit, pinned Node, locked dependencies,
  the shipping bundle ID and an unused build number. Check the intended team, provisioning
  profile, supported architectures, signing identities and the current SDK requirements.
  Keep signing material outside the checkout.
- [ ] Verify the public [privacy policy](https://sealpool.app/privacy),
  [terms](https://sealpool.app/tos) and support URL on a new device. Publish reviewed,
  production-accurate text first. Include account removal, data retention, contact and
  provider details. Test all in-app links and every supported language.
- [ ] Confirm the app name, copyright holder, age rating, content rights, availability,
  pricing and the support contact in App Store Connect. Provide a reachable reviewer
  contact and any access instructions in the private App Review fields.
- [ ] Reconcile the Xcode archive privacy report, all linked dependencies and API uses with
  `PrivacyInfo.xcprivacy`. Review the file timestamp and boot-time reasons against the
  shipping code. Complete [App Privacy](https://developer.apple.com/app-store/app-privacy-details/)
  for the app and its service providers. Inventory RPC and relayer requests, optional encrypted
  backups, public transactions and identifiers. Distinguish data processed solely on the
  device from data transmitted or retained elsewhere. Check retention and deletion obligations
  for remote copies separately from [local account deletion](https://developer.apple.com/help/app-review/guideline-reference/5-1-1-account-deletion/).
- [ ] Obtain an [export compliance determination](https://developer.apple.com/help/app-store-connect/manage-app-information/overview-of-export-compliance/)
  for the wallet, account transfer, encryption and proof libraries. Supply the applicable
  declarations or documents. Do not assume an exemption.

## Build and inspect

From `apps/native`, build the **unsigned** iPhone and iPad bundle for Sepolia with

```sh
npm run build:release:ios:sepolia
```

This selects the pinned Sepolia deployment and requires a clean release checkout.
It rejects local forks, preview deployments, simulators and smoke-test executables.
The package check compares the app build record to the identifier embedded in the
executable and the entry page in
`apps/web/dist-app`. It verifies the wallet inputs against Git and checks the package
metadata, deployment targets, permission translations and privacy manifest.

The following commands build the wallet with Ethereum, Base and Sepolia. Check that the first launch selects Sepolia, that both mainnets are selectable and that the app remembers the last selection after relaunch.

```sh
npm run build:release:ios
npm run build:release:mac
```

The Mac task above builds for the current processor. For a universal inspection bundle
on Apple silicon, add the Intel Rust target and build both versions together. The package
check verifies the platform, minimum OS and bundled UI for each processor.

```sh
rustup target add x86_64-apple-darwin
npm run build:release:ui
npx tauri build --bundles app --target universal-apple-darwin --no-sign -- --locked
npm run check:apple -- --release target/universal-apple-darwin/release/bundle/macos/SEAL.app
```

### App Store Connect export

Use the approved team and distribution signing setup in a clean checkout of the release
commit. In [App Store Connect](https://developer.apple.com/help/app-store-connect/create-an-app-record/add-a-new-app/),
select the organization, open Apps and create or select the iOS record for
`com.polyloglabs.seal`. Use the same bundle ID and team in Xcode. Development
installations use their own bundle ID ending in `.dev` and keep separate account storage.

The following Sepolia command builds and checks the unsigned production device bundle
first, then runs [Tauri’s iOS build](https://v2.tauri.app/distribute/app-store/) with the
`app-store-connect` export method. Xcode may update provisioning when signing. The export
stays local and preserves the reviewed build number. The development task `npm run build:ios`
uses Sepolia and a debugging export.

```sh
npm run build:app-store:ios:sepolia
```

Keep `apps/web/dist-app` from this build. Set `IPA` to the path that Tauri printed and
check the signed app inside that export before uploading it.

```sh
npm run check:apple -- --signed --sepolia "$IPA"
```

For the combined wallet use `npm run build:app-store:ios` and omit `--sepolia` from the
signed package check. In Xcode Organizer validate the matching archive, then choose
Distribute App → App Store Connect → Upload. An authorized team member can use
[cloud-managed distribution signing](https://developer.apple.com/help/account/certificates/cloud-managed-certificates/).
After processing, answer the encryption questions and add the build to an
[internal TestFlight group](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/).
Select the verified build on the iOS version page for review.

For Mac, an App Store or TestFlight upload needs an Apple Distribution certificate, a Mac
Installer Distribution certificate and a Mac App Store profile for `com.polyloglabs.seal`.
Install both certificates in a keychain, then build, sign, check and package the app.

```sh
export MAC_APP_IDENTITY="Apple Distribution: …"
export MAC_INSTALLER_IDENTITY="3rd Party Mac Developer Installer: …"
export MAC_PROVISION_PROFILE=/private/path/SEAL.provisionprofile
npm run build:app-store:mac:sepolia
```

This writes `target/mac-app-store/SEAL.pkg` and uploads nothing. For the combined wallet use
`npm run build:app-store:mac`. The signed checks verify code signing, the application
identifier, App Sandbox with the rights the app uses, and debug entitlements. Verify the
actual team, device support and distribution channel separately.

- [ ] Validate the exported iOS archive in Xcode and install the distribution candidate
  through TestFlight. Test upgrading an existing test installation and a clean install.
- [ ] On macOS, verify the signed application identifier, Touch ID enrollment and camera
  entitlement. For direct distribution, sign with Developer ID and hardened runtime, notarize,
  staple and verify a fresh download with Gatekeeper. Both channels run in App Sandbox. In the
  signed app, save a recovery file over an existing one, open a payment file from Finder and
  share a payment. Check the supported Mac architecture and the update path before distribution.

## Hands-on checks

Use dedicated test devices and throwaway accounts. Keep recovery words, keys and
production user data out of screenshots, logs, review notes and support messages.

- [ ] Exercise the compact and large iPhone layouts, iPad, light and dark appearance, text
  size, VoiceOver, keyboard, rotation, reduced motion and return from background. On Mac
  test the smallest window, full screen, keyboard focus, menu commands and cancel/replace
  in the Save panel.
- [ ] Confirm a fresh install can start without granting permissions. On iPhone, enter and confirm
  a six-digit PIN with a leading zero. Check PIN-only setup and optional Face ID or Touch ID.
  Cancel Face ID on relaunch. Confirm only the PIN pad and **Restore account** appear for a
  single PIN account. Open recovery, go Back and retry Face ID. Lock from Settings and wait
  for inactivity lock on Transfers. Check that neither reveals the wallet or tabs. Enter the
  PIN and confirm the correct page returns. Check retry delays after
  three wrong PINs across relaunch, inactivity lock, device lock and changed biometric enrollment.
  Verify no sensitive snapshot in the iOS app switcher.
- [ ] Open every page in More. Check the previous page stays hidden during each switch.
  Disconnect before a first sync, check the connection hint, reconnect and refresh the balance.
- [ ] Upgrade a test account in place. Verify the existing unlock, add a PIN in Settings,
  rotate it and reject the old PIN. Restore from an independently saved recovery PDF and set a
  new PIN. Check the address, wallet and history. On Mac check password setup and Touch ID.
- [ ] Check camera denial and retry, address scan and transfer between two devices. Verify
  the code on both screens. Test recovery export and cancellation, dropped connections,
  consent before automatic backup, turning it off, restore and clearing account data.
- [ ] Verify amount, recipient, network, fees and allowances before approval. Cancel and lock
  during review. Test incoming payments, deposits, swaps, withdrawals and proof-of-funds
  exports against approved test services. Check offline, slow and unavailable services.
- [ ] Repeat the [automated tests](README.md#regression-tests) and check memory use, thermal
  behavior, launch time and proof completion on the oldest and newest supported devices.

## Suggested reviewer walkthrough

Adapt these steps to the final submission. Provide an authorized, fully functional review
path with reachable services for funded flows under 2.1. These steps cover the bundled
demo and local functions. No personal funds or existing recovery words should be required.
If legal or security obligations prevent providing a review account, obtain Apple's
approval before relying on demo mode in its place. Confirm that reviewers can exercise
every feature. A sandbox balance alone cannot demonstrate a Sepolia transaction.

1. On first launch choose **Try sandbox mode**.
   From an existing account choose **Settings → Try sandbox**. Use the eye button to hide
   or reveal simulated balances. Open **Transfers** and claim the example payment. From
   **Overview**, tap the network name. The checkmark identifies the active network.
   On iPhone choose **Back** to leave it unchanged, then reopen **Network** and select
   **Sepolia**. Demo funds stay in the sandbox. Use only Sepolia test tokens on this network.
2. Choose **Create account** to create a disposable account. On iPhone set a six-digit PIN and optionally enable biometrics. On Mac choose a
   password if biometric unlock is unavailable. Keep your recovery words private.
3. Open **Transfers → Receive** to see the account address and QR. Use the approved
   test-token instructions supplied in the private review notes. Send a test payment
   to the review recipient and verify it in **Activity**.
   On iPhone tap the gear on Overview or **More → Settings** to reach the account,
   backup and privacy controls. **Language → Automatic** follows the device language.
   Tap **Back** to return to Overview. On Mac use the sidebar or ⌘,.
4. Open **Settings → Advanced → Run proof benchmark**. This computes sample proofs
   locally without funds. Export the results through the system share sheet or Save panel.
5. Choose **Lock** in Settings. On iPhone, **Restore account** opens recovery. Go Back and
   enter the PIN. Relaunch to try Face ID if enabled. Check **Settings → Clear account data**
   for removal on this device. Confirm only for the disposable account.

For 4.2, describe the bundled client, local native proving, device-protected unlock, QR
account transfer and native export workflow. Provide accurate device screenshots, an
accessible support contact, review instructions for the remaining flows and any required
authorization documents. Remove internal checklists and placeholders before submission.
