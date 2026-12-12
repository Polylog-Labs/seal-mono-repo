# Contributing

Use `just` 1.59.0, the version pinned in CI, and the Node.js version in [`config/node-version`](config/node-version). Run `just install` to install the locked JavaScript dependencies, `just --list` to find a command, and `just affected origin/main` to identify the components to check. Fetch `origin/main` before comparing.

## Workflow

- Open focused pull requests against `main`. Target `dev` for hash-based migration pull requests. In the description, explain what changed and report the checks that ran and any that remain.
- `dev` is the work branch. `main` is the release branch for the app, landing page and docs. These are the two long-lived branches.
- Never commit keys, recovery words, `.env` files or RPC URLs that carry a key.
- Report a vulnerability through the contact in [security.txt](apps/web/public/.well-known/security.txt), not a public issue. For a custody review, start with [SECURITY.md](SECURITY.md).

## Optional Git history checks

With Git 2.56 or newer, stable Rust and Cargo's bin directory on your `PATH`, run
`just install-git-bolt` from a trusted full clone. It installs
[git-bolt 1.2.1](https://github.com/servil-software-factory/git-bolt/tree/7f6eef28c4a4aad58b7e0742df8ca955db078b01)
with Cargo, checks existing commitments and enables native hooks for this clone
and its linked worktrees. The hooks coexist with `just hooks`. Other clones opt in
separately. Use Git 2.56+ for subsequent commits and fetches, including in your
editor. Older clients ignore the native hook settings.

New local commits carry a BLAKE3 commitment to the tree and its history. The hook
changes the commit ID and may ask you to sign again. Use `git rev-parse HEAD`
after the hook finishes. Run `git bolt check HEAD --strict --no-shallow` on your new
commit and `git bolt fsck --no-shallow` to check commitments across refs.

Earlier commits and GitHub merges can have no commitment. The default policy
accepts them. Prefer merge commits for pull requests with multiple Git-bolt
commits. GitHub’s rebase can invalidate the parent commitments. A matching digest
does not identify the author or replace release signatures. Run
`git bolt disable --local` before uninstalling the tool.

## Design rules

- **Protocol formats, APIs and workflows.** Replace a superseded version across producers, consumers, tests, fixtures and docs. Remove obsolete readers, writers, aliases, migrations and fallbacks. Use a canonical representation at each boundary and reject unsupported versions. Preserve formats required by external protocols and providers.
- **Account data.** Preserve the ability to read account formats that users already hold. Name legacy readers `readLegacy*` and test them against fixtures from the released writers. Write the current format.
- **Languages.** The app and the landing page ship in eight languages, with English in the code as the source.
  - Show every text a person reads with `t()` or `plural()` from `apps/shared/i18n/core.ts`. Text that code compares, saves or throws stays English: mark it with `en()` (errors need no mark) and show it with `say()`. Never compare, parse, persist or sign translated text: use codes, and translate where the text is shown.
  - After changing UI text, run `npm --prefix apps/shared run i18n` and fill in what it lists in `apps/shared/i18n/locales/`, following `apps/shared/i18n/GLOSSARY.md`. For a wording change that keeps the meaning, run `npm --prefix apps/shared run i18n -- keep "old" "new"`.
  - A missing translation never blocks a change; the text shows in English until it has one. The docs, legal pages, PDFs, signed text, file formats and development screens stay English.

## Checks

See the [test guide](scripts/tests/README.md) for suite locations, seed replay and local coverage.

Run the applicable checks locally before merging or pushing to `main`. Use `just ci` for TypeScript lint, typechecking and unit tests. You can also request that suite manually from **Monorepo checks** in GitHub Actions.

For pushes to `main` and pull requests targeting `dev`, [CI](.github/workflows/ci.yml) runs a single job with a one-minute timeout only when its listed inputs change. It checks the pinned prover, gas budgets and SDK vectors without installing project dependencies. Other workflows are manual. Get maintainer approval before adding triggers or heavier jobs.

| Change | Checks |
|---|---|
| TypeScript: app, SDK, scripts | `just lint-typescript`, `just typecheck`, `just test-repository`, `just test-sdk`, `just test-web` |
| App UI | the TypeScript checks above and `npx playwright test <spec>` in `apps/web` for each changed page |
| App startup, workers or bundling | `just build-web` for the sandbox, `just build-testnet` for Sepolia. Load the built app with `vite preview` and exercise the affected startup or worker path. |
| Landing | `just test-landing` and `CI=1 npx playwright test` in `apps/landing` |
| Docs | `just test-docs` |
| Deposit, swap, transfer, withdraw or relayer | run the affected flow through the app's own code against the real relayer, on Sepolia or with `just full-e2e-test`. Tests with a mocked relayer have passed while the live flow was broken. |
| Rust | `cargo fmt --check`, `cargo clippy --locked --all-targets -- -D warnings` and `cargo test --locked` in each crate touched; `just test-intent-service` for the relayer |
| Solidity | `just build-contracts` and `just test-contracts`, with Forge 1.5.1 first on `PATH` |
| Lean | `just formally-verify` builds the SealPool model in `formal-verification/hash-based`. |

## Deploying

Vercel never builds on push: each site's `vercel.json` sets `"git": { "deploymentEnabled": false }`. Keep it that way.

- After fetching `origin/main`, run `just hooks` from a clean checkout of that commit. The command copies the hook into Git’s private directory. Repeat after an approved hook change. It needs Node.js 24, the version the Vercel projects use (`nvm install 24`), and the Vercel CLI with TypeScript 7 support, installed on Node.js 24 and logged in to the team (`npm i -g vercel@68.0.0`).
- The installed hook reads the site planner from fetched `origin/main`. A site build, including a dry run, must target a commit on its first-parent history. This supports both a reviewed merge and a rollback to an earlier release. Merge site changes first. The hook builds every affected site in a clean worktree (`.git/seal-deploy/tree`) before promoting the outputs with `vercel deploy --prebuilt --prod`.
- `SEAL_SKIP_DEPLOY=1 git push` pushes without deploying; use it only when no site can change. `SEAL_DEPLOY_DRY=1 git push` builds without deploying or pushing.
- Merging on GitHub updates `main` without running the local hook. For an approved production deployment after a GitHub merge, use the checkout that last deployed so the hook can read `.git/seal-deploy/<project>.sha`. Set `deployed_commit` to the previously deployed commit as a fallback for sites without a local record. Fetch `main`, then run:

  ```sh
  new_commit=$(git rev-parse origin/main)
  printf 'refs/heads/main %s refs/heads/main %s\n' "$new_commit" "${deployed_commit:?set the previously deployed commit}" |
    "$(git rev-parse --path-format=absolute --git-common-dir)/seal-hooks/pre-push" origin "$(git remote get-url origin)"
  ```

## Licenses

The license of each component is in [LICENSES.md](LICENSES.md).
