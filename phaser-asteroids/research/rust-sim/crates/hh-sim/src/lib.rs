//! hh-sim: an experimental, portable port of the Hull & Havoc simulation core (gameplay rules 1.2.0), bit-for-bit equivalent to
//! the TypeScript reference running on V8 in Node / workerd. No platform dependencies: it builds for native targets and for
//! `wasm32-unknown-unknown`. Research code; see docs/research/rust-sim-core.md.
pub mod bot;
pub mod consts;
pub mod digest;
// Line-by-line ports of C math libraries: their literal constants and `x - x` / `x / x` idioms are the specification.
#[allow(clippy::eq_op, clippy::excessive_precision, clippy::approx_constant, clippy::manual_range_contains, clippy::assign_op_pattern)]
mod fdlibm;
pub mod game;
#[allow(clippy::eq_op, clippy::excessive_precision, clippy::approx_constant, clippy::manual_range_contains, clippy::assign_op_pattern)]
pub mod jsmath;
pub mod json;
pub mod replay;
pub mod room;
pub mod rng;
pub mod snapshot;
mod sincostab;

pub use game::*;
