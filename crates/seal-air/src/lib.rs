//! seal-air: the seal AIRs as column layouts, row schedules and constraint modules, in the style of
//! Miden VM's `air` crate (docs/SPEC.md §3).
//!
//! * [`trace`]: column maps and row schedules (named column indices, periodic columns).
//! * [`constraints`]: one module per component, each with `enforce_*` functions whose doc
//!   comments state their constraint count and degree, checked by unit tests.
//! * [`transact`]: `TransactAir` (docs/SPEC.md §2) and [`consolidate`]: `ConsolidateAir`
//!   (§6), composed from those modules.
//!
//! Trace generation (witness → trace) lives in `seal-core` (`seal_core::trace`).

#![no_std]
// Field arithmetic over parallel arrays reads clearer with explicit indices.
#![allow(clippy::needless_range_loop)]

extern crate alloc;
#[cfg(test)]
extern crate std;

use p3_koala_bear::KoalaBear;

pub mod constraints;
pub mod params;
pub mod trace;

#[cfg(test)]
mod testing;

/// The base field, KoalaBear (docs/SPEC.md §0.2).
pub type F = KoalaBear;
pub mod consolidate;
pub mod transact;
