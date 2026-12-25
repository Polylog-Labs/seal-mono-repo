# Automatic Backup

SEAL tries to save an encrypted copy of your account with the available relayers every 6 to 24 hours while the app is open, and soon after it first sees a payment to you. On a desktop browser you can also have it save the account file to a folder you choose.

Every copy is encrypted with a key from your 24 recovery words. Nobody can read it without them, including the relayers that store it and the SEAL team.

## On by default

Automatic backup is on for every account from the start. **Settings → Account and backup → Automatic backup** shows when the last copy was saved.

Check the last successful save before changing devices. Settings warns you when
only one relayer confirmed the last upload from this device. Older records may
lack this information. Even two URLs can share a database or operator. Multiple generations on one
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
| Relayer backup  | Available backup relayers                                                  | Your account file, encrypted again and padded to 1 MiB. This device aims to keep its three latest copies on each relayer. |
| Folder copy     | The folder you chose on this computer                                      | Your account file, encrypted with a key from your words.                                                 |
| Downloaded file | Wherever you keep it                                                       | Your account file, encrypted with a key from your words.                                                 |
| This browser    | Browser storage for this site                                              | Your account, encrypted, locked by your device password. **Clear account data** removes it.              |

The account file holds your private balance records, contacts, transfers, history, pending actions and payment links.

## What a relayer learns

Each copy occupies a fresh slot and has the same padded size of 1 MiB. Your recovery words derive the slot ID and its one-time signing key. The backup protocol has no public account directory and does not include a timestamp in a copy. Each device counts successful uploads separately for each relayer. A missed upload on one relayer leaves its earlier copies in place, even when another accepts a new copy.

A relayer can observe the network address and timing of an upload. While the app is open it schedules backups at random intervals of 6 to 24 hours, even when nothing changes. Two events can prompt an earlier upload.

- **Back up now** uploads at once, when you choose to.
- **A payment to you, first found** uploads within three minutes, after a random wait. Until then this device holds the only copy of what's needed to spend that payment. A relayer that watches the chain could match that upload with a payment it saw arrive.

The wallet prefers backup relayers that have not handled your actions. When all configured relayers have served your actions, it uses the alternatives to the deployment’s relayer if available. With a single relayer, that operator sees both types of traffic. Different URLs can share one operator. See [mirrors](../operations/MIRRORS.md) for connection options.

After a successful upload the wallet can ask a relayer to erase older copies. A relayer may link those requests by address or timing. Erasure can take more than one attempt. A valid response does not prove that an operator destroyed all copies.

## Restore on a new device

Restore with your recovery words ([Backup & Recovery](RECOVERY.md#restore-on-a-new-device)). The words find the backup slots on configured relayers: a few dozen requests find the newest, even after years. Copies are found even when the relayers that held the older ones are gone: after a relayer joins or returns from a long outage, the next copy starts at a slot a restore always checks. A copy stored on it just before that is found only together with the older ones. Every copy found is merged (every note any copy holds, and the newest state of each), and then the chain fills in anything newer. A restore asks the relayers of the network it is made on. Each other network asks its own the first time the account opens on it afterwards, and merges what they hold. Recovery depends on finding at least one usable copy or having an account file.

If you chose your own relayer in Settings, add it again on the new device before restoring. Check the **Backup relayers** section of your recovery PDF for the addresses configured when you saved it. The list includes candidates that may have no copy. Verify each address independently and remove the spaces around dots when entering it. Never give the file or your words to a relayer.

Save a new recovery PDF after changing your relayers. SEAL reads only the words from the PDF during restore. It never adds relayers from the file.

## Mirrors, Tor and IPFS

Backups come from your words, so they work on every copy of the app and every site address.

A relayer backup keeps your account as it is now, and as much of its recent history as fits, so it never outgrows its fixed size as the account ages. If your account on its own fills 70% of the 1 MiB a backup has, Settings says so next to **Automatic backup**, and so does the notifications bell: keep a folder copy or a downloaded file as well. An account too large for a backup is not uploaded, and both say so. See [Tor and IPFS Mirrors](../operations/MIRRORS.md).
