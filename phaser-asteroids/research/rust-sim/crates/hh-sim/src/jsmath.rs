//! JavaScript `Math` semantics, bit for bit as the reference runtime computes them.
//!
//! The TypeScript simulation's outcome depends on the exact `f64` every `Math.*` call returns: one ulp of difference in one `sin`
//! diverges a replay within seconds (see docs/research/rust-sim-core.md, "Equivalence contract"). Basic arithmetic and `sqrt` are
//! IEEE-754 correctly rounded on every platform and Rust never contracts `a * b + c` into an FMA, so only the transcendentals need
//! care. The reference is V8 14.6 (Node 26, and Cloudflare's workerd of the same V8 line):
//!
//! | JS call | V8 14.6 implementation | here |
//! |---|---|---|
//! | `Math.sin`, `Math.cos` | Node (gyp) and workerd (Bazel): V8's fdlibm. Chrome (GN, clang): glibc's IBM Accurate Mathematical Library (`V8_USE_LIBM_TRIG_FUNCTIONS`) | line-by-line ports of both (`sin`/`cos` = fdlibm; `glibc_sin`/`glibc_cos`) |
//! | `Math.atan2`, `Math.exp` | fdlibm (`base::ieee754`) | the `libm` crate (a port of musl, i.e. FreeBSD msun = fdlibm); checked bit-exact |
//! | `Math.hypot` | Torque builtin: max-normalised Kahan sum | a port (`hypot`) |
//! | `Math.pow`, `**` | `std::pow` of the platform C library (OS-dependent!), `x ** 2` is `x * x` | exact for the exponents the game uses (0, 1, 2) |
//!
//! Known reference hazards, all outside this crate's control: V8 builds differ in their sin/cos by build system (above); V8 after
//! 14.6 uses llvm-libc's; Firefox (SpiderMonkey) and Safari (JavaScriptCore) have their own. Any two of these disagree in about 1 %
//! of calls.
use crate::sincostab::SINCOSTAB;

/// `Math.sin` / `Math.cos` as Node and workerd compute them (V8's fdlibm). See `glibc_sin` for Chrome's.
#[cfg(not(feature = "trig-variants"))]
pub use crate::fdlibm::{cos, sin};

/// Research builds only (`--features trig-variants`; the cross-engine experiment of the report): per thread, compute sin/cos/atan2
/// as another engine would. 0: the reference (fdlibm). 1: glibc's sin/cos (V8 14.6 GN/clang builds, i.e. Chrome of that line).
/// 2: fdlibm with the last bit flipped at random in 3.5 % of sin/cos/atan2 calls (Chrome 159's measured disagreement with Node).
#[cfg(feature = "trig-variants")]
pub mod variant {
    use std::cell::Cell;
    thread_local!(static MODE: Cell<u8> = const { Cell::new(0) }; static NOISE: Cell<u32> = const { Cell::new(1) });
    pub fn set(mode: u8, noise_seed: u32) {
        MODE.with(|m| m.set(mode));
        NOISE.with(|c| c.set(noise_seed ^ 0xa5a5_5a5a));
    }
    pub fn mode() -> u8 {
        MODE.with(|m| m.get())
    }
    #[inline]
    pub fn noise(v: f64) -> f64 {
        if mode() != 2 {
            return v;
        }
        NOISE.with(|c| {
            let mut r = crate::rng::Rng { state: c.get() };
            let x = r.next();
            c.set(r.state);
            if x < 0.035 && v.is_finite() && v != 0.0 {
                f64::from_bits(if x < 0.0175 { v.to_bits() + 1 } else { v.to_bits() - 1 })
            } else {
                v
            }
        })
    }
}
#[cfg(feature = "trig-variants")]
pub fn sin(x: f64) -> f64 {
    if variant::mode() == 1 { glibc_sin(x) } else { variant::noise(crate::fdlibm::sin(x)) }
}
#[cfg(feature = "trig-variants")]
pub fn cos(x: f64) -> f64 {
    if variant::mode() == 1 { glibc_cos(x) } else { variant::noise(crate::fdlibm::cos(x)) }
}

// --- glibc sin/cos (V8 14.6 third_party/glibc/src/sysdeps/ieee754/dbl-64/s_sin.c, usncs.h, branred.c; LGPL-2.1) -------------

const S1: f64 = f64::from_bits(0xbfc5555555555555); // -0x1.5555555555555p-3
const S2: f64 = f64::from_bits(0x3f81111111110ece); //  0x1.1111111110ECEp-7
const S3: f64 = f64::from_bits(0xbf2a01a019db08b8); // -0x1.A01A019DB08B8p-13
const S4: f64 = f64::from_bits(0x3ec71de27b9a7ed9); //  0x1.71DE27B9A7ED9p-19
const S5: f64 = f64::from_bits(0xbe5addffc2fcdf59); // -0x1.ADDFFC2FCDF59p-26
const BIG: f64 = f64::from_bits(0x42c8000000000000); //  0x1.8p45
const HP0: f64 = f64::from_bits(0x3ff921fb54442d18);
const HP1: f64 = f64::from_bits(0x3c91a62633145c07);
const MP1: f64 = f64::from_bits(0x3ff921fb58000000);
const MP2: f64 = f64::from_bits(0xbe4dde973c000000); // -0x1.DDE973Cp-27 (usncs.h)
const PP3: f64 = f64::from_bits(0xbc8cb3b398000000);
const PP4: f64 = f64::from_bits(0xbacd747f23e32ed7);
const HPINV: f64 = f64::from_bits(0x3fe45f306dc9c883);
const TOINT: f64 = f64::from_bits(0x4338000000000000); // 0x1.8p52

// The C literals, rounded to double by the compiler.
const SN3: f64 = -1.66666666666664880952546298448555E-01;
const SN5: f64 = 8.33333214285722277379541354343671E-03;
const CS2: f64 = 4.99999999999999999999950396842453E-01;
const CS4: f64 = -4.16666666666664434524222570944589E-02;
const CS6: f64 = 1.38888874007937613028114285595617E-03;

#[inline(always)]
fn high_word(x: f64) -> i32 {
    (x.to_bits() >> 32) as i32
}
#[inline(always)]
fn low_word(x: f64) -> i32 {
    x.to_bits() as u32 as i32
}

#[inline(always)]
fn table(u: f64) -> (f64, f64, f64, f64) {
    let k = (low_word(u) << 2) as usize;
    (
        f64::from_bits(SINCOSTAB[k]),
        f64::from_bits(SINCOSTAB[k + 1]),
        f64::from_bits(SINCOSTAB[k + 2]),
        f64::from_bits(SINCOSTAB[k + 3]),
    )
}

#[inline(always)]
fn taylor_sin(xx: f64, x: f64, dx: f64) -> f64 {
    let poly = ((((S5 * xx + S4) * xx + S3) * xx + S2) * xx) + S1;
    let t = (poly * x - 0.5 * dx) * xx + dx;
    x + t
}

#[inline(always)]
fn do_cos(mut x: f64, mut dx: f64) -> f64 {
    if x < 0.0 {
        dx = -dx;
    }
    let u = BIG + x.abs();
    x = x.abs() - (u - BIG) + dx;
    let xx = x * x;
    let s = x + x * xx * (SN3 + xx * SN5);
    let c = xx * (CS2 + xx * (CS4 + xx * CS6));
    let (sn, ssn, cs, ccs) = table(u);
    let cor = (ccs - s * ssn - cs * c) - sn * s;
    cs + cor
}

#[inline(always)]
fn do_sin(mut x: f64, mut dx: f64) -> f64 {
    let xold = x;
    if x.abs() < 0.126 {
        return taylor_sin(x * x, x, dx);
    }
    if x <= 0.0 {
        dx = -dx;
    }
    let u = BIG + x.abs();
    x = x.abs() - (u - BIG);
    let xx = x * x;
    let s = x + (dx + x * xx * (SN3 + xx * SN5));
    let c = x * dx + xx * (CS2 + xx * (CS4 + xx * CS6));
    let (sn, ssn, cs, ccs) = table(u);
    let cor = (ssn + s * ccs - sn * c) + cs * s;
    (sn + cor).copysign(xold)
}

#[inline(always)]
fn reduce_sincos(x: f64) -> (i32, f64, f64) {
    let t = x * HPINV + TOINT;
    let xn = t - TOINT;
    let y = (x - xn * MP1) - xn * MP2;
    let n = low_word(t) & 3;
    let t1 = xn * PP3;
    let t2 = y - t1;
    let mut db = (y - t2) - t1;
    let t1 = xn * PP4;
    let b = t2 - t1;
    db += (t2 - b) - t1;
    (n, b, db)
}

#[inline(always)]
fn do_sincos(a: f64, da: f64, n: i32) -> f64 {
    let r = if n & 1 != 0 { do_cos(a, da) } else { do_sin(a, da) };
    if n & 2 != 0 {
        -r
    } else {
        r
    }
}

/// Chrome's V8 14.6 `Math.sin` (GN clang builds: glibc `__sin`).
pub fn glibc_sin(x: f64) -> f64 {
    let k = high_word(x) & 0x7fffffff;
    if k < 0x3e500000 {
        x
    } else if k < 0x3feb6000 {
        do_sin(x, 0.0)
    } else if k < 0x400368fd {
        let t = HP0 - x.abs();
        do_cos(t, HP1).copysign(x)
    } else if k < 0x419921FB {
        let (n, a, da) = reduce_sincos(x);
        do_sincos(a, da, n)
    } else if k < 0x7ff00000 {
        let (n, a, da) = branred(x);
        do_sincos(a, da, n)
    } else {
        x / x
    }
}

/// Chrome's V8 14.6 `Math.cos` (GN clang builds: glibc `__cos`).
pub fn glibc_cos(x: f64) -> f64 {
    let k = high_word(x) & 0x7fffffff;
    if k < 0x3e400000 {
        1.0
    } else if k < 0x3feb6000 {
        do_cos(x, 0.0)
    } else if k < 0x400368fd {
        let y = HP0 - x.abs();
        let a = y + HP1;
        let da = (y - a) + HP1;
        do_sin(a, da)
    } else if k < 0x419921FB {
        let (n, a, da) = reduce_sincos(x);
        do_sincos(a, da, n + 1)
    } else if k < 0x7ff00000 {
        let (n, a, da) = branred(x);
        do_sincos(a, da, n + 1)
    } else {
        x / x
    }
}

const TOVERP: [f64; 75] = [
    10680707.0, 7228996.0, 1387004.0, 2578385.0, 16069853.0, 12639074.0, 9804092.0, 4427841.0, 16666979.0, 11263675.0, 12935607.0,
    2387514.0, 4345298.0, 14681673.0, 3074569.0, 13734428.0, 16653803.0, 1880361.0, 10960616.0, 8533493.0, 3062596.0, 8710556.0,
    7349940.0, 6258241.0, 3772886.0, 3769171.0, 3798172.0, 8675211.0, 12450088.0, 3874808.0, 9961438.0, 366607.0, 15675153.0,
    9132554.0, 7151469.0, 3571407.0, 2607881.0, 12013382.0, 4155038.0, 6285869.0, 7677882.0, 13102053.0, 15825725.0, 473591.0,
    9065106.0, 15363067.0, 6271263.0, 9264392.0, 5636912.0, 4652155.0, 7056368.0, 13614112.0, 10155062.0, 1944035.0, 9527646.0,
    15080200.0, 6658437.0, 6231200.0, 6832269.0, 16767104.0, 5075751.0, 3212806.0, 1398474.0, 7579849.0, 6349435.0, 12618859.0,
    4703257.0, 12806093.0, 14477321.0, 2786137.0, 12875403.0, 9837734.0, 14528324.0, 13719321.0, 343717.0,
];
const BR_T576: f64 = f64::from_bits(0x63f0000000000000);
const BR_TM600: f64 = f64::from_bits(0x1a70000000000000);
const BR_TM24: f64 = f64::from_bits(0x3e70000000000000);
const BR_BIG: f64 = f64::from_bits(0x4338000000000000);
const BR_BIG1: f64 = f64::from_bits(0x4358000000000000);
const BR_MP2: f64 = f64::from_bits(0xbe4dde9740000000); // branred.h's own (shorter) mp2
const BR_SPLIT: f64 = 134217729.0; // 2^27 + 1

fn branred_part(x: f64) -> (f64, f64, f64) {
    let mut k = ((high_word(x) >> 20) & 2047) - 450;
    k /= 24; // C integer division truncates toward zero, like Rust's
    if k < 0 {
        k = 0;
    }
    let k = k as usize;
    let mut gor = f64::from_bits(BR_T576.to_bits() - (((k as u64) * 24) << 52));
    let mut r = [0.0f64; 6];
    for (i, ri) in r.iter_mut().enumerate() {
        *ri = x * TOVERP[k + i] * gor;
        gor *= BR_TM24;
    }
    let mut sum = 0.0;
    for ri in r.iter_mut().take(3) {
        let s = (*ri + BR_BIG) - BR_BIG;
        sum += s;
        *ri -= s;
    }
    let mut t = 0.0;
    for i in 0..6 {
        t += r[5 - i];
    }
    let mut bb = (((((r[0] - t) + r[1]) + r[2]) + r[3]) + r[4]) + r[5];
    let s = (t + BR_BIG) - BR_BIG;
    sum += s;
    t -= s;
    let b = t + bb;
    bb = (t - b) + bb;
    let s = (sum + BR_BIG1) - BR_BIG1;
    sum -= s;
    (b, bb, sum)
}

/// glibc `__branred`: range reduction for |x| >= 105414350.
fn branred(x: f64) -> (i32, f64, f64) {
    let x = x * BR_TM600;
    let t = x * BR_SPLIT;
    let x1 = t - (t - x);
    let x2 = x - x1;
    let (b1, bb1, sum1) = branred_part(x1);
    let (b2, bb2, sum2) = branred_part(x2);
    let mut sum = sum1 + sum2;
    let mut b = b1 + b2;
    let bb = if b1.abs() > b2.abs() { (b1 - b) + b2 } else { (b2 - b) + b1 };
    if b > 0.5 {
        b -= 1.0;
        sum += 1.0;
    } else if b < -0.5 {
        b += 1.0;
        sum -= 1.0;
    }
    let s = b + (bb + bb1 + bb2);
    let t = ((b - s) + bb) + (bb1 + bb2);
    let b = s * BR_SPLIT;
    let t1 = b - (b - s);
    let t2 = s - t1;
    let b = s * HP0;
    let bb = (((t1 * MP1 - b) + t1 * BR_MP2) + t2 * MP1) + (t2 * BR_MP2 + s * HP1 + t * HP0);
    let s = b + bb;
    let t = (b - s) + bb;
    ((sum as i32) & 3, s, t)
}

// --- the rest ------------------------------------------------------------------------------------------------------------------

/// V8 `Math.atan2` (fdlibm `__ieee754_atan2`).
#[inline]
pub fn atan2(y: f64, x: f64) -> f64 {
    #[cfg(feature = "trig-variants")]
    return variant::noise(libm::atan2(y, x));
    #[cfg(not(feature = "trig-variants"))]
    libm::atan2(y, x)
}

/// V8 `Math.exp` (fdlibm `__ieee754_exp`).
#[inline]
pub fn exp(x: f64) -> f64 {
    libm::exp(x)
}

/// V8 `Math.hypot(x, y)` (src/builtins/math.tq): normalise by the larger magnitude, Kahan-sum the squares, sqrt, rescale.
#[inline]
pub fn hypot(x: f64, y: f64) -> f64 {
    if x.is_nan() || y.is_nan() {
        return if x.is_infinite() || y.is_infinite() { f64::INFINITY } else { f64::NAN };
    }
    let (ax, ay) = (x.abs(), y.abs());
    let max = if ay > ax { ay } else { ax };
    if max == f64::INFINITY {
        return f64::INFINITY;
    }
    if max == 0.0 {
        return 0.0;
    }
    let n = ax / max;
    let summand = n * n; // compensation starts at 0
    let sum = summand; // 0 + summand
    let comp = (sum - 0.0) - summand;
    let n = ay / max;
    let summand = n * n - comp;
    let sum = sum + summand;
    sum.sqrt() * max
}

/// `Math.pow` for the only exponents the simulation uses with a fixed step (0 and 1, from `timeNormalizedDamping`). Any other
/// exponent falls back to fdlibm, which V8 does NOT use (it calls the platform's `std::pow`): see the module notes.
#[inline]
pub fn pow(x: f64, y: f64) -> f64 {
    if y == 0.0 {
        1.0
    } else if y == 1.0 {
        x
    } else if y == 2.0 {
        x * x
    } else {
        libm::pow(x, y)
    }
}

/// `Math.round`: the nearest integer, ties toward +Infinity (V8: ceil, then step back if that overshot by more than half).
#[inline]
pub fn round(x: f64) -> f64 {
    let c = x.ceil();
    if c - 0.5 > x {
        c - 1.0
    } else {
        c
    }
}

/// `Math.min(a, b)` without NaNs: -0 is smaller than +0.
#[inline]
pub fn min(a: f64, b: f64) -> f64 {
    if a < b || (a == b && a.is_sign_negative()) {
        a
    } else {
        b
    }
}

/// `Math.max(a, b)` without NaNs: +0 is larger than -0.
#[inline]
pub fn max(a: f64, b: f64) -> f64 {
    if a > b || (a == b && a.is_sign_positive()) {
        a
    } else {
        b
    }
}

/// `Math.sign` without NaNs (keeps the sign of a zero).
#[inline]
pub fn sign(x: f64) -> f64 {
    if x > 0.0 {
        1.0
    } else if x < 0.0 {
        -1.0
    } else {
        x
    }
}

/// `Math.trunc`.
#[inline]
pub fn trunc(x: f64) -> f64 {
    x.trunc()
}

pub const PI: f64 = std::f64::consts::PI;
