//! Committed low-degree extensions, dense or lazy (seal: vendor/PATCHES.md §5).
//!
//! [`TwoAdicFriPcs`](crate::TwoAdicFriPcs) commits each matrix as its LDE in bit-reversed row
//! order. Upstream keeps every LDE in memory from commitment to the last query. With
//! [`TwoAdicFriPcs::with_lazy_lde`](crate::TwoAdicFriPcs::with_lazy_lde), an LDE at least that
//! many bytes large is kept as its polynomial coefficients instead ([`LazyLde`]), and its rows
//! are recomputed in blocks when read.
//!
//! Why a block is cheap: let the LDE have `2^n` rows, the polynomial `2^k` coefficients and
//! `b < 2^(n-k)` a block index. Row `b·2^k + j` of the bit-reversed LDE is the evaluation at
//! `g·ω_{2^n}^{rev_n(b·2^k + j)} = s_b · ω_{2^k}^{rev_k(j)}`, with `s_b = g·ω_{2^n}^{rev_(n-k)(b)}`.
//! So block `b` is the bit-reversed evaluation of the polynomial on the coset `s_b·H`, `H` the
//! subgroup of order `2^k`: one coset DFT of the coefficients. The values are field elements,
//! exactly those of the dense LDE, so commitments, openings and proofs are unchanged.
//!
//! Each thread keeps its most recently used blocks ([`CACHE_BLOCKS`]); the Merkle tree build and
//! the opening reduction read rows in contiguous runs per thread, so each block is computed
//! about once per pass. A thread drops the blocks of matrices that no longer exist before it
//! computes another block, and the thread that drops a matrix's last handle drops its blocks
//! then, so a finished proof's blocks do not outlive the next block a thread computes.

use core::ops::{Deref, Range};

use itertools::Either;
use p3_field::PackedValue;
use p3_matrix::Matrix;
use p3_matrix::dense::RowMajorMatrix;

pub use lazy::{BlockSlice, CosetDft, LazyLde};

/// A committed LDE: dense as upstream, or lazy.
#[derive(Clone, Debug)]
pub enum Lde<T: Send + Sync + Clone> {
    Dense(RowMajorMatrix<T>),
    Lazy(lazy::LazyLde<T>),
}

impl<T: Send + Sync + Clone> From<RowMajorMatrix<T>> for Lde<T> {
    fn from(m: RowMajorMatrix<T>) -> Self {
        Self::Dense(m)
    }
}

/// A borrowed or block-backed run of row-major values.
pub enum LdeSlice<'a, T> {
    Dense(&'a [T]),
    Lazy(lazy::BlockSlice<T>),
}

impl<T> Deref for LdeSlice<'_, T> {
    type Target = [T];
    fn deref(&self) -> &[T] {
        match self {
            Self::Dense(s) => s,
            Self::Lazy(s) => s,
        }
    }
}

impl<T: Send + Sync + Clone> Lde<T> {
    /// The first `rows` rows, owned or borrowed. For an LDE these are the bit-reversed
    /// evaluations on the coset `g·K` with `|K| = rows`.
    pub fn prefix(&self, rows: usize) -> RowMajorMatrix<T>
    where
        T: Copy + Default + 'static,
    {
        assert!(rows <= self.height());
        match self {
            Self::Dense(m) => RowMajorMatrix::new(m.values[..rows * m.width].to_vec(), m.width),
            Self::Lazy(m) => m.rows(0..rows),
        }
    }

    /// Whether this LDE is kept as coefficients.
    pub const fn is_lazy(&self) -> bool {
        match self {
            Self::Dense(_) => false,
            Self::Lazy(_) => true,
        }
    }
}

impl<T: Send + Sync + Clone + Copy + Default + 'static> Matrix<T> for Lde<T>
where
    Lde<T>: LazyRows<T>,
{
    fn width(&self) -> usize {
        match self {
            Self::Dense(m) => m.width,
            Self::Lazy(m) => m.width(),
        }
    }

    fn height(&self) -> usize {
        match self {
            Self::Dense(m) => Matrix::height(m),
            Self::Lazy(m) => m.height(),
        }
    }

    unsafe fn get_unchecked(&self, r: usize, c: usize) -> T {
        match self {
            Self::Dense(m) => m.values[r * m.width + c],
            Self::Lazy(_) => self.lazy_slice(r, c, c + 1)[0],
        }
    }

    unsafe fn row_subseq_unchecked(
        &self,
        r: usize,
        start: usize,
        end: usize,
    ) -> impl IntoIterator<Item = T, IntoIter = impl Iterator<Item = T> + Send + Sync> {
        match self {
            Self::Dense(m) => {
                let w = m.width;
                Either::Left(m.values[r * w + start..r * w + end].iter().copied())
            }
            Self::Lazy(_) => Either::Right(self.lazy_slice(r, start, end).into_values()),
        }
    }

    unsafe fn row_subslice_unchecked(
        &self,
        r: usize,
        start: usize,
        end: usize,
    ) -> impl Deref<Target = [T]> {
        match self {
            Self::Dense(m) => {
                let w = m.width;
                LdeSlice::Dense(&m.values[r * w + start..r * w + end])
            }
            Self::Lazy(_) => LdeSlice::Lazy(self.lazy_slice(r, start, end)),
        }
    }

    fn contiguous_rows(&self, rows: Range<usize>) -> Option<impl Deref<Target = [T]>> {
        match self {
            Self::Dense(m) => {
                let w = m.width;
                (rows.end <= Matrix::height(m))
                    .then(|| LdeSlice::Dense(&m.values[rows.start * w..rows.end * w]))
            }
            Self::Lazy(m) => m.contiguous(rows).map(LdeSlice::Lazy),
        }
    }

    fn to_row_major_matrix(self) -> RowMajorMatrix<T> {
        match self {
            Self::Dense(m) => m,
            Self::Lazy(m) => m.rows(0..m.height()),
        }
    }

    fn horizontally_packed_row<'a, P>(
        &'a self,
        r: usize,
    ) -> (
        impl Iterator<Item = P> + Send + Sync,
        impl Iterator<Item = T> + Send + Sync,
    )
    where
        P: PackedValue<Value = T>,
        T: Clone + 'a,
    {
        match self {
            Self::Dense(m) => {
                let (p, s) = m.horizontally_packed_row::<P>(r);
                (Either::Left(p), Either::Left(s))
            }
            Self::Lazy(m) => {
                let row = m.slice(r, 0, m.width());
                let (p, s) = row.packed::<P>();
                (Either::Right(p), Either::Right(s))
            }
        }
    }

    fn padded_horizontally_packed_row<'a, P>(
        &'a self,
        r: usize,
    ) -> impl Iterator<Item = P> + Send + Sync
    where
        P: PackedValue<Value = T>,
        T: Clone + Default + 'a,
    {
        match self {
            Self::Dense(m) => Either::Left(m.padded_horizontally_packed_row::<P>(r)),
            Self::Lazy(m) => Either::Right(m.slice(r, 0, m.width()).padded::<P>()),
        }
    }
}

/// Block access for the lazy variant.
pub trait LazyRows<T> {
    fn lazy_slice(&self, r: usize, start: usize, end: usize) -> lazy::BlockSlice<T>;
}
impl<T: Send + Sync + Clone + Copy + Default + 'static> LazyRows<T> for Lde<T> {
    fn lazy_slice(&self, r: usize, start: usize, end: usize) -> lazy::BlockSlice<T> {
        match self {
            Self::Lazy(m) => m.slice(r, start, end),
            Self::Dense(_) => unreachable!("dense rows are borrowed"),
        }
    }
}
/// Quotient chunks [`TwoAdicFriPcs::get_quotient_ldes`](crate::TwoAdicFriPcs) returned
/// unextended, for `commit_ldes` to keep lazily.
///
/// The batch prover hands `get_quotient_ldes`' matrices straight to `commit_ldes`, so the
/// matrices themselves carry the request: their values do not move between the calls, and a
/// record names a chunk by the address, length and width of its values. A chunk that never
/// reaches `commit_ldes` (its proof stopped between the calls) leaves its record behind, and
/// its address may later hold another matrix. So `get_quotient_ldes` first drops every record
/// that overlaps a matrix it returns: those matrices are alive, so such a record is stale.
/// `commit_ldes` receives only `get_quotient_ldes`' matrices, and finds only their records.
/// An empty matrix is never recorded: empty values share one dangling address.
pub(crate) mod deferred {
    extern crate std;

    use alloc::vec::Vec;
    use core::ops::Range;
    use std::sync::{Mutex, PoisonError};

    use p3_matrix::dense::RowMajorMatrix;

    struct Record {
        bytes: Range<usize>,
        width: usize,
        shift: u64,
    }

    static RECORDS: Mutex<Vec<Record>> = Mutex::new(Vec::new());

    fn bytes<T>(m: &RowMajorMatrix<T>) -> Range<usize> {
        let start = m.values.as_ptr() as usize;
        start..start + size_of_val(m.values.as_slice())
    }

    /// Records the chunks among `returned` that have a domain shift, after dropping every
    /// record that overlaps any of `returned`.
    pub(crate) fn record<'a, T: 'a>(
        returned: impl IntoIterator<Item = (&'a RowMajorMatrix<T>, Option<u64>)>,
    ) {
        let returned: Vec<_> = returned.into_iter().collect();
        let mut records = RECORDS.lock().unwrap_or_else(PoisonError::into_inner);
        records.retain(|r| {
            returned.iter().all(|(m, _)| {
                let b = bytes(m);
                b.end <= r.bytes.start || r.bytes.end <= b.start
            })
        });
        for (m, shift) in returned {
            if let Some(shift) = shift
                && !m.values.is_empty()
            {
                records.push(Record {
                    bytes: bytes(m),
                    width: m.width,
                    shift,
                });
            }
        }
    }

    /// The domain shift recorded for `m`, removing its record.
    pub(crate) fn take<T>(m: &RowMajorMatrix<T>) -> Option<u64> {
        if m.values.is_empty() {
            return None;
        }
        let key = bytes(m);
        let mut records = RECORDS.lock().unwrap_or_else(PoisonError::into_inner);
        let i = records
            .iter()
            .position(|r| r.bytes == key && r.width == m.width)?;
        Some(records.swap_remove(i).shift)
    }
}

extern crate std;

mod lazy {
    extern crate std;

    use alloc::sync::{Arc, Weak};
    use alloc::vec::Vec;
    use core::any::Any;
    use core::fmt;
    use core::ops::{Deref, Range};
    use core::sync::atomic::{AtomicUsize, Ordering};
    use std::cell::RefCell;

    use p3_field::PackedValue;
    use p3_matrix::Matrix;
    use p3_matrix::dense::RowMajorMatrix;

    /// Blocks each thread keeps. A Merkle layer that injects several matrices reads one block of
    /// each at a time; eight covers every tree the batch layers commit.
    pub const CACHE_BLOCKS: usize = 8;

    static NEXT_ID: AtomicUsize = AtomicUsize::new(1);

    type Block = Arc<dyn Any + Send + Sync>;

    /// A cached block: its matrix's id, its index and values, and whether the matrix exists
    /// (a weak handle on its coefficients).
    struct Cached {
        id: usize,
        block: usize,
        values: Block,
        matrix: Weak<dyn Any + Send + Sync>,
    }

    std::thread_local! {
        /// Most recent first.
        static CACHE: RefCell<Vec<Cached>> = const { RefCell::new(Vec::new()) };
    }

    /// Evaluates the coefficients on a coset: `(coefficients, shift) ->` the evaluations on
    /// `shift·H` in bit-reversed row order, by the PCS's own coset DFT.
    pub type CosetDft<T> = Arc<dyn Fn(RowMajorMatrix<T>, T) -> RowMajorMatrix<T> + Send + Sync>;

    /// An LDE kept as its polynomial coefficients (see the module documentation).
    pub struct LazyLde<T> {
        id: usize,
        coeffs: Arc<RowMajorMatrix<T>>,
        /// `log2` of the LDE height.
        log_height: usize,
        /// `s_b` for each block `b`, in block order.
        shifts: Arc<Vec<T>>,
        dft: CosetDft<T>,
    }

    impl<T> Clone for LazyLde<T> {
        fn clone(&self) -> Self {
            Self {
                id: self.id,
                coeffs: self.coeffs.clone(),
                log_height: self.log_height,
                shifts: self.shifts.clone(),
                dft: self.dft.clone(),
            }
        }
    }

    impl<T> Drop for LazyLde<T> {
        /// The last handle drops this thread's blocks of the matrix (other threads drop theirs
        /// before they next compute a block).
        fn drop(&mut self) {
            if Arc::strong_count(&self.coeffs) == 1 {
                let id = self.id;
                let _ = CACHE.try_with(|cache| {
                    if let Ok(mut cache) = cache.try_borrow_mut() {
                        cache.retain(|c| c.id != id);
                    }
                });
            }
        }
    }

    impl<T> fmt::Debug for LazyLde<T> {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.debug_struct("LazyLde")
                .field("log_height", &self.log_height)
                .field(
                    "coeff_rows",
                    &self.coeffs.values.len().checked_div(self.coeffs.width),
                )
                .field("width", &self.coeffs.width)
                .finish()
        }
    }

    impl<T: Copy + Default + Send + Sync + 'static> LazyLde<T> {
        /// `coeffs`: one column per polynomial, `2^k` rows. `shifts[b]`: the coset of block `b`
        /// (`2^(log_height - k)` of them).
        pub fn new(
            coeffs: RowMajorMatrix<T>,
            log_height: usize,
            shifts: Vec<T>,
            dft: CosetDft<T>,
        ) -> Self {
            let rows = coeffs.values.len() / coeffs.width.max(1);
            assert!(rows.is_power_of_two());
            assert_eq!(shifts.len() * rows, 1 << log_height, "one shift per block");
            Self {
                id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
                coeffs: Arc::new(coeffs),
                log_height,
                shifts: Arc::new(shifts),
                dft,
            }
        }

        pub fn width(&self) -> usize {
            self.coeffs.width
        }

        pub const fn height(&self) -> usize {
            1 << self.log_height
        }

        fn block_rows(&self) -> usize {
            self.height() / self.shifts.len()
        }

        /// Block `b`, from this thread's cache or computed now.
        fn block(&self, b: usize) -> Arc<Vec<T>> {
            let hit = CACHE.with_borrow_mut(|cache| {
                let i = cache.iter().position(|c| c.id == self.id && c.block == b)?;
                let entry = cache.remove(i);
                let values = entry.values.clone();
                cache.insert(0, entry);
                Some(values)
            });
            let values = hit.unwrap_or_else(|| {
                CACHE.with_borrow_mut(|cache| cache.retain(|c| c.matrix.strong_count() > 0));
                let evals = (self.dft)((*self.coeffs).clone(), self.shifts[b]);
                let values: Block = Arc::new(evals.values);
                let matrix: Weak<RowMajorMatrix<T>> = Arc::downgrade(&self.coeffs);
                let matrix: Weak<dyn Any + Send + Sync> = matrix;
                CACHE.with_borrow_mut(|cache| {
                    cache.insert(
                        0,
                        Cached {
                            id: self.id,
                            block: b,
                            values: values.clone(),
                            matrix,
                        },
                    );
                    cache.truncate(CACHE_BLOCKS);
                });
                values
            });
            values.downcast::<Vec<T>>().expect("block type")
        }

        /// Values `start..end` of row `r`.
        pub fn slice(&self, r: usize, start: usize, end: usize) -> BlockSlice<T> {
            let rows = self.block_rows();
            let w = self.width();
            let block = self.block(r / rows);
            let base = (r % rows) * w;
            BlockSlice {
                block,
                range: base + start..base + end,
            }
        }

        /// Rows `rows`, if they lie in one block.
        pub fn contiguous(&self, rows: Range<usize>) -> Option<BlockSlice<T>> {
            let per = self.block_rows();
            if rows.is_empty()
                || rows.end > self.height()
                || rows.start / per != (rows.end - 1) / per
            {
                return None;
            }
            let w = self.width();
            let block = self.block(rows.start / per);
            let base = (rows.start % per) * w;
            Some(BlockSlice {
                block,
                range: base..base + rows.len() * w,
            })
        }

        /// Rows `rows` as an owned matrix.
        pub fn rows(&self, rows: Range<usize>) -> RowMajorMatrix<T> {
            let w = self.width();
            let per = self.block_rows();
            let mut values = Vec::with_capacity(rows.len() * w);
            let mut r = rows.start;
            while r < rows.end {
                let end = rows.end.min((r / per + 1) * per);
                values.extend_from_slice(&self.contiguous(r..end).expect("one block"));
                r = end;
            }
            RowMajorMatrix::new(values, w)
        }
    }

    impl<T: Copy + Default + Send + Sync + 'static> Matrix<T> for LazyLde<T> {
        fn width(&self) -> usize {
            self.coeffs.width
        }
        fn height(&self) -> usize {
            1 << self.log_height
        }
        unsafe fn row_subslice_unchecked(
            &self,
            r: usize,
            start: usize,
            end: usize,
        ) -> impl Deref<Target = [T]> {
            self.slice(r, start, end)
        }
    }

    /// A run of values inside one cached block.
    pub struct BlockSlice<T> {
        block: Arc<Vec<T>>,
        range: Range<usize>,
    }

    impl<T> Deref for BlockSlice<T> {
        type Target = [T];
        fn deref(&self) -> &[T] {
            &self.block[self.range.clone()]
        }
    }

    impl<T: Copy + Send + Sync> BlockSlice<T> {
        pub fn into_values(self) -> BlockValues<T> {
            BlockValues {
                pos: self.range.start,
                end: self.range.end,
                block: self.block,
            }
        }

        /// As `DenseMatrix::horizontally_packed_row`.
        pub fn packed<P: PackedValue<Value = T>>(
            self,
        ) -> (
            impl Iterator<Item = P> + Send + Sync,
            impl Iterator<Item = T> + Send + Sync,
        ) {
            let n = self.range.len() / P::WIDTH * P::WIDTH;
            let split = self.range.start + n;
            let head = BlockSlice {
                block: self.block.clone(),
                range: self.range.start..split,
            };
            let tail = BlockValues {
                pos: split,
                end: self.range.end,
                block: self.block,
            };
            let mut values = head.into_values();
            let packed = (0..n / P::WIDTH).map(move |_| P::from_fn(|_| values.next().unwrap()));
            (packed, tail)
        }

        /// As `padded_horizontally_packed_row`: the row packed, the last pack padded with zeros.
        pub fn padded<P: PackedValue<Value = T>>(self) -> impl Iterator<Item = P> + Send + Sync
        where
            T: Default,
        {
            let packs = self.range.len().div_ceil(P::WIDTH);
            let mut values = self.into_values();
            (0..packs).map(move |_| P::from_fn(|_| values.next().unwrap_or_default()))
        }
    }

    /// The values of a [`BlockSlice`], by value.
    pub struct BlockValues<T> {
        block: Arc<Vec<T>>,
        pos: usize,
        end: usize,
    }

    impl<T: Copy> Iterator for BlockValues<T> {
        type Item = T;
        fn next(&mut self) -> Option<T> {
            (self.pos < self.end).then(|| {
                self.pos += 1;
                self.block[self.pos - 1]
            })
        }
        fn size_hint(&self) -> (usize, Option<usize>) {
            let n = self.end - self.pos;
            (n, Some(n))
        }
    }
}
