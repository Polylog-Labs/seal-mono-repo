# SEAL for iPhone and iPad

Draft English listing for App Store Connect. Confirm the name is available, the approved
territories support the features below and the screenshots match the release build.
Use the [release checklist and reviewer walkthrough](APP_REVIEW.md) before submission.

## App information

| Field | Draft |
| --- | --- |
| Name | SEAL – Private Wallet |
| Subtitle | Send, receive and swap |
| Primary category | Finance |
| Bundle ID | `app.sealpool.wallet` |
| Keywords | ethereum,crypto,self-custody,payments,transfers,qr,backup,privacy,assets,activity |
| Privacy policy | https://sealpool.app/privacy |
| Support URL | https://sealpool.app/support |

The support page is a proposed route. Add a monitored support email, phone number or
other approved [contact information](https://developer.apple.com/help/app-store-connect/reference/app-information/platform-version-information/).
Verify the [published page](https://sealpool.app/support) from Settings → About SEAL →
App support before entering its URL.
The current [terms](https://sealpool.app/tos) describe the test release. Get the public
terms and privacy disclosures reviewed for the production service.

## Promotional text

Explore SEAL with a sample balance. Try a transfer, review a swap and follow your activity in the built-in sandbox before setting up a wallet.

## Description

SEAL is a self-custody wallet for Ethereum. Send and receive shielded payments, review swaps and keep track of activity on your iPhone or iPad.

Try it first

Choose Try sandbox mode to explore with example funds. Practice sending a payment and see how it appears in Activity. Sandbox balances are simulated and have no monetary value.

Manage your wallet

- Check balances and recent activity in one place. Tap the eye to hide amounts.
- Share your receiving address or QR code. Review the recipient, amount and fees before sending.
- Compare the assets in a swap and check the details before you confirm.
- Set a six-digit PIN. On supported devices you can also use Face ID or Touch ID.

Keep your recovery information safe

Save your recovery information privately when you set up your wallet. If you lose your device or forget your PIN, choose Restore account. SEAL cannot reset a PIN or replace lost recovery words for you.

## Screenshots

Use fresh simulators with no saved accounts. Capture the app in portrait in the built-in
sandbox. The test records Overview, Swap, Transfers and Activity as PNG attachments in
the Xcode test report. The examples contain no real account data.

From `apps/native`, set the two variables to the simulator UDIDs. Use an iPhone with a
6.9-inch display and a 13-inch iPad. In each simulator, turn on Settings →
Accessibility → Motion → Reduce Motion to keep the balance digits still. Run one
at a time. The swap example requests a quote in the sandbox and stops before review.

```sh
npm run build:ui
sh scripts/build-ios.sh screenshots "$IPHONE_UDID"
sh scripts/build-ios.sh screenshots "$IPAD_UDID"
```

Open the two reports in `target/xcode-iphonesimulator/Logs/Test`. Export only the four
named screenshots from each run. Check the [accepted sizes](https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/),
readability and sandbox labels. The commands above use the development app. Before
upload, compare each screen with the approved build and recapture any that differ.
Keep diagnostics, recovery screens and build products out of the listing.
