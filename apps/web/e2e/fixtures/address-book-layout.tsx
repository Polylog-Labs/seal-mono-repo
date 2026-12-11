import { createRoot } from "react-dom/client";
import { useState } from "react";
import { paymentRecipient } from "../../test-support/payment-recipient.ts";
import { paymentAddress } from "../../src/files";
import { upsertContact, type Contact } from "../../src/contacts";
import { TransferAddressBook } from "../../src/components/transfers/TransferAddressBook";
import { CopyButton } from "../../src/components/CopyButton";
import "../../src/components/transfers/transfers.css";

/** An address book with named and unnamed rows, and a transfer row's status beside a copy button. */
export async function mountAddressBookLayout() {
  for (const part of document.querySelectorAll<HTMLElement>(
    ".app-shell .topbar, .app-shell main",
  ))
    part.style.display = "none";
  // The fifth is no one's yet: the one a test adds as a new contact.
  const addresses = await Promise.all(
    [0, 1, 2, 3, 4].map(async () =>
      paymentAddress(paymentRecipient()),
    ),
  );
  const element = document.createElement("div");
  element.style.cssText =
    "max-width: 1100px; margin: 24px auto; padding: 0 16px";
  document.body.append(element);
  function Page() {
    const [contacts, setContacts] = useState<Contact[]>(() =>
      upsertContact(
        upsertContact([], addresses[1], 31337, "phone"),
        addresses[2],
        31337,
        "mbp13",
      ),
    );
    return (
      <>
        <TransferAddressBook
          contacts={contacts}
          recent={[addresses[0], addresses[3]]}
          chainId={31337}
          disabled={false}
          onSelect={() => {}}
          onSave={async (address, name) =>
            setContacts((list) => upsertContact(list, address, 31337, name))
          }
        />
        <div
          className="panel"
          aria-label="Transfer row"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 16,
            marginTop: 16,
          }}
        >
          <strong>1,000.061918 USDC</strong>
          <span className="status-chip" data-testid="status">
            Sent · final
          </span>
          <CopyButton
            text="https://example.invalid/link"
            label="Copy link"
            className="button secondary small-button"
          />
        </div>
      </>
    );
  }
  createRoot(element).render(<Page />);
  return { fresh: addresses[4], named: addresses[2] };
}
