//! Constraint modules, one per component. Each `enforce_*` function documents the number of
//! constraints it emits and their degree (the symbolic degree multiple, before any row
//! selector the caller applies); the unit tests check both.

pub mod merkle;
pub mod note;
pub mod poseidon;
pub mod public;
pub mod register;
pub mod value;
