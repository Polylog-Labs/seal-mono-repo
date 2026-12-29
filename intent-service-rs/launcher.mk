.PHONY: setup init run run-testnet run-all check-all simplify-env reset seal-cli seal-stark check-config delivery-migrate intent-build intent-toolchain intent-host postgres owned-postgres site mirror
.DEFAULT_GOAL := intent-build

# Serve one verified wallet on this computer. Keep signing keys out of the build.
.PHONY: wallet-base wallet-ethereum
wallet-base wallet-ethereum:
	@env -i HOME="$$HOME" PATH="$$PATH" TMPDIR="$${TMPDIR:-/tmp}" \
		sh scripts/build/preview-mainnet.sh "$(@:wallet-%=%)"

# Keep .env out of Make and the shell. The laptop check needs no signing key.
.PHONY: check-deploy
check-deploy:
	@unset DEPLOYER_KEY SEAL_DEPLOYER_PRIVATE_KEY SEAL_TESTNET_PRIVATE_KEY; \
	expected=$$(cat config/node-version); actual=$$(node --version 2>/dev/null); \
	if [ "$$actual" != "v$$expected" ]; then \
		echo "Use Node.js $$expected with npm (found $${actual:-no node})." >&2; exit 1; \
	fi; \
	exec node --experimental-strip-types scripts/deploy/check-deploy.ts

mainnet_targets := deploy-ethereum deploy-base preflight-ethereum preflight-base \
	preflight-ethereum-margin deploy-ethereum-margin verify-ethereum-margin finalize-ethereum-margin \
	preflight-base-margin deploy-base-margin verify-base-margin finalize-base-margin
.PHONY: $(mainnet_targets)
$(mainnet_targets):
	@node --experimental-strip-types scripts/deploy/mainnet.ts $@

.PHONY: output-l1-json output-base-json
output-l1-json output-base-json:
	@node --experimental-strip-types scripts/deploy/output-safe-json.ts $@

.PHONY: demo
demo:
	scripts/hash-based/demo-batch.sh $(DEMO_ARGS)

.PHONY: deploy-sepolia preflight-sepolia
deploy-sepolia preflight-sepolia:
	@node --experimental-strip-types scripts/deploy/sepolia-make.ts $@

# The Rust release CI tests and the release binaries are built with. `intent-toolchain` installs it
# through rustup when missing, so `make run` stays one command.
RELAYER_RUST_VERSION := 1.94.1
INTENT_RUST_VERSION ?= $(RELAYER_RUST_VERSION)
# Reuse the host settings used when launching from intent-service-rs/.
-include intent-service-rs/.runtime.mk
# An installed service keeps its private configuration outside the checkout.
INTENT_ENV_FILE ?= $(firstword $(wildcard /var/lib/seal/intent-service/.env .env) .env)
# Set this in .runtime.mk to run all three workers with the ordinary make run.
INTENT_NETWORKS_DIR ?=
INTENT_SETUP_FLAGS ?=
SUBSIDIZE ?= 0
ifeq ($(SUBSIDIZE),1)
INTENT_SUBSIDY_FLAG := --subsidize
else ifneq ($(SUBSIDIZE),0)
$(error SUBSIDIZE must be 0 or 1)
endif
# The web build `make site` packages: `testnet` (the committed Sepolia run) or `mainnet`.
SITE_TARGET ?= testnet
SEAL_SITE_DIR ?= $(CURDIR)/.local/site
RUSTUP := $(shell command -v rustup 2>/dev/null || printf '%s/bin/rustup' "$${CARGO_HOME:-$$HOME/.cargo}")

# Installs a C toolchain, OpenSSL headers, rustup and PostgreSQL when the host lacks them.
# Set SEAL_SKIP_HOST_SETUP=1 to manage the host yourself.
intent-host:
	@sh intent-service-rs/host-setup.sh "$(INTENT_ENV_FILE)"

intent-toolchain: intent-host
	@test -x "$(RUSTUP)" || { echo 'Rustup is required. Install it from https://rustup.rs, then retry.'; exit 1; }
	@"$(RUSTUP)" run $(INTENT_RUST_VERSION) rustc --version >/dev/null 2>&1 || "$(RUSTUP)" toolchain install $(INTENT_RUST_VERSION) --profile minimal

# Two compiler jobs hold two crates in memory at once. A host with one CPU gains nothing from the
# second, and one with less than 2 GB of memory cannot spare it, so they build with one.
INTENT_BUILD_JOBS ?= $(shell { [ "$$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)" -lt 2 ] || awk '/^MemTotal:/ { exit $$2 >= 2097152 }' /proc/meminfo 2>/dev/null; } && echo 1 || echo 2)
# The prover's largest crate alone takes about 2.6 GB to compile and two jobs about 3 GB, so a
# host with less than 6 GB of memory builds it with one.
STARK_BUILD_JOBS ?= $(shell { [ "$(INTENT_BUILD_JOBS)" -lt 2 ] || awk '/^MemTotal:/ { exit $$2 >= 6291456 }' /proc/meminfo 2>/dev/null; } && echo 1 || echo 2)
# Plonky3 picks its vector field arithmetic at compile time, and a default x86-64 build has none of
# it (no AVX2), which makes a batch several times slower. The prover runs on the host that builds
# it, so it is built for that host's CPU.
STARK_RUSTFLAGS ?= -C target-cpu=native

intent-build: intent-toolchain
	"$(RUSTUP)" run $(INTENT_RUST_VERSION) cargo build --release --locked --manifest-path intent-service-rs/Cargo.toml --bin seal-intent-service -j $(INTENT_BUILD_JOBS)

setup: intent-build
	./intent-service-rs/target/release/seal-intent-service --env "$(INTENT_ENV_FILE)" setup $(INTENT_SETUP_FLAGS)

init: intent-build
	./intent-service-rs/target/release/seal-intent-service init

# Creates the service's private PostgreSQL unless SEAL_DATABASE_URL names another database.
postgres: intent-build owned-postgres

# Prepares the database with the binary already built, so `run` does not build twice.
owned-postgres:
	@test -f "$(INTENT_ENV_FILE)" || { echo 'No $(INTENT_ENV_FILE). Run make init once to create the executor and its settings.'; exit 1; }
	./intent-service-rs/target/release/seal-intent-service --env "$(INTENT_ENV_FILE)" postgres

# `seal`, the command-line wallet the relayer proves with: its Sepolia maker's trades, and its
# fee-note claims on mainnet. A build that fails leaves the relayer running without them.
seal-cli: intent-toolchain
	-"$(RUSTUP)" run $(INTENT_RUST_VERSION) cargo build --release --locked --manifest-path seal-cli/Cargo.toml -j $(INTENT_BUILD_JOBS)

# `seal-stark`, the batch prover the relayer aggregates batch slots with (16 proofs in one
# root proof). It keeps its large arrays in files under /var/tmp, so a 2 vCPU, 4 GB host can run
# it (about 2.9 GB at its peak). A build that fails leaves the relayer running without batch
# settlement.
seal-stark: intent-toolchain
	-RUSTFLAGS="$(STARK_RUSTFLAGS)" "$(RUSTUP)" run $(INTENT_RUST_VERSION) cargo build --release --locked --manifest-path crates/Cargo.toml -p seal-stark-cli -j $(STARK_BUILD_JOBS)

# Runs as the owner of INTENT_ENV_FILE when started as root. A saved INTENT_RUNNER is not used.
ifneq ($(strip $(INTENT_NETWORKS_DIR)),)
run: run-all
else
run: run-single
endif
.PHONY: run-single
run-single run-testnet: intent-build seal-cli seal-stark
	@sh intent-service-rs/run.sh "$(INTENT_ENV_FILE)" $(if $(filter run-testnet,$@),--testnet) $(INTENT_SUBSIDY_FLAG)

# Provision the three private environments first. Only Sepolia receives these flags.
run-all: seal-cli seal-stark
run-all check-all simplify-env: intent-build
	@test -n "$(INTENT_NETWORKS_DIR)" || { echo "Set INTENT_NETWORKS_DIR to the private directory containing ethereum.env, base.env and sepolia.env."; exit 1; }
	@sh intent-service-rs/networks.sh $@ "$(INTENT_NETWORKS_DIR)" $(INTENT_SUBSIDY_FLAG)

# Shows every account and note datum this service stores, and with
# INTENT_RESET_FLAGS=--execute drops it. Runs as `run` does (intent-service-rs/SETUP.md).
INTENT_RESET_FLAGS ?=
reset: intent-build
	@sh intent-service-rs/run.sh "$(INTENT_ENV_FILE)" reset $(INTENT_RESET_FLAGS)

delivery-migrate: intent-build
	./intent-service-rs/target/release/seal-intent-service --env "$(INTENT_ENV_FILE)" delivery-migrate

check-config: intent-build
	./intent-service-rs/target/release/seal-intent-service --env "$(INTENT_ENV_FILE)" check-config

# Sets the markup quotes charge over the network cost in the saved settings: BPS=1000 is 10%. The
# service uses it from its next `make run`. `seal-intent-service set` changes the other pricing
# settings (docs/operations/SIMPLE_RELAYER.md).
.PHONY: set-markup
set-markup: intent-build
	@case '$(BPS)' in ''|*[!0-9]*) echo 'Use make set-markup BPS=1000 (1000 basis points is 10%).'; exit 1 ;; esac
	./intent-service-rs/target/release/seal-intent-service --env "$(INTENT_ENV_FILE)" set serviceMarkupBps=$(BPS)

# Builds the web app and packages it in $(SEAL_SITE_DIR). `make run` and `make mirror` serve the
# published release when there is one and this build otherwise; anyone can compare this build's
# CID with the published one (docs/operations/MIRRORS.md). Needs Node and npm; the site can also
# be built elsewhere and copied over.
site:
	npm --prefix config/npm ci
	node --experimental-strip-types scripts/build/build-web.ts --target "$(SITE_TARGET)"
	node --experimental-strip-types scripts/mirror/package.ts --out "$(SEAL_SITE_DIR)"

# Serves the app without a relayer: the published release, else the `make site` build, over Tor
# and pinned on IPFS where they are installed (SEAL_ONION=0 or SEAL_IPFS=0 turns either off).
# Anyone can run this to keep the app reachable. Naming SEAL_SITE_DIR serves that build instead.
ifeq ($(origin SEAL_SITE_DIR),file)
MIRROR_SITE := SEAL_SITE_LOCAL="$(SEAL_SITE_DIR)"
else
MIRROR_SITE := SEAL_SITE_DIR="$(SEAL_SITE_DIR)"
endif
mirror: intent-build
	SEAL_MIRROR=auto $(MIRROR_SITE) ./intent-service-rs/target/release/seal-intent-service mirror
