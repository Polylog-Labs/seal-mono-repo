export interface ReceiveAddressRecord {
  /** 1 and above; 0 is the main address and is never listed. */
  index: number;
  /** Who the address is for, as the owner named it. Private to this account. */
  label: string;
  createdAt: number;
  /**
   * Taken off the list at this time. The address still syncs and still moves
   * what arrives to the main balance, and comes back to the list when a
   * payment arrives. Its index is never given to a new address.
   */
  archivedAt?: number;
  /** Put back on the list at this time, after a removal. */
  restoredAt?: number;
}

export const MAX_ADDRESS_LABEL = 40;
