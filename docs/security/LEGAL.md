# Legal & Risk Information

SEAL is software for private balances and user-authorized transactions. Its purpose is to reduce unnecessary disclosure of financial activity and support personal safety. This page describes the design and its limits; it is general information, not legal advice, a regulatory determination or a substitute for jurisdiction-specific terms.

## Privacy and personal safety

Public wallet histories can reveal balances and payment relationships. Reducing that exposure is a legitimate privacy objective, including for people concerned about targeted theft, extortion or kidnapping. Authorities have reported violent crimes targeting cryptocurrency holders; that does not establish that SEAL would have prevented them. See this [US Department of Justice account of alleged cryptocurrency robberies and kidnapping](https://www.justice.gov/usao-ndca/pr/three-tennessee-men-indicted-robbery-kidnapping-and-conspiracy-charges-related-6).

SEAL does not guarantee anonymity, untraceability or physical safety. Deposits, withdrawals, swaps, submitting addresses and transaction timing remain public. Services can observe traffic metadata. Privacy software does not erase transaction history or remove legal obligations.

## Permissionless protocol access

The pool's user entry points do not require a SEAL account approval or per-user allowlist. Anyone can submit a transaction that satisfies the contract's proof, asset, deadline and other execution rules. This is technical permissionlessness, not a promise that every use is lawful in every jurisdiction or that a hosted interface or intent service is always available.

Users authorize spending with their private note keys. Proof generation is local, and intent services receive the proof and authorized execution terms rather than the user's spending keys. Assets are held by smart contracts and their backing protocols. A SEAL swap is an intent: the user's proof fixes what is sold and the least that is received, and any solver may choose how to fill it. The pool makes no external call that a user or solver supplies. These statements describe functionality, not legal status.

The pool manager, an address fixed at deployment, controls add-only asset admission and the intent swap fee, which is 0% at launch, capped at 0.25% and raised only after 14 days' notice. It cannot set a fee on deposits, withdrawals, transfers or conversions, and it cannot pause user assets, upgrade the contracts or recover assets administratively. The pool manager is also the recipient of protocol fees. SEAL verification is fixed at deployment. A faulty or malicious verifier can threaten funds or prevent exits. Withdrawals also depend on valid proofs, available backing, token restrictions and recoverable note data. See [Security](SECURITY.md).

## Responsibilities and risk

Use SEAL at your own risk. Smart-contract, cryptographic, token, lending-market, infrastructure and key-loss failures can cause partial or total loss. Yield is variable; principal, returns and immediate withdrawals are not guaranteed.

Users and service operators are responsible for the laws applicable to their own activities, including sanctions, tax and financial-service obligations where applicable. Technical access is not permission to violate those rules. This page does not waive rights or duties that applicable law makes mandatory.

## Regulatory status depends on activities

The absence of a pause function does not establish an exemption from money-transmission or other financial regulation. FinCEN distinguishes software development from operating services that accept and transmit value, and discusses decentralized applications separately. MiCA likewise distinguishes services without an intermediary from activities performed or controlled by identifiable persons. Applying either framework requires the actual facts, roles and jurisdiction; this documentation makes no exemption claim. [FinCEN guidance, sections 4.4 and 4.5](https://www.fincen.gov/system/files/2019-05/FinCEN%20Guidance%20CVC%20FINAL%20508.pdf), [MiCA, recital 22](https://eur-lex.europa.eu/eli/reg/2023/1114/oj/eng).
