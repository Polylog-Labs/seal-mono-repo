use std::{env, fs, os::unix::fs::PermissionsExt, path::Path, process::Command};

/// `make run` from either Makefile starts the service itself with the saved environment path and
/// this checkout's run. A saved `INTENT_RUNNER`, which can name files that no longer exist, is not used.
#[test]
fn make_run_starts_the_service_with_saved_host_settings() {
    let root = env::temp_dir().join(format!("seal-launcher-{}", rand::random::<u64>()));
    let service = root.join("intent-service-rs");
    let binary = service.join("target/release/seal-intent-service");
    fs::create_dir_all(binary.parent().unwrap()).unwrap();
    let source = Path::new(env!("CARGO_MANIFEST_DIR"));
    fs::copy(source.join("../Makefile"), root.join("Makefile")).unwrap();
    for name in ["Makefile", "run.sh"] {
        fs::copy(source.join(name), service.join(name)).unwrap();
    }
    fs::write(
        &binary,
        r#"#!/bin/sh
set -eu
if [ "$3" = mirror-build-target ]; then
    test "$1" = --env && test -f "$2" && test "$SEAL_TESTNET_RUN" = "$PWD/config/sepolia" || exit 1
    echo testnet
    exit 0
fi
if [ "$3" = run ]; then
    test "$SEAL_COMMIT" = "$(git rev-parse HEAD)" || exit 1
    test "$SEAL_SITE_LOCAL" = "$PWD/.local/mirrors/testnet" || exit 1
fi
printf 'run=%s\n' "${SEAL_TESTNET_RUN:-}"
printf '%s\n' "$@"
"#,
    )
    .unwrap();
    // Only the fixed target and public paths should reach the wallet build.
    fs::create_dir_all(root.join("scripts/mirror")).unwrap();
    fs::write(
        root.join("scripts/mirror/prepare.sh"),
        r#"#!/bin/sh
set -eu
test "$1" = testnet
test "$2" = "$PWD/config/sepolia"
test "$3" = "$PWD/.local/mirrors"
test -z "${PRIVATE_FIXTURE:-}${INTENT_ENV_FILE:-}${SEAL_TESTNET_RUN:-}"
printf '%s/%s\n' "$3" "$1"
"#,
    )
    .unwrap();
    let runner = root.join("host runner");
    fs::write(&runner, "#!/bin/sh\necho runner used >&2\nexit 1\n").unwrap();
    for path in [&binary, &runner] {
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let private_env = root.join("host private.env");
    fs::write(&private_env, "").unwrap();
    fs::write(
        service.join(".runtime.mk"),
        format!(
            "INTENT_ENV_FILE := {}\nINTENT_RUNNER := {}\n",
            private_env.display(),
            runner.display()
        ),
    )
    .unwrap();
    // Health reports this exact revision even with an unrelated inherited label.
    for args in [
        &["init", "-q"][..],
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "--allow-empty",
            "--no-gpg-sign",
            "-qm",
            "launcher fixture",
        ],
    ] {
        assert!(
            Command::new("git")
                .args(args)
                .current_dir(&root)
                .status()
                .unwrap()
                .success()
        );
    }
    // The launcher names the run from the working directory, with symlinks resolved.
    let selected = root.canonicalize().unwrap().join("config/sepolia");
    // The root Makefile builds the service and `seal`, the wallet it proves with.
    let builds = [
        (
            &root,
            &["-o", "intent-build", "-o", "seal-cli", "-o", "seal-stark"][..],
        ),
        (&service, &["-o", "build"][..]),
    ];
    for (cwd, skip_builds) in builds {
        for (target, subsidy, dispenser, flag) in [
            ("run", "0", None, "--testnet-if-supported\n"),
            ("run", "1", None, "--testnet-if-supported\n--subsidize\n"),
            ("run", "0", Some("0"), ""),
            ("run", "1", Some("0"), "--subsidize\n"),
            ("run-testnet", "0", None, "--testnet\n"),
            ("run-testnet", "1", None, "--testnet\n--subsidize\n"),
        ] {
            let result = Command::new("make")
                .arg("--no-print-directory")
                .args(skip_builds)
                .arg(target)
                .arg(format!("SUBSIDIZE={subsidy}"))
                .env_remove("DISPENSER")
                .args(dispenser.map(|value| format!("DISPENSER={value}")))
                .current_dir(cwd)
                .env("SEAL_COMMIT", "old")
                .env("PRIVATE_FIXTURE", "must not reach the build")
                .env_remove("INTENT_RUNNER")
                .env_remove("SEAL_TESTNET_RUN")
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
            let env = private_env.display();
            let run = selected.display();
            assert_eq!(
                String::from_utf8(result.stdout).unwrap(),
                format!(
                    "run={run}\n--env\n{env}\nprepare-run\nrun=\n--env\n{env}\npostgres\nrun={run}\n--env\n{env}\nrun\n{flag}"
                )
            );
        }
    }
    // `make reset` runs that command alone, with the same environment and run.
    let result = Command::new("make")
        .args(["--no-print-directory", "-o", "intent-build", "reset"])
        .arg("INTENT_RESET_FLAGS=--execute --mainnet")
        .current_dir(&root)
        .env_remove("SEAL_TESTNET_RUN")
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let (env, run) = (private_env.display(), selected.display());
    assert_eq!(
        String::from_utf8(result.stdout).unwrap(),
        format!("run={run}\n--env\n{env}\nreset\n--execute\n--mainnet\n")
    );
    fs::remove_dir_all(root).unwrap();
}
