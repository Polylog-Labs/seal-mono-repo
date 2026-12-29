.PHONY: build setup run run-testnet run-all check-all simplify-env start reset check-config delivery-migrate postgres set-markup
.DEFAULT_GOAL := run

# Optional host settings; keep private environment files outside Git.
-include .runtime.mk
INTENT_ENV_FILE ?= $(firstword $(wildcard /var/lib/seal/intent-service/.env ../.env) ../.env)
SUBSIDIZE ?= 0
ifeq ($(SUBSIDIZE),1)
INTENT_SUBSIDY_FLAG := --subsidize
else ifneq ($(SUBSIDIZE),0)
$(error SUBSIDIZE must be 0 or 1)
endif

build:
	$(MAKE) -C .. intent-build seal-cli

# A relative INTENT_ENV_FILE is relative to this directory. Resolved by the shell, since make's
# abspath splits paths that contain spaces.
run-all check-all simplify-env:
	@networks='$(INTENT_NETWORKS_DIR)'; case "$$networks" in ""|/*) ;; *) networks="$$PWD/$$networks" ;; esac; \
	$(MAKE) -C .. $@ INTENT_NETWORKS_DIR="$$networks"

ifneq ($(strip $(INTENT_NETWORKS_DIR)),)
run start: run-all
else
run start: run-single
endif
.PHONY: run-single
run-single run-testnet: build
	@env_file='$(INTENT_ENV_FILE)'; case "$$env_file" in /*) ;; *) env_file="$$PWD/$$env_file" ;; esac; \
	cd .. && sh intent-service-rs/run.sh "$$env_file" $(if $(filter run-testnet,$@),--testnet) $(INTENT_SUBSIDY_FLAG)

# `make set-markup BPS=1000` sets the markup over network cost in the saved settings (10%).
setup reset check-config delivery-migrate postgres set-markup:
	$(MAKE) -C .. $@ INTENT_ENV_FILE="$(abspath $(INTENT_ENV_FILE))"
