import { readAccountStorage } from "../../src/account-storage";
import { createRootPhrase, vaultKeysFromPhrase } from "../../src/account-root";
import { createRoot } from "react-dom/client";
import { paymentRecipient } from "../../test-support/payment-recipient.ts";
import { Modal } from "../../src/components/Modal";
import { ContactBook } from "../../src/components/Contacts";
import { TransferReceipt } from "../../src/components/TransferReceipt";
import { upsertContact, removeContact, type Contact } from "../../src/contacts";
import { paymentAddress } from "../../src/files";
import { decryptVault, saveVault } from "../../src/storage";
import type { Session } from "../../src/types";
export async function mountAccountContacts() {
  // Panels open in the shell's side dock: hide only the page beside it.
  for (const part of document.querySelectorAll<HTMLElement>(
    ".app-shell .topbar, .app-shell main",
  ))
    part.style.display = "none";
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  const { keys } = await vaultKeysFromPhrase(createRootPhrase());
  const address = paymentAddress({
    ...(paymentRecipient()),
  });
  const session = {
    storageKey: "seal:contact-ui-test",
    locked: false,
    encryptionKey: await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    ),
    vault: {
      version: 1,
      keyFormat: 1,
      keys,
      notes: [],
      activity: [],
    },
  } as unknown as Session;
  let view = "receipt";
  const save = async (contacts: Contact[]) => {
    session.vault.contacts = contacts;
    await saveVault(session);
    render();
  };
  const onSave = async (address: string, name: string) =>
    save(upsertContact(session.vault.contacts, address, 31337, name));
  function render() {
    root.render(
      <Modal
        stable
        title={view === "receipt" ? "Transfer complete" : "Contacts"}
        close={() => root.unmount()}
      >
        <TransferReceipt
          receipt={{ recipient: address, amount: 123456789n, token: "USDC" }}
          chainId={31337}
          contacts={session.vault.contacts || []}
          onSave={onSave}
        />
        {view === "contacts" && (
          <ContactBook
            contacts={session.vault.contacts || []}
            chainId={31337}
            onSave={onSave}
            onRemove={(id) =>
              save(removeContact(session.vault.contacts || [], id))
            }
          />
        )}
      </Modal>,
    );
  }
  render();
  return {
    address,
    encrypted: async () => await readAccountStorage(session.storageKey),
    restore: async () => {
      session.vault = await decryptVault(
        (await readAccountStorage(session.storageKey))!,
        session.encryptionKey,
      );
      view = "contacts";
      render();
    },
  };
}
