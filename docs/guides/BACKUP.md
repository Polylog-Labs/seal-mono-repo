# Automatic Backup

SEAL tries to save an encrypted copy of your account with the available relayers every 6 to 24 hours while the app is open, and soon after it first sees a payment to you. On a desktop browser you can also have it save the account file to a folder you choose.

Every copy is encrypted with a key from your 24 recovery words. Nobody can read it without them, including the relayers that store it and the SEAL team.

## On by default

Automatic backup is on for every account from the start. **Settings → Account and backup → Automatic backup** shows when the last copy was saved.

Check the last successful save before changing devices. Multiple generations on one
relayer can all become unavailable together. If the relayer is full or offline, save
an encrypted file or folder copy somewhere you can reach without that relayer.
Keep the 24 recovery words separately.

**Back up now** makes a copy at once. **Turn off** stops new uploads from this device. Copies already on relayers stay there, still encrypted. **Turn on** starts them again.

Before each upload, SEAL checks the copy against the chain. A copy the chain shows is behind (the account was used on another device since) is never uploaded; the next sync brings it level first.

The first copy goes as soon as backup is on. If the app opens with a copy overdue, it goes within a few minutes.

## Save to a folder

On desktop Chrome and Edge, choose **Settings → Account and backup → Save to a folder → Choose folder**. A folder that your cloud drive syncs works well. The app saves a dated encrypted account file after each change. Its name includes the device identifier, so two devices sharing the folder keep separate histories. Choose the most recent file from each device when recovering. Older generations remain in the folder until you remove them. Your recovery words open each file.

After the browser restarts, it may ask again before the app can write to the folder. The bell then shows **Allow saving to your folder**.

## What is stored where

| Copy            | Where                                                                      | What it contains                                                                                         |
| --------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Recovery file   | Wherever you keep it, offline                                              | Your 24 recovery words. Anyone with them controls the account.                                           |
| Relayer backup  | The deployment's and your relayers, except those that carried your actions | Your account file, encrypted again and padded to 1 MiB. Up to three recent copies from this device per successful destination. |
| Folder copy     | The folder you chose on this computer                                      | Your account file, encrypted with a key from your words.                                                 |
| Downloaded file | Wherever you keep it                                                       | Your account file, encrypted with a key from your words.                                                 |
| This browser    | Browser storage for this site                                              | Your account, encrypted, locked by your device password. **Clear account data** removes it.              |

The account file holds your private balance records, contacts, transfers, history, pending actions and payment links.

## What a relayer learns

Every copy goes to a fresh slot whose ID only your words can produce, so two copies of your account look unrelated. Every copy is exactly 1 MiB, whatever your account holds. Each write is signed by a one-time key that only your words derive (hash-based, so it holds against a quantum computer too), so nobody can fill one of your slots first or change a copy. A relayer keeps no list of slots, no times and no order: nobody can ask it what changed recently. Older copies from this device are erased, and the erased slot keeps only a token that proves to you that it was erased.

What remains visible to a relayer that receives an upload: the network address it comes from and when it arrives. Uploads therefore follow a fixed random schedule, every 6 to 24 hours whether or not anything changed, so their timing says nothing about what you do. Two exceptions trade a little of that for safety:

- **Back up now** uploads at once, when you choose to.
- **A payment to you, first found** uploads within three minutes, after a random wait. Until then this device holds the only copy of what's needed to spend that payment. A relayer that watches the chain could match that upload with a payment it saw arrive.

Backups never go through a relayer that carried your recent actions (the deployment's own relayer, and any relayer this browser sent an action to) when another relayer keeps backups. A relayer that sees your actions doesn't also see your backup traffic. With a single relayer, it gets both. Relayers on one host can share a connection, so separate hosts give the strongest separation. Run SEAL over Tor ([mirrors](../operations/MIRRORS.md)) to hide your network address as well.

Erasing an old copy happens at the same moment as an upload, so a relayer that logs addresses can link those two slots, as it could by address alone. Nobody else can link them.

## Restore on a new device

Restore with your recovery words ([Backup & Recovery](RECOVERY.md#restore-on-a-new-device)). The words find the backup slots on configured relayers: a few dozen requests find the newest, even after years. Copies are found even when the relayers that held the older ones are gone: after a relayer joins or returns from a long outage, the next copy starts at a slot a restore always checks. A copy stored on it just before that is found only together with the older ones. Every copy found is merged (every note any copy holds, and the newest state of each), and then the chain fills in anything newer. Recovery depends on finding at least one usable copy or having an account file.

If you chose your own relayer in Settings, add it again on the new device before restoring. Check the **Backup relayers** section of your recovery PDF for the addresses configured when you saved it. The list includes candidates that may have no copy. Verify each address independently and remove the spaces around dots when entering it. Never give the file or your words to a relayer.

Save a new recovery PDF after changing your relayers. SEAL reads only the words from the PDF during restore. It never adds relayers from the file.

## Mirrors, Tor and IPFS

Backups come from your words, so they work on every copy of the app and every site address.

A relayer backup keeps your account as it is now, and as much of its recent history as fits, so it never outgrows its fixed size as the account ages. If your account on its own fills 70% of the 1 MiB a backup has, Settings says so next to **Automatic backup**: keep a folder copy or a downloaded file as well. An account too large for a backup is not uploaded, and Settings says so. See [Tor and IPFS Mirrors](../operations/MIRRORS.md).
