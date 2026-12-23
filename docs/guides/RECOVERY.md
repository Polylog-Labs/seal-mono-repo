# Backup & Recovery

Your SEAL account is 24 recovery words. Every key of the account comes from them. There is no email, no sign-in and no reset, and nobody can recover the account for you, including the SEAL team: we never receive your words.

## What you must keep

- **Your recovery file.** It is a PDF you download with the account name and date in its filename, with your 24 words, what they are and how to restore. **Anyone with this file or these words controls your funds.** Keep it offline: once SEAL has checked it, print it (or copy it to a USB drive kept somewhere safe), then delete the download and empty the trash. Never upload it, email it, photograph it, paste it into a website or chat, or type the words anywhere but SEAL.

- **A current encrypted backup or account file.** Your words restore your keys and onchain history. [Incoming payments and some other activity](#what-comes-back-from-the-words) can also require records from your backup or a payment delivery message.

The PDF is static: it holds no script, image, link or embedded font, so opening it never contacts anything. It also carries the words as an attached text file, which is what SEAL reads when you drop the PDF in. A copy you print to PDF again, or scan, loses that attachment: restore from the file SEAL saved, or type the words.

## Set up your account

1. Choose **Get started** next to **Open an account**, or **Create a new account** if you already have one.
2. Choose how to unlock this browser’s copy.
   - **On supported phones**, choose **Continue with Face ID** or **Continue with a passkey**. Confirm the phone’s prompts. SEAL verifies the passkey before saving the account. If you cancel, you can retry or choose **Use device password**.
   - **On any device**, you can set a **device password**. Make it hard to guess. Anyone who copies this browser’s data can try passwords offline. **Suggest a passphrase** offers five random words.
3. Your account is ready. Choose **Do this later** to explore, or **Save recovery file** to download the PDF. It includes the [backup relayers configured on this device](BACKUP.md#restore-on-a-new-device). On iPhone, look in **Files → Downloads**. If you can't find the file, choose **Download again**.
4. Open the latest PDF. Enter the six digits at the top right under **Setup code**. The code confirms which PDF you opened. It cannot restore your account. If you have an older file, choose **No code? Choose a recovery file** and select it or enter your 24 words. All three checks run on this device.

Save the file before receiving money. If you skipped the check, SEAL reminds you when you share an address and displays a warning when funds arrive. The app asks you to finish the check before your first deposit. You can also choose **Settings → Account and backup → Recovery file**.

## What comes back from the words

The blockchain itself holds a small encrypted note (a hint) with every action you make. Only your words open it. From the words alone, SEAL reads the pool's public history and rebuilds:

- every deposit, including sponsored ones;
- the change and outputs of every action you made: withdrawals, transfers, direct payments, splits, swaps, conversions, intent fills;
- notes the app received in most private quote trades (see below for the others);
- payment links you sent that nobody claimed.

Some things come only from your encrypted backup (see [Automatic Backup](BACKUP.md)), or for payments from their delivery messages, because the chain doesn't hold them in a form your words can open:

- payments other people sent you;
- notes from some private quote trades: those made with earlier versions of the app, and those where you had already asked for several quotes with the same balance (a maker's or the command-line wallet's come from its own database or account export);
- taking back a transfer you sent to someone else, before they claim it;
- open orders and proofs that never reached the chain.

Your backup is encrypted with your words and kept up to date automatically, so a restore normally brings back everything.

A direct payment someone sent you is final. Your recovery words can't rebuild it on their own: it comes back from your backup, your account file, its encrypted message on a relayer, or the sender's payment file. See [Making sure a payment arrives](SEND.md#making-sure-a-payment-arrives).

## Restore on a new device

1. Choose **Open account**, then **Restore with recovery words**. If an account is already open, choose **Settings → Account and backup → Restore**.
2. Drop in your recovery file, or choose **Type the words instead** and type the 24 words in order. They are read on this device only.
3. SEAL looks for your encrypted backup on the relayers: the words name the place it is kept, and only the words open it. Every copy found is merged.
4. Choose a device password for this browser and choose **Restore account**. You can also add an account file you downloaded (**Add an account file too**).
5. SEAL then reads the chain from your words and brings back everything it records for you. This can take a minute.

SEAL works with any Ethereum RPC. A current account file or backup needs only recent blocks. To restore from your recovery words alone, without your account file or a relayer, use an RPC that keeps the full event history since SEAL launched: add it under **Settings → RPC connection**.

If this browser already has the same account, everything is merged with the copy here. Restoring never removes notes; a copy that is older than the chain is brought up to date by the chain itself.

For a transfer between devices, you can [add a separate transport password with the CLI](AGENT_CLI.md#transfer-your-account-file). Remove that password with `seal account decrypt` before adding the account file in the browser. You still need the original words.

## Backup reminders

The notification bell in the header shows a dot when a reminder is due: **Save your recovery file** until it is saved and checked, and **New activity since your backup** when automatic backup is off and the account changed since your last file. A reminder never blocks an action, except that deposits wait for a checked recovery file.

## Forgot your device password

Choose **Forgot it? Use your recovery words** on the unlock screen and restore with your recovery file. You set a new device password at the end. Nothing else changes.

## Unlock day to day

Unlock with the device password or [passkey](#unlock-with-face-id-or-a-passkey) you chose. Either one opens only this browser's copy. Your balance shows at once, from what the account last saved, and updates when the sync with the chain finishes.

The account locks:

- after a time without activity in any SEAL tab: 5, 15, 20, 30 or 60 minutes, chosen in **Settings → Account and backup → Auto-lock** (20 minutes by default). Moving the pointer, scrolling, typing, touching the screen or switching to a SEAL tab all count as activity. Once that time has passed with none, the account stays locked even when you come back;
- about 30 seconds after you close the last SEAL tab, and at once when you quit the browser;
- when a new version of SEAL loads, even in a tab that reloads by itself;
- when you choose **Lock** in **Settings → Account and backup**: every SEAL tab locks at once.

The app waits for an action in progress or a save to finish before it locks. Until then, reloading the page, opening SEAL in another tab or following a link back to it keeps the account open: no password. That works without storing your password, your words or the unlocked key: the key stays in the memory of your open SEAL tabs and of a small background helper of this site, and nothing that opens the account is written to disk. Where the browser doesn't allow that helper (some private modes) or it can't hold the key (some Safari versions), reloading the only SEAL tab asks for the password.

An account is open in one tab at a time. In another tab the app says **Account open in another tab**; choose **Open in this tab** to move it there, and the first tab says the account is open elsewhere. While the first tab is saving or submitting, it refuses: finish there first. A tab the browser froze in the background, as phones do, can't answer, so this tab takes the account over, and the frozen tab stops saving when it wakes. If the account has locked meanwhile, it asks for the device password first.

## Unlock with Face ID or a passkey

If you created the account with a passkey alone, there is no SEAL password to enter. Your device controls how you confirm the prompt. If you lose access to the passkey, restore with the PDF or your 24 words and set a device password. Save your recovery file even if the passkey syncs to other devices.

If you have a device password, you can also enable a passkey after setup or in **Settings → Account and backup**. Your password continues to work.

- **What it protects.** The passkey opens this browser's copy of the account, and only that. It works only on this site's address, and it never holds or replaces your 24 recovery words: they stay encrypted in this browser as before. Anyone who can pass your device's Face ID or screen lock can open the copy, so use it only on a device you alone unlock.
- **What syncs.** Your phone or computer may sync the passkey to your other devices (iCloud Keychain, Google Password Manager, a password manager). The account doesn't sync with it: on another device the passkey opens nothing until you restore the account there with your recovery words.
- **The real backup.** Your recovery file and the 24 words. A passkey you lose, or a browser that loses its data, never costs you the account if you still have them.
- **Turn off** is available only when a password can still open the account. Changing the device password keeps it working. **Set up again** replaces the passkey, for example after you deleted it from your keychain.

It needs a browser and device that can derive an encryption key from a passkey (the WebAuthn PRF extension): recent Chrome, Edge and Safari, and on iPhone and iPad iOS 18 or later, in Safari or in SEAL added to the Home Screen. Where that is missing, Settings doesn't show it. After unlocking with a passkey, switching to another account on this device asks for the device password once.

## Several accounts

One device can keep several SEAL accounts. Each one has its own 24 recovery words and its own account file, and nothing links them on chain. Accounts that share a device password can switch after one unlock. An account created with only a passkey requires its own passkey.

- **Add one.** On the Overview, choose the account name above your balance, then **Create a new account** (new recovery words and a separate recovery file) or **Add an existing account** (restore one with its recovery words).
- **Switch.** Choose another account in the same list and unlock it if prompted. The account open before locks in this tab and its key is dropped: a tab shows one account at a time. If the open account is still sending something or saving, the switch waits until it finishes.
- **Rename.** Choose **⋮ → Rename**. A name is up to 40 characters. It is kept on this device and in the account's file, and never changes a key or an address.
- **Back up.** Each account has its own recovery file and account file. **⋮ → Download account file** saves the open account's file; to save another account's file, open that account first.
- **Remove from this device.** **⋮ → Remove from this device** deletes that account's copy in this browser and leaves the others. Its funds stay in the pool, and its recovery words or recovery file bring it back on any device.
- **Pay yourself.** In **Transfers → Send**, **Your accounts** lists your other accounts on this device. A payment to one is an ordinary private transfer.

Each account's picture is drawn from its SEAL address, the one **Transfers → Receive** shows, so you can tell the accounts apart at a glance. To show it while the account is locked, the device keeps that address beside the account. An address is meant to be shared, and it never leaves the device.

## Supported browsers

SEAL works in current desktop browsers (Chrome, Brave, Firefox, Edge, Safari), in browsers on Android, and on iPhone and iPad. The prover uses WebAssembly SIMD, so it needs Chrome or Edge 91, Firefox 89, or Safari 16.4 (iOS and iPadOS 16.4) or later.

Safari, and every browser on iPhone and iPad (they all run Safari's engine), can delete a site's data after 7 days without a visit. In a browser tab there, the app shows a short notice and reminds you to download a fresh account file after each payment. To avoid the 7-day limit, add SEAL to your Home Screen (in Safari: **Share → Add to Home Screen**; on a Mac: **File → Add to Dock**) and open it from there. The Home Screen app keeps its own storage, separate from the browser tab: restore your account in it once with your recovery file. The unlock screen's **Restore from recovery file** opens the phone's file picker at once, and the restore step takes your account file too.

After an account is created, unlocked or restored, SEAL asks the browser to keep its storage. A browser may refuse: your recovery file and account file still restore everything.

## Mirrors, Tor and IPFS

Your words work on any copy of the app: the main site, a Tor or IPFS mirror, or a copy you run yourself. Browser storage is tied to the site address, so an account saved at one address does not appear at another. On a mirror, choose **Restore with recovery words**. See [Tor and IPFS Mirrors](../operations/MIRRORS.md).

## Without the app

With no copy of the app at all, the `seal` command-line wallet rebuilds your account from your words and the chain and withdraws available funds to an address you choose, paying gas from your own Ethereum key. The exit reports shares that still need liquidity or are worth less than one base unit of the token. The words and the chain alone don't bring back payments others sent you, so import your account file too. See [Leave without the app](CROPS.md#leave-without-the-app).

If one position’s quote, consolidation or withdrawal reverts, the exit lists its shares under
`remaining` and continues with other positions. Retry those shares when the vault or token allows
the operation. If the RPC loses track of a submitted transaction, the exit stops. Check that
transaction’s receipt and sync the account before retrying.

## Before you send or withdraw

The review checks the recipient. It warns, and asks you to confirm you checked the whole address, when:

- it is your first payment to that SEAL address, or your first withdrawal to that address;
- the address starts and ends like one you used before but is different (a common scam: a tiny payment from a lookalike address, hoping you copy it);
- a withdrawal goes to a contract rather than a wallet.

## Pending actions

Every action is saved on this device, and in your backup, before its proof leaves. A pending action says what it waits for: the relayer, the network, or you. You can **retry** it (send the same proof again), **re-route** it to another relayer, or **cancel** it. An action past its deadline can never run: its funds are free again on their own, measured by the chain's clock, never this device's. A lost response is not proof of failure: the app checks the chain after a reconnect, a restart or a restore.

## Interrupted or missing payments

A lost response is not proof of failure. The pending action keeps its saved proof and checks the chain after a reconnect; see [Pending actions](#pending-actions). A transaction may still confirm after a connection failure, so don't send the money again before the action says it expired or was replaced.

For a missing incoming payment, ask the sender for the encrypted transfer file or text and import it in Receive. The matching onchain payment must exist. Claim and reclaim timing is covered in [Send & Receive](SEND.md#pending-payments-and-reclaiming).

## Clear account state and data

To remove your accounts from this browser, choose **Settings → Clear account state and data → Clear account data**. Without your recovery file, clearing this data can lose the account for good. Your funds stay in the pool; restore with your words on any device.

Clearing deletes everything SEAL saved in this browser: the accounts, unlock sessions, backup records, unopened claim and payment links, the remembered wallet and cached prices. Only your settings stay: language, theme, sounds, price source, RPC and relayer choices, auto-lock and order timeout. Removing a single account from the switcher deletes everything saved for that account, including the wallets it withdrew to, and leaves the other accounts alone.

## Device safety

Anyone who can unlock the account on your device can use its keys. Lock it before you leave the device. Locking protects the copy saved in the browser; it does not protect an unlocked account from a compromised device, browser extension or app build.

Technical details: [Keys, note secrets and on-chain hints](../protocol/KEYS.md), [Account Client](../protocol/ACCOUNT_CLIENT.md) and [State & Notes](../protocol/STATE_NOTES.md).
