# Proof of Funds (Account Statements)

A bank, an exchange or an accountant may ask where your funds came from. A SEAL account
statement answers that for your own account, and only when you choose. It is a PDF you make from
your 24 words and the blockchain, proved with your account's key, that anyone can check against
the chain. In the app, **More → AML** in the top bar (the bottom bar's **More** on a phone) is
where you make one and check one; [app.sealpool.app/verify](https://app.sealpool.app/verify) is
the same check without the app, for whoever you send it to. Nothing changes on chain, no one gets
a key to your account, and nothing is shared unless you send the file.

## What it's for

- **Source of funds.** Before a bank or an exchange accepts money you withdrew from SEAL, it may
  ask where that money came from. A statement lists your deposits with the addresses that funded
  them, your withdrawals with where they went, your payments and swaps, and your balance.
- **Screening.** Each funding address is checked against the deposit screening list the app uses
  (see [Screening](#screening)), and the statement records the answer for each one.
- **Records.** An accountant can keep your history, balances included, as one file.

## AML: what a statement is, and isn't

A statement is an AML (anti-money-laundering) report you can choose to make about your own
account.

- **It's optional.** Nothing is shared unless you make a statement and send it.
- **It shows your side.** The source of your funds (each deposit and the address it came from)
  and what you did in the pool: withdrawals and where they went, payments, swaps and balances.
- **It can't show anyone else's.** When another SEAL user paid you, the statement says so and
  shows the amount, but not who paid or where their funds came from.
- **It doesn't gate anything.** Anyone can use the chain and the pool without one.

## Make a statement

1. Open **More → AML**. **Your report** is on the left; checking someone else's report is beside
   it. A locked account asks you to unlock it first.
2. Under **What to include**, choose **Whole history**, or **Date range**: only what happened
   between two dates (UTC), and your balance.
3. Optionally, under **Add a name or reference**, fill in **For** (who it's for) and
   **Reference** (a case number they gave you). Both are bound by the key proofs, so the file
   can't be passed off as made for someone else.
4. Choose **Generate report**. SEAL reads the chain, screens each funding address, makes the key
   proofs on this device (one proof per two notes, a few seconds each) and downloads the PDF,
   showing each step. Below the result, **What your report contains** shows what the PDF prints
   and what the file reveals.
5. Send the file to whoever asked, like any other document.

The report needs at least one ordinary note to prove it came from your account. A deposit or
a claimed payment works, even if you later spent it. A pending payment alone cannot produce a
key proof. If a date range leaves out every ordinary note and you have no remaining balance,
widen the range or choose **Whole history**. SEAL stops before downloading a PDF when it cannot
make a key proof.

## What the PDF shows

The first page names your **account key**, the network and pool, the **statement block** and its
time, what the statement covers, and who it is for. Then come the **balances** as of the
statement block; the **activity**, one row per transaction with its date, type, what went **Out**,
what came **In**, the counterparty or funding address, and the transaction (linked to the
network's block explorer); the **screening** of each funding address; **what this file reveals**;
and **Verify at `https://app.sealpool.app/verify`** with the hash of the statement's contents.

| Row                         | Shows                                                                                                                   |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Deposit                     | The tokens deposited and the address that funded it: the sender, the owner who signed a sponsored deposit, or the addresses that paid a deposit address. |
| Withdrawal                  | The tokens paid out, the recipient, and the relayer's public fee.                                                       |
| Payment sent                | “Another SEAL user” and what left your notes (a private relayer fee is included). A reclaimable payment shows its exact amount and whether it was claimed, taken back or is still open. |
| Payment received            | “Another SEAL user” and the amount. Never who.                                                                          |
| Swap                        | What a market swap or limit order sold (paid to SEAL's intents contract) and what it bought, from the fill's transaction. |
| Private trade               | What your side paid and what the other side paid you, in one transaction.                                               |
| Took back a payment         | A reclaimable payment you sent and refunded.                                                                            |
| Moved between earn and idle | A conversion between a token's idle and earning positions.                                                              |
| Internal action             | Moves between your own notes: claims, splits, merges.                                                                   |

Amounts of earning (Aave) positions inside the pool are pool shares, marked `*`.

The PDF carries the statement itself as an attached file named `seal-statement.json`. The printed
pages are a rendering; a check reads only the attachment. Printing the PDF, scanning it or “saving
as PDF” from a viewer drops the attachment, so send the original file.

## Screening

Each address a deposit came from is checked against the deposit screening list the Vercel frontend
already uses for deposits ([Deposit address screening](DEPOSIT.md#deposit-address-screening)):
[eth-labels](https://github.com/dawsbot/eth-labels) addresses labelled as sanctioned (OFAC), exploit,
heist or phishing, served by the app at `/api/deposit-screening`. The statement records the list's
revision (a git commit of eth-labels), when it was read, and per address **Not on the screening
list** or **On the screening list**. The statement says **No screening in this statement** if the
app cannot get a valid list. This includes a deployment that does not serve one, an unavailable
service, or an empty or malformed response. In that case, the funding addresses remain unchecked.

The list is public, downloaded whole, so no one learns which addresses you asked about. The
verifier downloads it again and shows both answers side by side: as stated in the file, and now.
A list changes over time, so a different answer now is shown, not treated as a failure; a
screening that leaves out a funding address fails the check.

## What it reveals, and what it doesn't

Read what your report contains before you send it. Whoever holds the file learns:

- **The listed notes, opened**: their exact amounts, that they are yours, and the transactions that
  made and spent them, so those transactions become linkable to you and to each other.
- **Their nullifiers**: the holder can see when a listed note that is still unspent (your balance)
  is spent later. Not where it goes.
- **Your account key** (`pk`), the same on every statement you make, so statements given to
  different people can be matched. Also your SEAL address, which is public anyway.
- **Each funding address**, and whether it was on the screening list.

It never reveals your words or spending key, transactions outside what you chose, or anything
about other users beyond the fact that they paid you or you paid them.

## Check a statement (for recipients)

Open [https://app.sealpool.app/verify](https://app.sealpool.app/verify) (the address is printed on
every page of the PDF; the app's **AML** page has the same check), choose the PDF and **Verify**.
You don't need an account, and the file stays in your browser. Under **RPC settings** you can use
your own node: the check trusts nothing in the file that it can read from the chain.

The result says **Verified** or **Not verified**, lists each check, and shows the statement as the
chain gives it. The file holds only the openings of the account's notes and its key proofs; every
row and balance is derived again from the pool's logs:

- every note opens to the commitment at its leaf on chain, so its amount and asset are exact and it
  pays this account's key;
- every key proof verifies, is over exactly the notes it names at their leaves, and is bound to
  this statement's contents; only the account's spending key can make one;
- so each note's nullifier is known, and with it whether and in which transaction it was spent;
- deposits, their funding addresses, withdrawals, recipients, fees and payments are read from the
  pool's events and the deposit transactions.

**With the SDK** (`@seal-pool/sdk/stark`):

```ts
import { readFile } from "node:fs/promises";
import { JsonRpcProvider } from "ethers";
import { readStatementFile, verifyStatement } from "@seal-pool/sdk/stark";
import * as helpers from "@seal-pool/prover/node";

const statement = await readStatementFile(await readFile("seal-statement.pdf"));
const result = await verifyStatement(statement, new JsonRpcProvider("https://your-node.example"), {
  helpers,
  deployment: { chainId: 1n, pool: "0x…", deploymentBlock: 0 },
});
console.log(result.valid ? "Verified" : "Not verified");
for (const check of result.checks) console.log(check.status, check.text);
```

## What “Verified” proves

- **The holder of the account's spending key made this exact file**, as of the statement block.
- **Each listed note is the account's**, with its exact amount, and its fate: unspent, or spent in a
  named transaction.
- **Each row is on chain as shown**: deposits and their funding addresses, withdrawals and their
  recipients, payments and swaps, from the pool's events.
- **The balances at the statement block**: the listed notes of the account not spent by then.

It doesn't prove:

- **Who the person is.** A statement is tied to a key, not to a name. Ask them to put your
  reference in it, and check that the account key matches earlier statements from them.
- **That nothing was left out.** A statement shows the notes its maker listed.
- **That the balance is still there.** Funds can move after the statement block.
- **Anything about other SEAL users**, or where the funding addresses got their money.
- **The printed pages.** Only the attached statement is checked.

## Format

A statement is JSON, `format: "seal.statement"`, `version: 2`; every other version is refused. It
holds the deployment, the statement block, the scope, the optional audience and reference, the
account's key, the openings of its notes (ordinary notes: leaf, position, shares, blind;
reclaimable payments: leaf, position, shares, recipientPk, refundPk, rho), the optional screening,
and the key proofs. The key proofs are specified in
[the hash-based specification, §4.16](../hash-based/SPEC.md#4-16-account-statements). The PDF is a
rendering with the JSON attached unchanged as an embedded file.
