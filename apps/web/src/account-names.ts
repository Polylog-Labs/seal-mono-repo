/**
 * What the owner calls each account saved on this device. A name is a label
 * only: it never changes a key, and two accounts may share one.
 */
export const MAX_ACCOUNT_NAME = 40;

/** Names every account once got by default; they show as "Account N" until renamed. */
const GENERIC = new Set(["private account", "my account"]);
export const isGenericName = (name: string) =>
  GENERIC.has(name.trim().toLowerCase());

export interface NamedAccount {
  id: string;
  name: string;
  createdAt: number;
}

const byCreation = (a: NamedAccount, b: NamedAccount) =>
  a.createdAt - b.createdAt || a.id.localeCompare(b.id);

/**
 * Each account's name as shown: its own, or for a generic one "Account N",
 * N its place in creation order. Nothing stored changes.
 */
export function accountLabels(
  accounts: readonly NamedAccount[],
): Map<string, string> {
  return new Map(
    [...accounts]
      .sort(byCreation)
      .map((account, index) => [
        account.id,
        isGenericName(account.name) ? `Account ${index + 1}` : account.name,
      ]),
  );
}

/** A new account's name: one past the highest "Account N" shown, and past the count. */
export function nextAccountName(accounts: readonly NamedAccount[]) {
  let highest = accounts.length;
  for (const label of accountLabels(accounts).values()) {
    const number = Number(/^Account (\d{1,4})$/.exec(label)?.[1] ?? 0);
    highest = Math.max(highest, number);
  }
  return `Account ${highest + 1}`;
}

/** A name as saved: spaces collapsed, 1 to 40 characters, nothing unprintable. */
export function cleanAccountName(name: string) {
  const clean = name.replace(/\s+/g, " ").trim();
  if (!clean) throw new Error("Name the account, for example “Savings”.");
  if (clean.length > MAX_ACCOUNT_NAME)
    throw new Error(`Keep the name to ${MAX_ACCOUNT_NAME} characters.`);
  if (/[\u0000-\u001f\u007f]/.test(clean))
    throw new Error("The name has characters that can’t be saved.");
  return clean;
}
