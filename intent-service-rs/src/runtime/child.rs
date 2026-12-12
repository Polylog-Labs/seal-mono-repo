//! The relayer loads private settings into its environment. Each helper starts
//! with an empty environment and receives only the inputs for its own job.
use std::{env, process::Command};

#[derive(Clone, Copy)]
pub(crate) enum Helper {
    Mirror,
    Postgres,
    Prover,
    Setup,
}

impl Helper {
    fn settings(self) -> &'static [&'static str] {
        match self {
            Self::Mirror => &["HOME", "TMPDIR", "GOMEMLIMIT"],
            Self::Postgres => &[],
            // Keep the same memory policy on an operator's existing installation.
            Self::Prover => &[
                "TMPDIR",
                "SEAL_SCRATCH_MIN_BYTES",
                "SEAL_LAZY_LDE_MIN_BYTES",
                "SEAL_LAZY_LDE_LAYERS",
                "SEAL_ROOT_PRUNED_LAYERS",
            ],
            // The source instance's permitted database and RPC settings are
            // copied explicitly by setup_from_env, after clearing the environment.
            Self::Setup => &[
                "HOME",
                "TMPDIR",
                "SEAL_DEPLOYMENT_RUN",
                "SEAL_TESTNET_RUN",
                "SEAL_PG_BIN",
                "SEAL_MEASURED_GAS",
                "SEAL_SUBSIDIZE_TESTNET_GAS",
                "SEAL_BATCH_ROOT_KEY",
                "SEAL_STARK_BIN",
                "SEAL_CLI",
                "SEAL_COMMIT",
                "SSL_CERT_DIR",
                "SSL_CERT_FILE",
            ],
        }
    }

    pub(crate) fn prepare(self, command: &mut Command) {
        command.env_clear();
        for name in std::iter::once(&"PATH").chain(self.settings()) {
            if let Some(value) = env::var_os(name) {
                command.env(name, value);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helpers_do_not_inherit_the_relayer_environment() {
        // Use a fresh parent for the test values. Never mutate the environment
        // of the multithreaded test runner or print any environment values.
        if env::var_os("SEAL_CHILD_TEST_PARENT").is_none() {
            let result = Command::new(env::current_exe().unwrap())
                .args([
                    "--exact",
                    "runtime::child::tests::helpers_do_not_inherit_the_relayer_environment",
                ])
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .env("SEAL_CHILD_TEST_PARENT", "1")
                .env("SEAL_EXECUTOR_PRIVATE_KEY", "test")
                .env("SEAL_SOLVER_PRIVATE_KEY", "test")
                .env("SEAL_RESERVE_PRIVATE_KEY", "test")
                .env("SEAL_SUBMISSION_SEED", "test")
                .env("SEAL_DATABASE_URL", "test")
                .env("SEAL_LAZY_LDE_LAYERS", "all")
                .env("GOMEMLIMIT", "256MiB")
                .env("SEAL_DEPLOYMENT_RUN", "/run/test")
                .output()
                .unwrap();
            assert!(result.status.success());
            assert!(String::from_utf8_lossy(&result.stdout).contains("1 passed"));
            return;
        }
        for (helper, expected) in [
            (Helper::Postgres, "--"),
            (Helper::Mirror, "-256MiB-"),
            (Helper::Prover, "all--"),
            (Helper::Setup, "--/run/test"),
        ] {
            let mut command = Command::new("/bin/sh");
            helper.prepare(&mut command);
            let result = command.args(["-c", r#"
                test "$PATH" = "/usr/bin:/bin" || exit 1
                test -z "${SEAL_EXECUTOR_PRIVATE_KEY+x}${SEAL_SOLVER_PRIVATE_KEY+x}${SEAL_RESERVE_PRIVATE_KEY+x}" || exit 2
                test -z "${SEAL_DATABASE_URL+x}${SEAL_SUBMISSION_SEED+x}${SEAL_CHILD_TEST_PARENT+x}" || exit 3
                printf '%s-%s-%s' "$SEAL_LAZY_LDE_LAYERS" "$GOMEMLIMIT" "$SEAL_DEPLOYMENT_RUN"
            "#]).output().unwrap();
            assert!(result.status.success());
            assert_eq!(result.stdout, expected.as_bytes());
        }
    }
}
