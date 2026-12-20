//! Checks candidate Rust implementations of the simulation's transcendentals against V8's results, bit for bit.
//! Input: the file written by harness/mathprobe-gen.mjs. Usage: mathprobe <file>
use std::fs;

/// V8's `Math.hypot` (src/builtins/math.tq): normalise by the largest magnitude, Kahan-sum the squares, sqrt, rescale.
fn v8_hypot(x: f64, y: f64) -> f64 {
    let (ax, ay) = (x.abs(), y.abs());
    if x.is_nan() || y.is_nan() {
        if ax == f64::INFINITY || ay == f64::INFINITY {
            return f64::INFINITY;
        }
        return f64::NAN;
    }
    let max = if ay > ax { ay } else { ax };
    if max == f64::INFINITY {
        return f64::INFINITY;
    }
    if max == 0.0 {
        return 0.0;
    }
    let mut sum = 0.0f64;
    let mut comp = 0.0f64;
    for v in [ax, ay] {
        let n = v / max;
        let summand = n * n - comp;
        let prelim = sum + summand;
        comp = (prelim - sum) - summand;
        sum = prelim;
    }
    sum.sqrt() * max
}

fn main() {
    let path = std::env::args().nth(1).expect("usage: mathprobe <file>");
    let buf = fs::read(&path).expect("read");
    let u32_at = |o: usize| u32::from_le_bytes(buf[o..o + 4].try_into().unwrap()) as usize;
    let f64_at = |o: usize| f64::from_le_bytes(buf[o..o + 8].try_into().unwrap());
    let cases = u32_at(0);
    let mut off = 4;
    println!("target: {} {}", std::env::consts::ARCH, std::env::consts::OS);
    println!("| case | samples | alt (sin/cos: glibc port; others: Rust std) mismatches | hh-sim jsmath mismatches | max ulp (libm) |");
    println!("|---|---|---|---|---|");
    for _ in 0..cases {
        let name_len = u32_at(off);
        let id = u32_at(off + 4);
        let n = u32_at(off + 8);
        off += 12;
        let name = String::from_utf8_lossy(&buf[off..off + name_len]).to_string();
        off += name_len;
        let (mut bad_std, mut bad_libm, mut max_ulp) = (0usize, 0usize, 0u64);
        let mut first_libm: Option<(f64, f64, f64, f64)> = None;
        for i in 0..n {
            let o = off + i * 24;
            let (x, y, want) = (f64_at(o), f64_at(o + 8), f64_at(o + 16));
            let (s, l) = match id {
                0 => (hh_sim::jsmath::glibc_sin(x), hh_sim::jsmath::sin(x)),
                1 => (hh_sim::jsmath::glibc_cos(x), hh_sim::jsmath::cos(x)),
                2 => (x.atan2(y), libm::atan2(x, y)),
                3 => (x.exp(), libm::exp(x)),
                4 => (x.powf(y), libm::pow(x, y)),
                5 => (x.hypot(y), hh_sim::jsmath::hypot(x, y)),
                _ => unreachable!(),
            };
            let same = |a: f64| a.to_bits() == want.to_bits() || (a.is_nan() && want.is_nan());
            if !same(s) {
                bad_std += 1;
            }
            if !same(l) {
                bad_libm += 1;
                let ulp = (l.to_bits() as i64 - want.to_bits() as i64).unsigned_abs();
                max_ulp = max_ulp.max(ulp);
                if first_libm.is_none() {
                    first_libm = Some((x, y, want, l));
                }
            }
        }
        off += n * 24;
        println!("| {name} | {n} | {bad_std} | {bad_libm} | {max_ulp} |");
        if let Some((x, y, w, l)) = first_libm {
            println!("|   first libm/v8-port mismatch: x={x:e} y={y:e} v8={w:e} ({:#x}) got={l:e} ({:#x}) | | | | |", w.to_bits(), l.to_bits());
        }
    }
    println!("(hypot column 'libm' is the V8 Kahan port, not libm::hypot)");
}
