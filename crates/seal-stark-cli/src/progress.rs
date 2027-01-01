//! Terminal output of `seal-stark demo-batch`: the machine line, a process monitor (peak RSS and CPU,
//! sampled with `ps`), and a live level view of the aggregation tree ([`TreeView`]).
//!
//! On a terminal the view redraws in place (ANSI cursor moves; colour unless `NO_COLOR`);
//! otherwise it prints each layer once it is complete, then the whole tree.

use std::env;
use std::fs;
use std::io::{self, IsTerminal, Write};
use std::process::{self, Command};
use std::sync::Mutex;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use seal_agg::batch::{Event, Layer};
use seal_agg::child::{Child, Transact};

/// Interval between two process samples.
const SAMPLE_INTERVAL: Duration = Duration::from_millis(500);
/// Columns between two leaf glyphs.
const SPACING: usize = 2;
/// Leave room for "Merge 1" and the progress count before the tree.
const LABEL_WIDTH: usize = 7;
const PREFIX: usize = LABEL_WIDTH + 8;
/// Peak line before the first sample.
const NO_PEAKS: &str = "Peak RSS - · Peak CPU -";

/// Output of a command, trimmed, if it ran and succeeded.
fn command(program: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(program)
        .args(args)
        .env("LC_ALL", "C")
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

/// `bytes` in GiB or MiB.
pub fn memory_size(bytes: u64) -> String {
    if bytes >= 1 << 30 {
        format!("{:.1} GiB", bytes as f64 / (1u64 << 30) as f64)
    } else {
        format!("{:.1} MiB", bytes as f64 / (1u64 << 20) as f64)
    }
}

/// `n` with comma thousands separators.
pub fn thousands(n: u64) -> String {
    let s = n.to_string();
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// The machine a demo runs on.
pub struct Machine {
    pub cpu: String,
    pub threads: usize,
    pub ram: Option<u64>,
}

impl Machine {
    /// CPU model and RAM from `sysctl` (macOS) or `/proc` (Linux); threads as rayon sees them.
    pub fn detect() -> Self {
        let cpuinfo = || {
            let s = fs::read_to_string("/proc/cpuinfo").ok()?;
            s.lines()
                .find(|l| l.starts_with("model name"))
                .and_then(|l| l.split(':').nth(1))
                .map(|m| m.trim().to_owned())
        };
        let meminfo = || {
            let s = fs::read_to_string("/proc/meminfo").ok()?;
            let kb: u64 = s
                .lines()
                .find(|l| l.starts_with("MemTotal:"))?
                .split_whitespace()
                .nth(1)?
                .parse()
                .ok()?;
            Some(kb * 1024)
        };
        let threads = env::var("RAYON_NUM_THREADS")
            .ok()
            .and_then(|n| n.parse().ok())
            .filter(|n| *n > 0)
            .or_else(|| thread::available_parallelism().ok().map(|n| n.get()))
            .unwrap_or(1);
        Machine {
            cpu: command("sysctl", &["-n", "machdep.cpu.brand_string"])
                .or_else(cpuinfo)
                .unwrap_or_else(|| env::consts::ARCH.to_owned()),
            threads,
            ram: command("sysctl", &["-n", "hw.memsize"])
                .and_then(|s| s.parse().ok())
                .or_else(meminfo),
        }
    }

    pub fn print(&self) {
        println!("  CPU   {} ({} prover threads)", self.cpu, self.threads);
        println!(
            "  RAM   {}",
            self.ram.map_or_else(
                || "unavailable".into(),
                |b| format!("{} total", memory_size(b))
            )
        );
    }
}

/// Peak resident memory and CPU use of this process, as sampled.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Peaks {
    pub rss: Option<u64>,
    /// Percent of one core over a sample interval.
    pub cpu: Option<f64>,
}

impl Peaks {
    /// One line for the live view.
    pub fn status_line(&self) -> String {
        format!(
            "Peak RSS {} · Peak CPU {}",
            self.rss.map_or_else(|| "-".into(), memory_size),
            self.cpu.map_or_else(|| "-".into(), |p| format!("{p:.0}%"))
        )
    }

    /// The summary block.
    pub fn print(&self) {
        println!("\nProcess resources");
        println!(
            "  Peak RSS     {} (resident; sampled every {} ms)",
            self.rss.map_or_else(|| "unavailable".into(), memory_size),
            SAMPLE_INTERVAL.as_millis()
        );
        println!(
            "  Peak CPU     {} (100% = one core)",
            self.cpu
                .map_or_else(|| "unavailable".into(), |p| format!("{p:.0}%"))
        );
        let (written, _, peak) = crate::scratch::bytes();
        if written > 0 {
            println!(
                "  Scratch      {} mapped at most, {} written (files the kernel can page out)",
                memory_size(peak),
                memory_size(written)
            );
        }
    }
}

/// `ps` CPU time (`[[dd-]hh:]mm:ss[.cc]`) in seconds.
fn cpu_seconds(s: &str) -> Option<f64> {
    let (days, rest) = match s.split_once('-') {
        Some((d, r)) => (d.parse::<f64>().ok()?, r),
        None => (0.0, s),
    };
    rest.split(':')
        .try_fold(0.0, |acc, part| {
            Some(acc * 60.0 + part.parse::<f64>().ok()?)
        })
        .map(|t| t + days * 86_400.0)
}

/// Resident set size (bytes) and CPU time (seconds) of this process, from `ps`.
fn sample() -> Option<(u64, f64)> {
    let out = command(
        "ps",
        &["-o", "rss=,time=", "-p", &process::id().to_string()],
    )?;
    let mut it = out.split_whitespace();
    let rss = it.next()?.parse::<u64>().ok()? * 1024;
    Some((rss, cpu_seconds(it.next()?)?))
}

/// Samples the process every [`SAMPLE_INTERVAL`] on its own thread until finished.
pub struct ProcessMonitor {
    worker: Option<(Sender<()>, JoinHandle<Peaks>)>,
}

impl ProcessMonitor {
    /// Starts sampling; `on_sample` gets the peaks so far after every sample.
    pub fn start(on_sample: impl Fn(Peaks) + Send + 'static) -> Self {
        let (stop, rx) = mpsc::channel::<()>();
        let worker = thread::spawn(move || {
            let mut peaks = Peaks::default();
            let mut previous = sample().map(|(_, cpu)| (Instant::now(), cpu));
            loop {
                let finished = rx.recv_timeout(SAMPLE_INTERVAL) != Err(RecvTimeoutError::Timeout);
                if let Some((rss, cpu)) = sample() {
                    let now = Instant::now();
                    peaks.rss = Some(peaks.rss.map_or(rss, |r| r.max(rss)));
                    if let Some((then, last)) = previous {
                        let wall = now.duration_since(then).as_secs_f64();
                        if wall > 0.0 {
                            let pct = 100.0 * (cpu - last).max(0.0) / wall;
                            peaks.cpu = Some(peaks.cpu.map_or(pct, |p| p.max(pct)));
                        }
                    }
                    previous = Some((now, cpu));
                }
                if finished {
                    return peaks;
                }
                on_sample(peaks);
            }
        });
        Self {
            worker: Some((stop, worker)),
        }
    }

    /// Stops sampling and returns the peaks.
    pub fn finish(mut self) -> Peaks {
        self.stop().unwrap_or_default()
    }

    fn stop(&mut self) -> Option<Peaks> {
        let (stop, worker) = self.worker.take()?;
        drop(stop);
        worker.join().ok()
    }
}

impl Drop for ProcessMonitor {
    fn drop(&mut self) {
        self.stop();
    }
}

/// State of one node of the tree.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Node {
    Waiting,
    Proving,
    Done,
    Padding,
}

impl Node {
    fn glyph(self) -> char {
        match self {
            Node::Waiting => '·',
            Node::Proving => '◇',
            Node::Done => '●',
            Node::Padding => '○',
        }
    }

    fn finished(self) -> bool {
        matches!(self, Node::Done | Node::Padding)
    }
}

/// The compact view shows coverage. `--explain` shows each proof's public statement.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum TreeMode {
    Compact,
    Explain,
}

impl TreeMode {
    /// Keep setup, the tree and timing summaries consistent.
    pub fn label(self, layer: Layer) -> String {
        match layer {
            Layer::Level(k) => format!("Merge {k}"),
            Layer::Digest if self == Self::Explain => "Digest".into(),
            Layer::Digest => "Hash".into(),
            Layer::Wrap => "Wrap".into(),
            Layer::Root => "Root".into(),
        }
    }
}

/// One row of the view: the inputs, a merge round or a final stage.
struct Row {
    label: String,
    nodes: Vec<Node>,
    /// Seconds of the row's proved nodes.
    secs: f64,
    note: String,
    /// ANSI colour.
    color: &'static str,
}

/// The rows of a tree over `slots` slots: the slots (already proved by the clients), levels
/// L1..L(log2 slots), then K, W and R.
fn rows(slots: usize, real: usize, client_secs: f64, mode: TreeMode) -> Vec<Row> {
    let depth = slots.trailing_zeros() as usize;
    let mut rows = vec![Row {
        label: "Inputs".into(),
        nodes: (0..slots)
            .map(|i| if i < real { Node::Done } else { Node::Padding })
            .collect(),
        secs: client_secs,
        note: if mode == TreeMode::Explain {
            format!("ZK-STARK · {} PVs", Transact::SLOT_PV)
        } else if real == slots {
            format!("{real} wallet proofs")
        } else {
            let wallets = if real == 1 { "wallet" } else { "wallets" };
            format!("{real} {wallets}, {} padded", slots - real)
        },
        color: "\x1b[36m",
    }];
    for k in 1..=depth {
        let span = 1 << k;
        rows.push(Row {
            label: mode.label(Layer::Level(k)),
            nodes: vec![Node::Waiting; slots >> k],
            secs: 0.0,
            note: match mode {
                TreeMode::Compact => format!("{span} slots per proof"),
                TreeMode::Explain if k == 1 => "H(H(PV_L) ‖ H(PV_R))".into(),
                TreeMode::Explain => format!("H(L ‖ R) · {span} slots"),
            },
            color: if k == 1 { "\x1b[33m" } else { "\x1b[35m" },
        });
    }
    for (layer, compact, explain) in [
        (Layer::Digest, "All slots in order", "D = Keccak256(B)"),
        (Layer::Wrap, "Prepare for the root", "Poseidon1 STARK · D"),
        (Layer::Root, "Final batch proof", "Keccak-256 STARK · D"),
    ] {
        rows.push(Row {
            label: mode.label(layer),
            nodes: vec![Node::Waiting],
            secs: 0.0,
            note: match mode {
                TreeMode::Compact => compact.into(),
                TreeMode::Explain => explain.into(),
            },
            color: "\x1b[32m",
        });
    }
    rows
}

/// Column of node `index` of tree level `level` over `leaves` leaves (a parent centred over its
/// children).
fn position(leaves: usize, level: usize, index: usize) -> usize {
    let span = 1 << level;
    let start = index * span;
    let width = span.min(leaves - start);
    start * SPACING + (width - 1) * SPACING / 2
}

/// The lines of the tree: one per row, a connector line between rows.
fn render(rows: &[Row], color: bool) -> Vec<String> {
    let leaves = rows[0].nodes.len();
    let depth = leaves.trailing_zeros() as usize;
    let width = position(leaves, 0, leaves - 1) + 1;
    let root = position(leaves, depth, 0);
    let mut lines = Vec::new();
    for (r, row) in rows.iter().enumerate() {
        let level = r.min(depth);
        if r > 0 {
            let mut edges = vec![' '; width];
            if r <= depth {
                for i in 0..row.nodes.len() {
                    let left = position(leaves, r - 1, 2 * i);
                    let right = position(leaves, r - 1, 2 * i + 1);
                    edges[left] = '└';
                    edges[left + 1..right].fill('─');
                    edges[right] = '┘';
                    edges[position(leaves, r, i)] = '┬';
                }
            } else {
                edges[root] = '│';
            }
            let e: String = edges.into_iter().collect();
            lines.push(format!("{:PREFIX$}{}", "", e.trim_end()));
        }
        let mut marks = vec![' '; width];
        for (i, n) in row.nodes.iter().enumerate() {
            marks[position(leaves, level, i)] = n.glyph();
        }
        let done = row.nodes.iter().filter(|n| n.finished()).count();
        let secs = if done > 0 && row.secs > 0.0 {
            format!("{:>7.2} s", row.secs)
        } else {
            format!("{:>9}", "")
        };
        let text = format!(
            "{:<LABEL_WIDTH$} {:>2}/{:<2}  {}  {secs}  {}",
            row.label,
            done,
            row.nodes.len(),
            marks.into_iter().collect::<String>(),
            row.note
        );
        lines.push(if color {
            format!("{}{text}\x1b[0m", row.color)
        } else {
            text
        });
    }
    lines
}

/// The row of a layer, for a tree of `depth` levels.
fn row_of(layer: Layer, depth: usize) -> usize {
    match layer {
        Layer::Level(k) => k,
        Layer::Digest => depth + 1,
        Layer::Wrap => depth + 2,
        Layer::Root => depth + 3,
    }
}

struct ViewState {
    rows: Option<Vec<Row>>,
    status: String,
    peaks: String,
    /// Lines of the live region now on screen (redrawn in place).
    drawn: usize,
    start: Instant,
}

/// Live output of the aggregation: permanent lines ([`TreeView::log`]) above a live region of
/// the tree, a status line and the peak line.
pub struct TreeView {
    slots: usize,
    mode: TreeMode,
    state: Mutex<ViewState>,
    interactive: bool,
    color: bool,
}

impl TreeView {
    pub fn new(slots: usize, mode: TreeMode) -> Self {
        let terminal = io::stdout().is_terminal() && env::var("TERM").as_deref() != Ok("dumb");
        let color = terminal && env::var_os("NO_COLOR").is_none_or(|v| v.is_empty());
        Self::with(slots, mode, terminal, color)
    }

    fn with(slots: usize, mode: TreeMode, interactive: bool, color: bool) -> Self {
        Self {
            slots,
            mode,
            state: Mutex::new(ViewState {
                rows: None,
                status: String::new(),
                peaks: NO_PEAKS.into(),
                drawn: 0,
                start: Instant::now(),
            }),
            interactive,
            color,
        }
    }

    /// Prints `line` above the live region.
    fn log(&self, line: &str) {
        let mut s = self.state.lock().unwrap();
        if self.interactive {
            let mut lines = vec![line.to_owned()];
            lines.extend(self.live(&s));
            self.draw(&mut s, lines, 1);
        } else {
            println!("{line}");
        }
    }

    /// Sets the status line (live only).
    fn status(&self, msg: &str) {
        let mut s = self.state.lock().unwrap();
        s.status = msg.to_owned();
        if self.interactive {
            let lines = self.live(&s);
            self.draw(&mut s, lines, 0);
        }
    }

    /// Report circuit preparation separately from proving each row.
    pub fn setup_event(&self, e: Event) {
        match e {
            Event::Start(layer, _) => self.status(&format!("Preparing {}", self.mode.label(layer))),
            Event::Done(layer, _, secs) => {
                let label = self.mode.label(layer);
                self.log(&format!(
                    "  {label:<LABEL_WIDTH$} circuit ready {secs:>6.2} s"
                ));
            }
            Event::Padding(..) => {}
        }
    }

    /// Shows the tree, the slots already proved in `client_secs`; the elapsed time restarts.
    pub fn show_tree(&self, real: usize, client_secs: f64) {
        let mut s = self.state.lock().unwrap();
        if self.interactive && s.drawn > 0 {
            // Clear the status and peak lines of the previous phase.
            print!("\x1b[{}A\r\x1b[J", s.drawn);
            s.drawn = 0;
        }
        println!("\nProof tree   · waiting   ◇ proving   ● proved   ○ padding");
        s.rows = Some(rows(self.slots, real, client_secs, self.mode));
        s.start = Instant::now();
        if self.interactive {
            let lines = self.live(&s);
            self.draw(&mut s, lines, 0);
        }
    }

    /// Records an aggregation event.
    pub fn event(&self, e: Event) {
        let mut s = self.state.lock().unwrap();
        let depth = self.slots.trailing_zeros() as usize;
        let (layer, index, node, verb) = match e {
            Event::Start(l, i) => (l, i, Node::Proving, "Proving"),
            Event::Done(l, i, _) => (l, i, Node::Done, "Proved"),
            Event::Padding(l, i) => (l, i, Node::Padding, "Reusing padding for"),
        };
        let r = row_of(layer, depth);
        let Some(rows) = s.rows.as_mut() else { return };
        let row = &mut rows[r];
        row.nodes[index] = node;
        if let Event::Done(_, _, secs) = e {
            row.secs += secs;
        }
        let complete = row.nodes.iter().all(|n| n.finished());
        let status = format!("{verb}  {}  {}/{}", row.label, index + 1, row.nodes.len());
        let line = (complete && node != Node::Proving).then(|| {
            // Row r is line 2r of the render (a connector before every row but the first).
            render(rows, false).swap_remove(2 * r)
        });
        s.status = status;
        if self.interactive {
            let lines = self.live(&s);
            self.draw(&mut s, lines, 0);
        } else if let Some(line) = line {
            println!("{line}");
        }
    }

    /// Replaces the peak line (called by the process monitor).
    pub fn update_peaks(&self, peaks: &Peaks) {
        let mut s = self.state.lock().unwrap();
        s.peaks = peaks.status_line();
        if self.interactive && s.drawn > 0 {
            let line = self.peak_line(&s);
            print!("\x1b[1A\r\x1b[2K{line}\n");
            let _ = io::stdout().flush();
        }
    }

    /// Draws the tree a last time with `status` and leaves it on screen.
    pub fn finish(&self, status: &str) {
        let mut s = self.state.lock().unwrap();
        s.status = status.to_owned();
        if self.interactive {
            let lines = self.live(&s);
            self.draw(&mut s, lines, 0);
        } else if let Some(rows) = &s.rows {
            for l in render(rows, false) {
                println!("{l}");
            }
            println!("{status}");
        }
        s.drawn = 0;
        s.rows = None;
    }

    fn peak_line(&self, s: &ViewState) -> String {
        format!("{} · {:.0} s", s.peaks, s.start.elapsed().as_secs_f64())
    }

    /// The live region: the tree (once shown), the status line and the peak line.
    fn live(&self, s: &ViewState) -> Vec<String> {
        let mut lines = s
            .rows
            .as_ref()
            .map(|r| render(r, self.color))
            .unwrap_or_default();
        lines.push(s.status.clone());
        lines.push(self.peak_line(s));
        lines
    }

    /// Replaces the live region by `lines`, of which the first `permanent` stay above it.
    fn draw(&self, s: &mut ViewState, lines: Vec<String>, permanent: usize) {
        let mut out = io::stdout().lock();
        if s.drawn > 0 {
            let _ = write!(out, "\x1b[{}A\r", s.drawn);
        }
        for l in &lines {
            let _ = writeln!(out, "\x1b[2K{l}");
        }
        // Clear what remains of a taller previous region.
        let _ = write!(out, "\x1b[J");
        let _ = out.flush();
        s.drawn = lines.len() - permanent;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn eight_slots_render_as_a_tree_with_the_chain_below() {
        let mut r = rows(8, 8, 10.0, TreeMode::Compact);
        r[1].nodes = vec![Node::Done, Node::Done, Node::Proving, Node::Waiting];
        r[1].secs = 12.5;
        let lines: Vec<String> = render(&r, false)
            .into_iter()
            .map(|l| l.trim_end().to_owned())
            .collect();
        assert_eq!(
            lines,
            [
                "Inputs   8/8   ● ● ● ● ● ● ● ●    10.00 s  8 wallet proofs",
                "               └┬┘ └┬┘ └┬┘ └┬┘",
                "Merge 1  2/4    ●   ●   ◇   ·     12.50 s  2 slots per proof",
                "                └─┬─┘   └─┬─┘",
                "Merge 2  0/2      ·       ·                4 slots per proof",
                "                  └───┬───┘",
                "Merge 3  0/1          ·                    8 slots per proof",
                "                      │",
                "Hash     0/1          ·                    All slots in order",
                "                      │",
                "Wrap     0/1          ·                    Prepare for the root",
                "                      │",
                "Root     0/1          ·                    Final batch proof",
            ]
        );
    }

    #[test]
    fn sixteen_slots_fit_an_eighty_column_terminal() {
        for mode in [TreeMode::Compact, TreeMode::Explain] {
            for real in 1..=16 {
                let lines = render(&rows(16, real, 1.0, mode), false);
                assert!(lines.iter().all(|line| line.chars().count() < 80));
                assert_eq!(lines[0].matches('○').count(), 16 - real);
                assert_eq!(lines[0].matches('●').count(), real);
            }
        }
        assert_eq!(
            rows(16, 1, 1.0, TreeMode::Compact)[0].note,
            "1 wallet, 15 padded"
        );
        assert_eq!(
            rows(16, 8, 1.0, TreeMode::Compact)[0].note,
            "8 wallets, 8 padded"
        );
    }

    #[test]
    fn explain_shows_the_statement_of_each_proof() {
        let r = rows(4, 3, 1.0, TreeMode::Explain);
        let stages: Vec<_> = r
            .iter()
            .map(|row| (row.label.as_str(), row.note.as_str()))
            .collect();
        assert_eq!(
            stages,
            [
                ("Inputs", "ZK-STARK · 76 PVs"),
                ("Merge 1", "H(H(PV_L) ‖ H(PV_R))"),
                ("Merge 2", "H(L ‖ R) · 4 slots"),
                ("Digest", "D = Keccak256(B)"),
                ("Wrap", "Poseidon1 STARK · D"),
                ("Root", "Keccak-256 STARK · D"),
            ]
        );
    }

    #[test]
    fn events_fill_the_rows() {
        let v = TreeView::with(4, TreeMode::Compact, false, false);
        v.show_tree(2, 1.0);
        for e in [
            Event::Start(Layer::Level(1), 0),
            Event::Done(Layer::Level(1), 0, 2.0),
            Event::Padding(Layer::Level(1), 1),
            Event::Start(Layer::Level(2), 0),
            Event::Done(Layer::Level(2), 0, 3.0),
            Event::Done(Layer::Digest, 0, 1.0),
        ] {
            v.event(e);
        }
        let s = v.state.lock().unwrap();
        let rows = s.rows.as_ref().unwrap();
        assert_eq!(rows[1].nodes, [Node::Done, Node::Padding]);
        assert_eq!((rows[1].secs, rows[2].secs), (2.0, 3.0));
        assert_eq!(rows[3].nodes, [Node::Done]);
        assert_eq!(rows[4].nodes, [Node::Waiting]);
    }

    #[test]
    fn helpers() {
        assert_eq!(thousands(16_473_449), "16,473,449");
        assert_eq!(thousands(999), "999");
        assert_eq!(cpu_seconds("1:02.50"), Some(62.5));
        assert_eq!(cpu_seconds("01:00:01"), Some(3601.0));
        assert_eq!(cpu_seconds("1-00:00:00"), Some(86_400.0));
        assert_eq!(memory_size(3 << 29), "1.5 GiB");
    }

    #[test]
    fn the_monitor_samples_this_process() {
        let peaks = ProcessMonitor::start(|_| {}).finish();
        assert!(peaks.rss.is_some_and(|b| b > 0));
    }
}
