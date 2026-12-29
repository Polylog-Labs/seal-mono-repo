# Backup & Recovery

Your SEAL account is 24 recovery words. Every key of the account comes from them. There is no email, no sign-in and no reset, and nobody can recover the account for you, including the SEAL team: we never receive your words.

## What you must keep

- **Your 24 recovery words.** Choose one way to keep them. Write them on paper in order or save the recovery PDF offline. Both contain the same words. **Anyone with either copy controls your funds.** Keep it somewhere only you can reach. Never share it, photograph it, email it or upload it.

- **A current encrypted backup or account file.** Your words restore your keys and onchain history. [Incoming payments and some other activity](#what-comes-back-from-the-words) can also require records from your backup or a payment delivery message.

The PDF is static: it holds no script, image, link or embedded font, so opening it never contacts anything. It also carries the words as an attached text file, which is what SEAL reads when you drop the PDF in. A copy you print to PDF again, or scan, loses that attachment: restore from the file SEAL saved, or type the words.

## Set up your account

1. Choose **Create account**. If this device already holds an account, choose **Create a new account** in the account menu. To explore with demo funds, choose **Try sandbox mode**.
2. Choose **one way to unlock this device**.
   - **Browser** — On supported computers and phones, choose a passkey or a device password. SEAL verifies a new passkey before saving the account. If you cancel, you can retry or choose **Use a password instead**. A password works even where passkeys are unavailable. Choose a strong one just for SEAL. **Suggest a passphrase** offers five random words.
   - **Mac app** — Choose Touch ID if offered, or use a SEAL password.
   - **iPhone app** — Set and confirm a six-digit PIN. You can also enable Face ID or Touch ID on the PIN screen.
3. The account is ready. Back up the words before receiving money, or choose **Do this later** to explore. Your unlock method works on this device. The words restore the account on a new one.

### Choose one backup method

- **Paper** — Choose **Show my recovery words** in private. Write down all 24 words in order, with their numbers. Choose **I’ve written them down**. The words disappear. Enter the three numbered words from your copy and choose **Check words**. This works without downloading a file.
- **PDF** — Choose **Save recovery file (PDF)**. In a browser, open the latest PDF and enter the six digits under **Setup code**. This code checks that you opened the file. Only the words can restore your keys. You can also choose **No code? Choose a recovery file** and select the original PDF or enter all 24 words. Print the PDF or move it to an offline drive, then remove any unprotected downloads. The PDF lists the [backup relayers configured on this device](BACKUP.md#restore-on-a-new-device).

Checks run on this device. Return to **Settings → Account and backup → Recovery words** to view or save the words again.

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

## One account on several networks

You can use the same 24 words and encrypted account file on Ethereum, Base and Sepolia. The file includes records for every network saved in that copy of the app. Each balance and pending transaction belongs to one network, even when two pools have the same address. Switching networks does not transfer funds.

After using another network, download a fresh account file from **Settings → Account and backup**. If you used separate browsers or apps, keep the latest file from each. Restore each file in turn with the same words to merge their records. Check the selected network before treating a zero balance as missing funds.

## Restore on a new device

1. On the welcome screen, choose **Restore account**. If an account is already open, choose **Settings → Account and backup → Restore**.
2. Drop in your recovery file, or choose **Type the words instead** and type the 24 words in order. They are read on this device only.
3. SEAL looks for your encrypted backup on the relayers: the words name the place it is kept, and only the words open it. Every copy found is merged. Each network has its own relayers: the first time you open the account on another network afterwards, SEAL asks that network's relayers too.
4. If you have an encrypted account file, choose **Add an account file too**. In a browser or on Mac, use the device password or set one and choose **Restore account**. In the iPhone app, set and confirm your PIN.
5. SEAL then reads the chain from your words and brings back everything it records for you. This can take a minute.

SEAL works with any Ethereum RPC. A current account file or backup needs only recent blocks. To restore from your recovery words alone, without your account file or a relayer, use an RPC that keeps the full event history since SEAL launched: add it under **Settings → RPC connection**.

If this browser already has the same account, everything is merged with the copy here. Restoring never removes notes; a copy that is older than the chain is brought up to date by the chain itself.

For a transfer between devices, you can [add a separate transport password with the CLI](AGENT_CLI.md#transfer-your-account-file). Remove that password with `seal account decrypt` before adding the account file in the browser. You still need the original words.

## Backup reminders

One amber reminder follows you across pages until you back up your words. Choose **Save and check** on the web or **Back up** in the app. If money arrives first, the button is highlighted and the reminder becomes an alert. On the web, the first deposit and the deposit address wait for a successful check. In the app, the reminder also clears when you save the PDF or copy the words. Cancelling a file export keeps the reminder in place.

The notification bell still tracks **New activity since your backup** when automatic backup is off and the account has changed since your last account file.

## Forgot your device password

Choose **Forgot it? Use your recovery words** on the unlock screen and restore with your 24 words or recovery PDF. You set a new device password at the end. Nothing else changes.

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

If you created the account with a passkey alone, there is no SEAL password to enter. Your device controls how you confirm the prompt. If you lose access to the passkey, restore with the PDF or your 24 words and set a device password. Back up your words even if the passkey syncs to other devices.

If you have a device password, you can also enable a passkey in **Settings → Account and backup**. Your password continues to work.

- **What it protects.** The passkey opens this browser's copy of the account, and only that. It works only on this site's address, and it never holds or replaces your 24 recovery words: they stay encrypted in this browser as before. Anyone who can pass your device's Face ID or screen lock can open the copy, so use it only on a device you alone unlock.
- **What syncs.** Your phone or computer may sync the passkey to your other devices (iCloud Keychain, Google Password Manager, a password manager). The account doesn't sync with it: on another device the passkey opens nothing until you restore the account there with your recovery words.
- **Account recovery.** Keep the 24 words on paper or in the recovery PDF. A passkey you lose, or a browser that loses its data, never costs you the account if you still have them.
- **Turn off** is available only when a password can still open the account. Changing the device password keeps it working. **Set up again** replaces the passkey, for example after you deleted it from your keychain.

It needs a browser and device that can derive an encryption key from a passkey (the WebAuthn PRF extension): recent Chrome, Edge and Safari, and on iPhone and iPad iOS 18 or later, in Safari or in SEAL added to the Home Screen. Where that is missing, Settings doesn't show it. After unlocking with a passkey, switching to another account on this device asks for the device password once.

## Several accounts

One device can keep several SEAL accounts. Each one has its own 24 recovery words and its own account file, and nothing links them on chain. Accounts that share a device password can switch after one unlock. An account created with only a passkey requires its own passkey.

- **Add one.** On the Overview, choose the account name above your balance, then **Create a new account** (new recovery words and a separate backup) or **Add an existing account** (restore one with its recovery words).
- **Switch.** Choose another account in the same list and unlock it if prompted. The account open before locks in this tab and its key is dropped: a tab shows one account at a time. If the open account is still sending something or saving, the switch waits until it finishes.
- **Rename.** Choose **⋮ → Rename**. A name is up to 40 characters. It is kept on this device and in the account's file, and never changes a key or an address.
- **Back up.** Keep each account’s 24 words separately. **⋮ → Download account file** saves an encrypted copy of the open account’s records. Open another account to save its file.
- **Remove from this device.** **⋮ → Remove from this device** deletes that account's copy in this browser and leaves the others. Its funds stay in the pool, and its recovery words or recovery file bring it back on any device.
- **Pay yourself.** In **Transfers → Send**, **Your accounts** lists your other accounts on this device. A payment to one is an ordinary private transfer.

Each account's picture is drawn from its SEAL address, the one **Transfers → Receive** shows, so you can tell the accounts apart at a glance. To show it while the account is locked, the device keeps that address beside the account. An address is meant to be shared, and it never leaves the device.

## Supported browsers

SEAL works in current desktop browsers (Chrome, Brave, Firefox, Edge, Safari), in browsers on Android, and on iPhone and iPad. The prover uses WebAssembly SIMD, so it needs Chrome or Edge 91, Firefox 89, or Safari 16.4 (iOS and iPadOS 16.4) or later.

Safari, and every browser on iPhone and iPad (they all run Safari's engine), can delete a site's data after 7 days without a visit. In a browser tab there, the app shows a short notice and reminds you to download a fresh account file after each payment. To avoid the 7-day limit, add SEAL to your Home Screen (in Safari: **Share → Add to Home Screen**; on a Mac: **File → Add to Dock**) and open it from there. The Home Screen app keeps its own storage, separate from the browser tab: restore your account in it once with your 24 words or recovery PDF. The unlock screen's **Restore from recovery file** opens the phone's file picker at once, and the restore step takes your account file too.

After an account is created, unlocked or restored, SEAL asks the browser to keep its storage. If it refuses, keep your 24 words and a current encrypted account file so you can restore your account.

## Mirrors, Tor and IPFS

Your words work on any copy of the app: the main site, a Tor or IPFS mirror, or a copy you run yourself. Browser storage is tied to the site address, so an account saved at one address does not appear at another. On a mirror, choose **Restore with recovery words**. See [Tor and IPFS Mirrors](../operations/MIRRORS.md).

## Without the app

With no copy of the app at all, the `seal` command-line wallet rebuilds your account from your words and the chain and withdraws available funds to an address you choose, paying gas from your own Ethereum key. It withdraws each position first, then claims the payments you received, one at a time, and withdraws them too. The exit reports shares that still need liquidity or are worth less than one base unit of the token, and leaves a received payment in ETH that is worth less than the gas to claim it. The words and the chain alone don't bring back payments others sent you, so import your account file too. See [Leave without the app](CROPS.md#leave-without-the-app).

If one position’s quote, consolidation or withdrawal reverts, or one payment’s claim reverts, the
exit lists its shares under `remaining` with the reason and continues with the others. Retry those
shares when the vault or token allows the operation. If the RPC loses track of a submitted
transaction, the exit stops. Check that transaction’s receipt and sync the account before retrying.
If a command says a leaf is missing from the saved logs, the wallet file was saved from an RPC that
was behind: `seal sync --rescan` reads every log again.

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

To remove your accounts from this browser, choose **Settings → Clear account state and data → Clear account data**. Before clearing data, make sure you have each account’s 24 words on paper or in the PDF and a current backup of its records. Your funds stay in the pool. You need the words to restore access.

Clearing deletes everything SEAL saved in this browser: the accounts, unlock sessions, backup records, unopened claim and payment links, the remembered wallet and cached prices. Only your settings stay: language, theme, sounds, price source, RPC and relayer choices, auto-lock and order timeout. Removing a single account from the switcher deletes everything saved for that account, including the wallets it withdrew to, and leaves the other accounts alone.

## Device safety

Anyone who can unlock the account on your device can use its keys. Lock it before you leave the device. Locking protects the copy saved in the browser; it does not protect an unlocked account from a compromised device, browser extension or app build.

Technical details: [Keys, note secrets and on-chain hints](../protocol/KEYS.md), [Account Client](../protocol/ACCOUNT_CLIENT.md) and [State & Notes](../protocol/STATE_NOTES.md).
