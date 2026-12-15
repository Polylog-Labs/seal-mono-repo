//! The statement program repeats the same equations for many digest limbs.
//! Recover loops over those limbs so the emitted verifier fits under EIP-170.
//! Only memory addresses explicitly tagged by ProgramCode may vary. The order
//! of operations, including writes to shared slots, is unchanged.
use std::fmt::Write as _;

#[derive(Debug)]
struct Line<'a> {
    text: Vec<&'a str>,
    addresses: Vec<i64>,
}

impl<'a> Line<'a> {
    fn parse(line: &'a str) -> Self {
        let mut split = line.split('@');
        let mut text = vec![split.next().unwrap()];
        let mut addresses = vec![];
        while let Some(addr) = split.next() {
            let addr: i64 = addr.parse().expect("decimal memory address");
            assert_eq!(addr % 32, 0);
            addresses.push(addr);
            text.push(split.next().expect("missing address terminator"));
        }
        Self { text, addresses }
    }

    fn repeatable(&self) -> bool {
        let start = self.text[0].trim_start();
        !self.addresses.is_empty()
            && (start.starts_with("mstore(") || start.starts_with("A, B := macw("))
    }

    fn emit(&self, out: &mut String, next: Option<&Self>) {
        out.push_str(self.text[0]);
        for (i, &addr) in self.addresses.iter().enumerate() {
            let step = next.map_or(0, |s| (s.addresses[i] - addr) / 32);
            match step {
                0 => write!(out, "{addr:#x}").unwrap(),
                _ => {
                    let op = if step > 0 { "add" } else { "sub" };
                    let stride = step.unsigned_abs();
                    if stride == 1 {
                        write!(out, "{op}({addr:#x}, u)").unwrap();
                    } else {
                        write!(out, "{op}({addr:#x}, mul(u, {stride}))").unwrap();
                    }
                }
            }
            out.push_str(self.text[i + 1]);
        }
        out.push('\n');
    }

    fn follows(&self, first: &Self, second: &Self, i: usize) -> bool {
        self.text == first.text
            && self.text == second.text
            && self.addresses.iter().enumerate().all(|(k, addr)| {
                *addr == first.addresses[k] + i as i64 * (second.addresses[k] - first.addresses[k])
            })
    }
}

/// Pick the repeated block saving the most lines. A two-iteration loop rarely
/// pays for its induction variable, branch and computed memory addresses.
fn longest(lines: &[Line<'_>]) -> Option<(usize, usize)> {
    (1..=8.min(lines.len() / 3))
        .take_while(|&n| lines[n - 1].repeatable())
        .filter_map(|n| {
            let repeats = lines
                .chunks_exact(n)
                .enumerate()
                .skip(1)
                .take_while(|(i, block)| {
                    block
                        .iter()
                        .enumerate()
                        .all(|(j, l)| l.follows(&lines[j], &lines[n + j], *i))
                })
                .count()
                + 1;
            (repeats >= 3 && n * repeats >= 4).then_some((n, repeats))
        })
        .max_by_key(|&(n, repeats)| n * (repeats - 1))
}

pub(super) fn render(s: &str) -> String {
    let mut out = String::new();
    let code: Vec<_> = s.lines().map(Line::parse).collect();
    let mut lines = &code[..];
    while !lines.is_empty() {
        if let Some((n, repeats)) = longest(lines) {
            writeln!(
                out,
                "                for {{ let u := 0 }} lt(u, {}) {{ u := add(u, 32) }} {{",
                32 * repeats
            )
            .unwrap();
            for i in 0..n {
                out.push_str("    ");
                lines[i].emit(&mut out, Some(&lines[i + n]));
            }
            out.push_str("                }\n");
            lines = &lines[n * repeats..];
        } else {
            lines[0].emit(&mut out, None);
            lines = &lines[1..];
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::render;
    use std::fmt::Write as _;

    #[test]
    fn only_addresses_with_a_constant_stride_form_a_loop() {
        let mut s = String::new();
        for i in 0..5 {
            writeln!(
                s,
                "mstore(@{}@, add(mload(@{}@), 65536))",
                128 + 32 * i,
                512 - 64 * i
            )
            .unwrap();
        }
        s.push_str("mstore(@288@, add(mload(@224@), 65536))\n");
        let out = render(&s);
        assert!(out.contains("lt(u, 160)"));
        assert!(out.contains("mstore(add(0x80, u), add(mload(sub(0x200, mul(u, 2))), 65536))"));
        assert!(out.ends_with("mstore(0x120, add(mload(0xe0), 65536))\n"));
        assert!(!out.contains('@'));
    }
}
