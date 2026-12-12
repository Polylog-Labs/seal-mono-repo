import { LockKeyhole, UserRound } from "lucide-react";
import { AddressAvatar } from "../AddressAvatar";
import type { SavedAccount } from "../../account-profile";
import "./account-switcher.css";

/**
 * An account's picture: the identicon of its main SEAL address, the same one
 * Receive shows for "Main address", so the account and its address read as one
 * identity. Before the account has been open on this device its address isn't
 * known here, and a plain placeholder stands in.
 */
export function AccountAvatar({
  account,
  size = 32,
  lock = false,
}: {
  account?: Pick<SavedAccount, "avatar">;
  size?: number;
  /** With a lock badge: the account is locked. */
  lock?: boolean;
}) {
  return (
    <span
      className={`account-avatar${account?.avatar ? "" : " account-avatar-placeholder"}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {account?.avatar ? (
        <AddressAvatar address={account.avatar} size={size} />
      ) : (
        <UserRound size={Math.round(size * 0.55)} />
      )}
      {lock && (
        <span className="account-avatar-lock">
          <LockKeyhole size={12} strokeWidth={2} />
        </span>
      )}
    </span>
  );
}
