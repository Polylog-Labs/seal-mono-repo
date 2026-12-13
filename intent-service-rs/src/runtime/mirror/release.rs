//! The signed release manifest a mirror checks a published site release against.
//!
//! `scripts/release/manifest.ts` writes the manifest as an envelope, `{manifest, digest,
//! signatures}`: `digest` is the SHA-256 of the manifest's canonical JSON (sorted keys, no
//! whitespace), and each signer signs `seal-release-manifest-v2:<digest>`. A release is accepted
//! when at least `threshold` of the signers in a policy file signed it and no listed signer's
//! signature is invalid; signatures from anyone outside the policy are ignored.
//!
//! The mirror serves a published release only when its CID is the one the signed manifest names.
//! With no signer set configured it serves the CID alone, as before signed releases existed, and
//! says so on every check.

use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
};

use alloy::primitives::{Address, Signature as EthSignature};
use anyhow::{Context, Result, bail, ensure};
use openssl::{
    pkey::{Id, PKey, Public},
    sign::Verifier,
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::{Settings, StartupFailure, direct};

/// The signer policy file: `{threshold, signers: [{id, scheme, key}]}`. Unset, the mirror reads
/// `release-signers.json` beside the release record, when one is committed there.
pub(super) const SIGNERS: &str = "SEAL_RELEASE_SIGNERS";
/// The signed manifest. Unset, `release-manifest.json` beside the release record.
pub(super) const MANIFEST: &str = "SEAL_RELEASE_MANIFEST";
const POLICY_FILE: &str = "release-signers.json";
const MANIFEST_FILE: &str = "release-manifest.json";
const FORMAT: &str = "seal-release-manifest";
const SIGNING_DOMAIN: &str = "seal-release-manifest-v2";
/// Release files are a few hundred kilobytes; this bounds one before it is parsed.
const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Deserialize)]
pub(super) struct Policy {
    threshold: usize,
    signers: Vec<Signer>,
}

#[derive(Deserialize)]
struct Signer {
    id: String,
    scheme: String,
    key: String,
}

#[derive(Deserialize)]
pub(super) struct SignedRelease {
    manifest: Value,
    digest: String,
    #[serde(default)]
    signatures: Vec<Signature>,
}

#[derive(Clone, Deserialize)]
struct Signature {
    signer: String,
    scheme: String,
    signature: String,
}

/// A signer's key, parsed once.
enum Key {
    Eip191(Address),
    Ed25519(PKey<Public>),
}

/// The manifest's canonical JSON, as `canonicalJson` in `scripts/lib/deploy-plan.ts` writes it:
/// `JSON.stringify` with every object's keys sorted (by UTF-16 code units, as JavaScript sorts).
/// The manifest holds only strings, integers, booleans and nulls; any other number is refused
/// rather than risk printing it differently.
pub(super) fn canonical_json(value: &Value) -> Result<String> {
    let mut out = String::new();
    write_canonical(value, &mut out)?;
    Ok(out)
}

fn write_canonical(value: &Value, out: &mut String) -> Result<()> {
    match value {
        Value::Null | Value::Bool(_) | Value::String(_) => out.push_str(&value.to_string()),
        Value::Number(number) => {
            ensure!(
                number.is_i64() || number.is_u64(),
                "Release manifests hold integers only"
            );
            out.push_str(&number.to_string());
        }
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_canonical(item, out)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (index, key) in keys.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String(key.clone()).to_string());
                out.push(':');
                write_canonical(&map[key], out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

/// The manifest's digest, lowercase hex.
pub(super) fn digest(manifest: &Value) -> Result<String> {
    Ok(hex::encode(Sha256::digest(canonical_json(manifest)?)))
}

fn signing_message(digest: &str) -> String {
    format!("{SIGNING_DOMAIN}:{digest}")
}

/// RFC 4648 base64, padded, as Node's `Buffer.from(text, "base64")` reads a signature.
fn base64(text: &str) -> Result<Vec<u8>> {
    Ok(openssl::base64::decode_block(text.trim())?)
}

/// `decode` in `manifest.ts`: hex (with or without `0x`) when it reads as hex, else base64.
fn signature_bytes(signature: &str) -> Result<Vec<u8>> {
    let hex_text = signature.strip_prefix("0x").unwrap_or(signature);
    if !hex_text.is_empty() && hex_text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Ok(hex::decode(hex_text)?);
    }
    base64(signature)
}

impl Key {
    fn parse(scheme: &str, key: &str) -> Result<Self> {
        Ok(match scheme {
            "eip191" => Self::Eip191(
                key.trim()
                    .to_ascii_lowercase()
                    .parse()
                    .context("Invalid signer address")?,
            ),
            "ed25519" => {
                let raw = key.strip_prefix("0x").unwrap_or(key);
                Self::Ed25519(
                    if raw.len() == 64 && raw.bytes().all(|b| b.is_ascii_hexdigit()) {
                        PKey::public_key_from_raw_bytes(&hex::decode(raw)?, Id::ED25519)?
                    } else {
                        let key = PKey::public_key_from_pem(key.as_bytes())
                            .context("Invalid Ed25519 public key")?;
                        ensure!(key.id() == Id::ED25519, "Not an Ed25519 public key");
                        key
                    },
                )
            }
            _ => bail!("Unknown signature scheme {scheme}"),
        })
    }

    /// Whether `signature` signs `message`: an EIP-191 personal message, or a raw Ed25519
    /// signature.
    fn verifies(&self, message: &str, signature: &str) -> bool {
        let Ok(bytes) = signature_bytes(signature) else {
            return false;
        };
        match self {
            Self::Eip191(address) => {
                let signature = match bytes.len() {
                    65 => EthSignature::from_raw(&bytes).ok(),
                    64 => Some(EthSignature::from_erc2098(&bytes)),
                    _ => None,
                };
                signature
                    .and_then(|signature| {
                        signature.recover_address_from_msg(message.as_bytes()).ok()
                    })
                    .is_some_and(|signer| signer == *address)
            }
            Self::Ed25519(key) => Verifier::new_without_digest(key)
                .and_then(|mut verifier| verifier.verify_oneshot(&bytes, message.as_bytes()))
                .unwrap_or(false),
        }
    }
}

impl Policy {
    /// `checkPolicy`: both the signer IDs and the decoded public keys must be distinct.
    fn keys(&self) -> Result<Vec<(&str, &str, Key)>> {
        ensure!(!self.signers.is_empty(), "The policy names no signers");
        let ids: BTreeSet<&str> = self.signers.iter().map(|s| s.id.as_str()).collect();
        ensure!(ids.len() == self.signers.len(), "Each signer once");
        let mut addresses = BTreeSet::new();
        let mut ed25519 = BTreeSet::new();
        let mut keys = Vec::with_capacity(self.signers.len());
        for signer in &self.signers {
            let key = Key::parse(&signer.scheme, &signer.key)
                .with_context(|| format!("Signer {}", signer.id))?;
            let unique = match &key {
                Key::Eip191(address) => addresses.insert(*address),
                Key::Ed25519(key) => ed25519.insert(key.raw_public_key()?),
            };
            ensure!(unique, "Duplicate signing key for {}", signer.id);
            keys.push((signer.id.as_str(), signer.scheme.as_str(), key));
        }
        ensure!(
            (1..=keys.len()).contains(&self.threshold),
            "The threshold must be between 1 and the number of distinct signing keys"
        );
        Ok(keys)
    }
}

/// What a check found: the signers whose signatures verified, and those listed whose did not.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Verdict {
    pub valid: Vec<String>,
    pub invalid: Vec<String>,
    pub unknown: Vec<String>,
}

/// Checks a signed release against `policy` and the CID being served. Every problem refuses it:
/// another format, a digest that is not the manifest's, another CID, a bad signature from a
/// listed signer, or fewer valid signers than the threshold.
pub(super) fn verify(signed: &SignedRelease, policy: &Policy, cid: &str) -> Result<Verdict> {
    let keys = policy.keys()?;
    let manifest = &signed.manifest;
    ensure!(
        manifest["format"] == FORMAT && manifest["version"] == 2,
        "Not a SEAL release manifest"
    );
    ensure!(
        digest(manifest)? == signed.digest,
        "The digest is not the manifest's: the manifest changed after it was signed"
    );
    ensure!(
        manifest["site"]["cid"].as_str() == Some(cid),
        "The signed manifest names another site CID"
    );
    let message = signing_message(&signed.digest);
    let mut verdict = Verdict {
        valid: Vec::new(),
        invalid: Vec::new(),
        unknown: Vec::new(),
    };
    for signature in &signed.signatures {
        let Some((id, _, key)) = keys
            .iter()
            .find(|(id, scheme, _)| *id == signature.signer && *scheme == signature.scheme)
        else {
            verdict.unknown.push(signature.signer.clone());
            continue;
        };
        let list = if key.verifies(&message, &signature.signature) {
            &mut verdict.valid
        } else {
            &mut verdict.invalid
        };
        if !list.iter().any(|seen| seen == id) {
            list.push((*id).to_owned());
        }
    }
    ensure!(
        verdict.invalid.is_empty(),
        "Invalid release signature from {}",
        verdict.invalid.join(", ")
    );
    ensure!(
        verdict.valid.len() >= policy.threshold,
        "Signed by {} of the {} release signers required",
        verdict.valid.len(),
        policy.threshold
    );
    Ok(verdict)
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Result<Option<T>> {
    let bytes = match std::fs::metadata(path) {
        Ok(meta) => {
            ensure!(meta.len() <= MAX_FILE_BYTES, "File too large");
            std::fs::read(path)?
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    Ok(Some(serde_json::from_slice(&bytes)?))
}

/// Where the policy and manifest are read from: their settings, else beside the release record.
pub(super) fn locations(setting: &Settings, record: &Path) -> (Option<PathBuf>, PathBuf) {
    let beside = |name: &str| {
        record
            .parent()
            .map_or_else(|| PathBuf::from(name), |dir| dir.join(name))
    };
    let policy = match setting(SIGNERS) {
        Some(path) => Some(PathBuf::from(path)),
        // An explicit manifest requires a signer policy. Broken or unreadable policy
        // paths also fail verification instead of opting out.
        None => Some(beside(POLICY_FILE)).filter(|path| {
            setting(MANIFEST).is_some()
                || !matches!(path.symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
        }),
    };
    let manifest = setting(MANIFEST).map_or_else(|| beside(MANIFEST_FILE), PathBuf::from);
    (policy, manifest)
}

/// Whether the mirror may serve the published release `cid`. With a signer set configured, it
/// must be the CID of a manifest that set signed; anything else is refused. With none, the CID is
/// served on its own, and a warning says the release was not checked, every time.
pub(super) fn check(setting: &Settings, record: &Path, cid: &str) -> Result<()> {
    let (policy_path, manifest_path) = locations(setting, record);
    let Some(policy_path) = policy_path else {
        let manifest = manifest_path.is_file();
        direct::log(
            "mirror release signature check skipped",
            json!({
                "cid": cid,
                "reason": "No release signer set is configured (SEAL_RELEASE_SIGNERS, or release-signers.json beside the release record): the release is served on its CID alone, and nobody's approval of it was checked.",
                "signedManifestPresent": manifest,
            }),
        );
        return Ok(());
    };
    let refused = |reason: String| {
        direct::log(
            "mirror release rejected",
            json!({"cid": cid, "reason": reason}),
        );
        anyhow::Error::new(StartupFailure(
            "The published site release is not signed by the configured release signers. It is not served.",
        ))
        .context(reason)
    };
    let policy: Policy = read_json(&policy_path)
        .map_err(|error| refused(format!("Unreadable release signer policy: {error:#}")))?
        .ok_or_else(|| refused("The configured release signer policy does not exist".into()))?;
    let signed: SignedRelease = read_json(&manifest_path)
        .map_err(|error| refused(format!("Unreadable signed release manifest: {error:#}")))?
        .ok_or_else(|| refused("No signed release manifest beside the release".into()))?;
    let verdict = verify(&signed, &policy, cid).map_err(|error| refused(format!("{error:#}")))?;
    direct::log(
        "mirror release verified",
        json!({"cid": cid, "signers": verdict.valid, "threshold": policy.threshold,
            "ignoredSigners": verdict.unknown}),
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    const CID: &str = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

    fn vectors() -> Value {
        serde_json::from_str(include_str!("../../../tests/release-vectors.json")).unwrap()
    }
    fn policy(v: &Value) -> Policy {
        serde_json::from_value(v["policy"].clone()).unwrap()
    }
    fn signed(v: &Value, signers: &[&str]) -> SignedRelease {
        let mut release: SignedRelease = serde_json::from_value(v["release"].clone()).unwrap();
        release.signatures = signers
            .iter()
            .map(|name| serde_json::from_value(v["signatures"][name].clone()).unwrap())
            .collect();
        release
    }

    /// The digest is the one `manifest.ts` computed, over sorted keys and non-ASCII paths.
    #[test]
    fn the_digest_is_the_scripts_canonical_json_digest() {
        let v = vectors();
        let release = signed(&v, &[]);
        assert_eq!(digest(&release.manifest).unwrap(), release.digest);
        let prover = &release.manifest["prover"];
        let key = include_bytes!(
            "../../../../seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key"
        );
        assert_eq!(
            prover["batchRootKey"]["sha256"],
            hex::encode(Sha256::digest(key))
        );
        let release_pin = include_bytes!("../../../../releases/prover/seal-wasm/manifest.json");
        assert_eq!(prover["sha256"], hex::encode(Sha256::digest(release_pin)));
        assert_eq!(v["message"], signing_message(&release.digest));
        assert_eq!(
            canonical_json(&json!({"b": [1, {"d": null, "c": true}], "a": "é\n", "B": 2})).unwrap(),
            r#"{"B":2,"a":"é\n","b":[1,{"c":true,"d":null}]}"#
        );
        assert!(canonical_json(&json!({"a": 1.5})).is_err());
    }

    /// Two of three: an EIP-191 signature with a raw Ed25519 one, or with a base64 signature
    /// from a PEM key. A signer outside the policy is ignored.
    #[test]
    fn k_of_n_listed_signers_accept_the_release() {
        let v = vectors();
        let policy = policy(&v);
        for signers in [
            ["alice", "bob"].as_slice(),
            &["alice", "carol"],
            &["bob", "carol"],
            &["alice", "bob", "carol"],
        ] {
            let verdict = verify(&signed(&v, signers), &policy, CID).unwrap();
            assert_eq!(verdict.valid, signers, "{signers:?}");
        }
        let verdict = verify(&signed(&v, &["alice", "mallory", "bob"]), &policy, CID).unwrap();
        assert_eq!(verdict.unknown, ["mallory"]);
    }

    #[test]
    fn too_few_or_unknown_signers_are_refused() {
        let v = vectors();
        let policy = policy(&v);
        for signers in [
            [].as_slice(),
            &["alice"],
            &["alice", "alice"],
            &["mallory", "bob"],
        ] {
            let error = verify(&signed(&v, signers), &policy, CID).unwrap_err();
            assert!(
                error
                    .to_string()
                    .contains("of the 2 release signers required"),
                "{signers:?}: {error}"
            );
        }
        // A signature under a listed name but another scheme does not count as that signer.
        let mut release = signed(&v, &["alice"]);
        let mut bob_as_eip191: Signature =
            serde_json::from_value(v["signatures"]["bob"].clone()).unwrap();
        bob_as_eip191.scheme = "eip191".into();
        release.signatures.push(bob_as_eip191);
        assert!(verify(&release, &policy, CID).is_err());
    }

    #[test]
    fn a_bad_signature_from_a_listed_signer_refuses_the_release() {
        let v = vectors();
        let policy = policy(&v);
        let mut release = signed(&v, &["alice", "bob", "carol"]);
        // Carol signs with Mallory's key.
        release.signatures[2].signature = v["signatures"]["mallory"]["signature"]
            .as_str()
            .unwrap()
            .into();
        let error = verify(&release, &policy, CID).unwrap_err();
        assert!(
            error
                .to_string()
                .contains("Invalid release signature from carol")
        );
    }

    #[test]
    fn a_tampered_manifest_or_another_cid_is_refused() {
        let v = vectors();
        let policy = policy(&v);
        let mut release = signed(&v, &["alice", "bob"]);
        release.manifest["site"]["files"]["index.html"] = json!("ff".repeat(32));
        assert!(
            verify(&release, &policy, CID)
                .unwrap_err()
                .to_string()
                .contains("changed after it was signed")
        );
        // A recomputed digest no longer matches what was signed.
        release.digest = digest(&release.manifest).unwrap();
        assert!(verify(&release, &policy, CID).is_err());
        let release = signed(&v, &["alice", "bob"]);
        let other = "bafybeihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
        assert!(
            verify(&release, &policy, other)
                .unwrap_err()
                .to_string()
                .contains("another site CID")
        );
        let mut foreign = signed(&v, &["alice", "bob"]);
        foreign.manifest["format"] = json!("other");
        assert!(verify(&foreign, &policy, CID).is_err());
    }

    #[test]
    fn malformed_policies_are_refused() {
        let v = vectors();
        for change in [
            json!({"threshold": 0}),
            json!({"threshold": 4}),
            json!({"signers": []}),
        ] {
            let mut policy = v["policy"].clone();
            for (key, value) in change.as_object().unwrap() {
                policy[key] = value.clone();
            }
            let policy: Policy = serde_json::from_value(policy).unwrap();
            assert!(
                verify(&signed(&v, &["alice", "bob"]), &policy, CID).is_err(),
                "{change}"
            );
        }
        for (field, value) in [("scheme", "minisign"), ("key", "0x1234"), ("id", "bob")] {
            let mut policy = v["policy"].clone();
            policy["signers"][0][field] = json!(value);
            let policy: Policy = serde_json::from_value(policy).unwrap();
            assert!(
                verify(&signed(&v, &["alice", "bob"]), &policy, CID).is_err(),
                "{field}"
            );
        }
    }

    #[test]
    fn shared_policy_cases_check_distinct_signing_keys() {
        let vectors = vectors();
        for case in vectors["policyCases"].as_array().unwrap() {
            let policy = Policy {
                threshold: case["threshold"].as_u64().unwrap() as usize,
                signers: serde_json::from_value(case["signers"].clone()).unwrap(),
            };
            let result = policy.keys();
            if case["accepted"].as_bool().unwrap() {
                assert!(result.is_ok(), "{}", case["name"]);
            } else {
                let error = result.err().expect("duplicate signing key accepted");
                assert!(
                    error.to_string().contains("Duplicate signing key"),
                    "{error:#}"
                );
            }
        }
    }

    /// A release record in a directory of its own, with the signed manifest and the policy
    /// beside it when given.
    fn files(release: Option<&SignedRelease>, policy: bool) -> PathBuf {
        let v = vectors();
        let dir = std::env::temp_dir().join(format!("seal-release-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&dir).unwrap();
        let record = dir.join("release.json");
        std::fs::write(&record, "{}").unwrap();
        if let Some(release) = release {
            let signatures: Vec<Value> = release
                .signatures
                .iter()
                .map(|s| json!({"signer": s.signer, "scheme": s.scheme, "signature": s.signature}))
                .collect();
            let body = json!({"manifest": release.manifest, "digest": release.digest,
                "signatures": signatures});
            std::fs::write(dir.join(MANIFEST_FILE), body.to_string()).unwrap();
        }
        if policy {
            std::fs::write(dir.join(POLICY_FILE), v["policy"].to_string()).unwrap();
        }
        record
    }
    fn checked(record: &Path, settings: &BTreeMap<String, String>) -> Result<()> {
        let settings = settings.clone();
        check(&move |name: &str| settings.get(name).cloned(), record, CID)
    }

    /// With no signer set, a release is served on its CID alone, signed or not. With one, only a
    /// release it signed is served: a missing or under-signed manifest is refused.
    #[test]
    fn unsigned_releases_are_served_only_without_a_signer_set() {
        let v = vectors();
        let none = BTreeMap::new();
        let mut dirs = Vec::new();
        let mut record = |release: Option<&SignedRelease>, policy: bool| {
            let record = files(release, policy);
            dirs.push(record.parent().unwrap().to_owned());
            record
        };
        checked(&record(None, false), &none).unwrap();
        checked(&record(Some(&signed(&v, &["alice"])), false), &none).unwrap();

        let error = checked(&record(None, true), &none).unwrap_err();
        assert!(error.downcast_ref::<StartupFailure>().is_some());
        assert!(format!("{error:#}").contains("No signed release manifest"));
        assert!(checked(&record(Some(&signed(&v, &["alice"])), true), &none).is_err());
        checked(&record(Some(&signed(&v, &["alice", "carol"])), true), &none).unwrap();

        // The settings name other files: a policy that does not exist refuses rather than
        // falling back to serving unsigned.
        let signed_only = record(Some(&signed(&v, &["alice", "carol"])), false);
        let dir = signed_only.parent().unwrap();
        let mut settings = BTreeMap::new();
        let path = |name: &str| dir.join(name).display().to_string();
        settings.insert(MANIFEST.to_owned(), path(MANIFEST_FILE));
        assert!(checked(&signed_only, &settings).is_err());
        settings.clear();
        std::os::unix::fs::symlink(dir.join("absent.json"), dir.join(POLICY_FILE)).unwrap();
        assert!(checked(&signed_only, &settings).is_err());
        std::fs::remove_file(dir.join(POLICY_FILE)).unwrap();
        settings.insert(SIGNERS.to_owned(), path("absent.json"));
        assert!(checked(&signed_only, &settings).is_err());
        std::fs::write(dir.join("policy.json"), v["policy"].to_string()).unwrap();
        settings.insert(SIGNERS.to_owned(), path("policy.json"));
        checked(&signed_only, &settings).unwrap();
        settings.insert(MANIFEST.to_owned(), path("absent.json"));
        assert!(checked(&signed_only, &settings).is_err());
        for dir in dirs {
            std::fs::remove_dir_all(dir).unwrap();
        }
    }
}
