import { hexlify, id, isAddress } from "ethers";
import {
  isLegacyPaymentAddress,
  looksLikeSealAddress,
  parsePaymentAddress,
  sameAddressOwner,
} from "../files";
import { avatarSeed } from "../avatar-seed";
import { AddressAvatar, shortAddress as shortHex } from "./AddressAvatar";
import { CopyButton } from "./CopyButton";
import { en, say, t } from "../../../shared/i18n/core";
import "./receive-addresses.css";

/**
 * A short, stable name for a SEAL address: eight hex characters of its
 * owner's keys. The same person's address with or without a receive
 * precommitment reads the same.
 */
export function sealFingerprint(address: string) {
  try {
    const parsed = parsePaymentAddress(address);
    const digest = id(
      `${parsed.spendKeyHash}:${hexlify(parsed.viewingPublicKey)}`,
    );
    return `${digest.slice(2, 6)}…${digest.slice(-4)}`;
  } catch {
    return undefined;
  }
}

/** A SEAL address as one short line, "SEAL 1a2b…3c4d": who a payment went to, without a contact. */
export function sealAddressLabel(address: string) {
  const fingerprint = sealFingerprint(address);
  return fingerprint ? `SEAL ${fingerprint}` : en("SEAL address");
}

export { avatarSeed };

export interface KnownAddress {
  name: string;
  address: string;
}
/** A contact's name or one of this account's own address labels. */
export function addressName(
  address: string,
  known: readonly KnownAddress[] = [],
) {
  return known.find((item) => sameAddressOwner(item.address, address))?.name;
}

/**
 * How SEAL shows an address: its identicon, a lock when it is a private SEAL
 * address, and a name when one is known, else a short form. The full string
 * stays one click away.
 */
export function SealAddressChip({
  address,
  name,
  size = 28,
  copy = false,
  caption,
}: {
  address: string;
  name?: string;
  size?: number;
  copy?: boolean;
  caption?: string;
}) {
  // A contact saved by an earlier version: it can't be paid until its new SEAL address replaces it.
  const legacy = isLegacyPaymentAddress(address);
  const seal = legacy || looksLikeSealAddress(address);
  const short = legacy
    ? en("Old SEAL address")
    : seal
      ? sealAddressLabel(address)
      : isAddress(address)
        ? shortHex(address)
        : address;
  if (legacy)
    caption ??= t("Needs their new SEAL address before you can pay them");
  return (
    <span className="seal-address-chip" title={address}>
      <AddressAvatar
        address={seal ? avatarSeed(address) : address}
        size={size}
        seal={seal}
        wallet={!seal}
      />
      <span className="seal-address-chip-text">
        <strong>{name ?? say(short)}</strong>
        <small>
          {caption ??
            (name
              ? say(short)
              : seal
                ? t("Private SEAL address")
                : t("Public address"))}
        </small>
      </span>
      {copy && (
        <CopyButton
          text={address}
          label={t("Copy address")}
          className="text-button seal-address-chip-copy"
        />
      )}
    </span>
  );
}
