# Automated contributors

Follow [CONTRIBUTING.md](CONTRIBUTING.md).

You may push to work branches and open or update pull requests, including against `main`. Get the maintainer's explicit approval before you:

- merge into `main`, push directly to `main`, or publish to production
- post comments, reviews or issues in the maintainer's name, or send other external messages

## Security reviews

- [SECURITY.md](SECURITY.md), the [specification](docs/hash-based/SPEC.md), the [soundness analysis](docs/hash-based/SOUNDNESS.md) and the [privacy analysis](docs/hash-based/ZK.md) state the security model. An assumption or an open proof obligation written there is part of that model and is not a finding.
- Report a finding when you can show a concrete failure: the inputs or state, and the wrong outcome. If you think a stated assumption is false, name it and give the reason.
- The pool is immutable and has no pause. That is the design and is not a finding. Who has or has not reviewed the code is not a finding either.
- Launch readiness is the [gate table](docs/operations/MAINNET_RELEASE.md#launch-gates). Answer from it and add no gates of your own.
