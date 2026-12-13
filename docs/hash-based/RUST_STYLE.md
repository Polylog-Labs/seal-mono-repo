# Rust style for `crates/` (circuit, prover, verifier generators)

Every crate under `seal/` must follow these rules. They are aimed at audit: a reader checks one place per fact.

1. **No magic values in circuit or prover code.**
   - Chain ids, addresses, fees, domain tags, sizes and row offsets are named `const`s or parameters, defined once.
   - Deployment values (chain id, pool address) come in through `ctx`, the CLI or fixtures, never from the AIR crates.
   - Fixture defaults (for example the Anvil chain id 31337) are named constants in the one module that builds fixtures.
2. **Imports at the top of the file.**
   - Bring every type and function into scope with `use` at the head of the module, written with absolute crate paths (`use seal_air::trace::transact::Layout;`).
   - No `crate::a::b::f(...)` or `p3_foo::Bar` paths inline in bodies.
   - No glob re-exports (`pub use x::*`) except a deliberate prelude. `use super::*` is allowed only in `#[cfg(test)] mod tests`.
3. **One definition per idea (DRY).**
   - Constraint logic lives in `seal-air/src/constraints/*` and is composed by each AIR (`transact`, `consolidate`). An AIR does not re-derive it.
   - Trace layouts live in `seal-air/src/trace/*`; trace generation reuses the same layout types.
   - The EVM verifier generators share one compiled-program and template pipeline. Per-AIR code is only the shape and the constants.
   - CLI commands share one argument, IO and fixture layer.
4. **Code quality.**
   - Small functions with doc comments that state the invariant and cite the spec section (`SPEC §2.3`, in `docs/hash-based/SPEC.md`).
   - Types over tuples (`Digest`, `PositionId`, `Ctx`).
   - `Result` over `panic!`/`unwrap` outside tests and fixed-size invariants; no `unsafe`.
   - `clippy -D warnings` clean; no dead code.
   - Efficiency is not traded away: no extra allocation or hashing on the hot prove/verify paths, and the constraint DAG pins (`*_constraint_dag_is_pinned`) must stay unchanged by refactors.
