//! src/core/rng.ts: mulberry32 and the Python-style helpers built on it.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rng {
    pub state: u32,
}

impl Rng {
    pub fn new(seed: u32) -> Rng {
        Rng { state: seed }
    }

    /// `seededRng(seed)()`: uniform in [0, 1).
    #[inline(always)]
    pub fn next(&mut self) -> f64 {
        self.state = self.state.wrapping_add(0x6d2b79f5);
        let mut t = self.state;
        t = (t ^ (t >> 15)).wrapping_mul(t | 1);
        t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
        (t ^ (t >> 14)) as f64 / 4294967296.0
    }

    /// Advances the stream by `n` draws whose values nobody reads.
    #[inline(always)]
    pub fn skip(&mut self, n: usize) {
        self.state = self.state.wrapping_add(0x6d2b79f5u32.wrapping_mul(n as u32));
    }

    /// `uniform(rng, a, b)`.
    #[inline(always)]
    pub fn uniform(&mut self, a: f64, b: f64) -> f64 {
        a + (b - a) * self.next()
    }

    /// `randint(rng, a, b)`, inclusive.
    #[inline(always)]
    pub fn randint(&mut self, a: f64, b: f64) -> f64 {
        a + (self.next() * (b - a + 1.0)).floor()
    }

    /// The index `pick(rng, items)` takes.
    #[inline(always)]
    pub fn pick(&mut self, len: usize) -> usize {
        (self.next() * len as f64).floor() as usize
    }
}
