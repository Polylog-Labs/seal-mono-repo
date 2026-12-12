//! Process memory at aggregation boundaries (SPEC §B.5).

#[cfg(target_os = "macos")]
use libproc::pid_rusage::{RUsageInfoV4, pidrusage};

/// On macOS, footprint includes compressed pages. Linux reports current and peak RSS.
#[cfg(target_os = "macos")]
pub(crate) fn usage() -> String {
    pidrusage::<RUsageInfoV4>(std::process::id() as i32).map_or_else(
        |_| "memory=unavailable".into(),
        |r| {
            format!(
                "footprint_bytes={} rss_bytes={} peak_footprint_bytes={}",
                r.ri_phys_footprint, r.ri_resident_size, r.ri_lifetime_max_phys_footprint,
            )
        },
    )
}

#[cfg(target_os = "linux")]
pub(crate) fn usage() -> String {
    let Ok(status) = std::fs::read_to_string("/proc/self/status") else {
        return "memory=unavailable".into();
    };
    status
        .lines()
        .filter(|line| line.starts_with("VmRSS:") || line.starts_with("VmHWM:"))
        .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(crate) fn usage() -> String {
    "memory=unavailable".into()
}
