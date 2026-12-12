# Solidity dependencies

Run `just install` and `just setup-contracts` from the repository root. The setup script installs the pinned Foundry test library. Links in this directory expose that library and npm dependencies through `remappings.txt`.

OpenZeppelin 5.0.2 and forge-std build copies live in `.local/solidity-compat`.
`scripts/lib/solidity-source-compat.ts` converts legacy memory-safe assembly comments
to the equivalent assembly annotation and renames identifiers reserved by future
Solidity versions. Original npm/Git sources remain untouched. No arithmetic,
control flow, dependency versions or ABI types are changed. Safe sources remain
byte-for-byte upstream sources.

Dependency setup checks the pinned Git revisions and rejects modified upstream trees. The generated compatibility copies are derived from those dependencies. Upstream audit coverage does not extend to SEAL's composition.

Run `just test-contracts-warnings` to inspect unfiltered compiler diagnostics. Documented exceptions identify paths, diagnostic codes and messages in `config/solc-warning-exceptions.json` at the repository root.
