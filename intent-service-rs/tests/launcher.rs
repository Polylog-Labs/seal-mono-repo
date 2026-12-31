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

#[test]
fn network_launcher_preserves_separate_files_and_uses_the_env_owner() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let env_dir = root.join("private networks");
    let service = root.join("intent-service-rs");
    let bin = service.join("target/release");
    let source = Path::new(env!("CARGO_MANIFEST_DIR"));
    fs::create_dir_all(&bin).unwrap();
    fs::create_dir_all(&env_dir).unwrap();
    fs::copy(source.join("../Makefile"), root.join("Makefile")).unwrap();
    fs::copy(source.join("networks.sh"), service.join("networks.sh")).unwrap();
    // Stub the binary and ownership checks. The launcher never touches a real service,
    // operating-system account or configuration directory in this test.
    let script = |name: &str, body: &str| {
        let path = bin.join(name);
        fs::write(&path, format!("#!/bin/sh\nset -eu\n{body}\n")).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    };
    script("id", "echo 1234");
    script(
        "stat",
        r#"case "$3" in
            */base.env) echo "${BASE_OWNER:-1234}" ;;
            .env) echo "1234:${REPO_MODE:-600}" ;;
            *) echo 1234 ;;
        esac"#,
    );
    script(
        "seal-intent-service",
        r#"
        if [ "${3:-}" = --mainnet-keys-stdin ]; then
            test "$(cat)" = "export SEAL_MAINNET_SOLVER_PRIVATE_KEY='fixture'"
            test -z "${repo_signers:-}${SEAL_MAINNET_SOLVER_PRIVATE_KEY:-}"
        fi
        printf '%s\n' "$@"
    "#,
    );
    for name in ["ethereum", "base", "sepolia"] {
        fs::write(env_dir.join(format!("{name}.env")), "").unwrap();
    }
    fs::write(
        service.join(".runtime.mk"),
        "INTENT_NETWORKS_DIR := private networks\n",
    )
    .unwrap();
    let launch = |action: &str, owner: &str, dispenser: &str| {
        Command::new("make")
            .args([
                "--no-print-directory",
                "-o",
                "intent-build",
                "-o",
                "seal-cli",
                "-o",
                "seal-stark",
                action,
                "SUBSIDIZE=1",
            ])
            .env(
                "PATH",
                format!("{}:{}", bin.display(), env::var("PATH").unwrap()),
            )
            .env_remove("SEAL_MAINNET_SOLVER_PRIVATE_KEY")
            .env(
                "REPO_MODE",
                if root.join("public").exists() {
                    "644"
                } else {
                    "600"
                },
            )
            .env("BASE_OWNER", owner)
            .arg(format!("DISPENSER={dispenser}"))
            .current_dir(&root)
            .output()
            .unwrap()
    };
    for (target, action, dispenser, flag) in [
        ("run", "run-all", "1", "--testnet-if-supported\n"),
        ("run-all", "run-all", "0", ""),
        ("check-all", "check-all", "1", "--testnet-if-supported\n"),
        ("simplify-env", "simplify-env", "0", ""),
    ] {
        let result = launch(target, "1234", dispenser);
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert_eq!(
            String::from_utf8(result.stdout).unwrap(),
            format!("{action}\n{}\n{flag}--subsidize\n", env_dir.display())
        );
    }
    // Only explicit mainnet entries reach stdin, even alongside legacy and unrelated keys.
    let repo = root.join(".env");
    fs::write(
        &repo,
        concat!(
            "DEPLOYER_KEY=unrelated\nSEAL_EXECUTOR_PRIVATE_KEY=legacy\n",
            "SEAL_SEPOLIA_SOLVER_PRIVATE_KEY=ignored\nUNRELATED=$(touch evaluated)\n",
            "export SEAL_MAINNET_SOLVER_PRIVATE_KEY='fixture'\n",
        ),
    )
    .unwrap();
    let result = launch("run-all", "1234", "1");
    assert!(result.status.success() && !root.join("evaluated").exists());
    assert_eq!(
        String::from_utf8(result.stdout).unwrap(),
        format!(
            "run-all\n{}\n--mainnet-keys-stdin\n--testnet-if-supported\n--subsidize\n",
            env_dir.display()
        )
    );
    fs::write(root.join("public"), "").unwrap();
    assert!(!launch("check-all", "1234", "1").status.success());
    fs::remove_file(root.join("public")).unwrap();
    fs::rename(&repo, root.join("saved")).unwrap();
    std::os::unix::fs::symlink(root.join("saved"), &repo).unwrap();
    assert!(!launch("check-all", "1234", "1").status.success());
    fs::remove_file(&repo).unwrap();
    for (owner, dispenser) in [("0", "1"), ("4321", "1"), ("1234", "x")] {
        assert!(!launch("check-all", owner, dispenser).status.success());
    }
    fs::remove_file(env_dir.join("sepolia.env")).unwrap();
    assert!(!launch("check-all", "1234", "1").status.success());

    // A brand new operator can get as far as the native preflight with
    // just the checkout .env. A partial installation must never do so.
    fs::rename(root.join("saved"), &repo).unwrap();
    assert!(!launch("check-all", "1234", "1").status.success());
    fs::rename(&env_dir, root.join("original")).unwrap();
    let result = launch("check-all", "1234", "1");
    assert!(result.status.success());
    assert!(String::from_utf8_lossy(&result.stdout).contains("--mainnet-keys-stdin"));
    assert!(!env_dir.exists());
    assert!(!launch("simplify-env", "1234", "1").status.success());

    // Only explicit multi-network targets default to the installed directory.
    fs::remove_file(service.join(".runtime.mk")).unwrap();
    for target in ["check-all", "run-all", "run"] {
        let plan = Command::new("make")
            .args([
                "-n",
                "-o",
                "intent-build",
                "-o",
                "seal-cli",
                "-o",
                "seal-stark",
                target,
            ])
            .env_remove("INTENT_NETWORKS_DIR")
            .current_dir(&root)
            .output()
            .unwrap();
        assert!(plan.status.success());
        assert_eq!(
            String::from_utf8_lossy(&plan.stdout).contains("/var/lib/seal/networks"),
            target != "run"
        );
    }
}
