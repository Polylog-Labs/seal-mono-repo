//! One credential per account. The device-only random salt, verifier and retry
//! state stay together in the Keychain. Only a domain-separated wrapping key
//! goes to the web view. The account file and its recovery key are unchanged.

use crate::Error;
use hmac::{Hmac, Mac};
use pbkdf2::pbkdf2_hmac;
use sha2::Sha256;
use zeroize::Zeroizing;

#[cfg(target_os = "ios")]
mod store;
#[cfg(target_os = "ios")]
pub use store::{create, forget, unlock};

type Key = Zeroizing<[u8; 32]>;
const ROUNDS: u32 = 600_000;
const CHECK: &[u8] = b"seal.ios.pin.v1.check";
const WRAP: &[u8] = b"seal.ios.pin.v1.wrap";

// v1 | random private salt | PIN verifier | failures | retry time (UTC seconds)
const SIZE: usize = 1 + 32 + 32 + 1 + 8;
struct Credential(Zeroizing<[u8; SIZE]>);

fn check_pin(pin: &[u8]) -> Result<(), Error> {
    if pin.len() != 6 || !pin.iter().all(u8::is_ascii_digit) {
        return Err(Error::Failed("invalid PIN format".into()));
    }
    Ok(())
}

fn mac(key: &Key, label: &[u8]) -> Hmac<Sha256> {
    let mut h = Hmac::<Sha256>::new_from_slice(&key[..]).expect("HMAC takes any key length");
    h.update(label);
    h
}

fn output(key: &Key, salt: &[u8]) -> [u8; 32] {
    let mut h = mac(key, WRAP);
    h.update(salt);
    h.finalize().into_bytes().into()
}

impl Credential {
    fn new(pin: &[u8]) -> Result<Self, Error> {
        check_pin(pin)?;
        let mut item = Self(Zeroizing::new([0; SIZE]));
        item.0[0] = 1;
        getrandom::fill(&mut item.0[1..33]).map_err(|e| Error::Failed(e.to_string()))?;
        let key = item.derive(pin);
        item.0[33..65].copy_from_slice(&mac(&key, CHECK).finalize().into_bytes());
        Ok(item)
    }

    fn read(bytes: &[u8]) -> Result<Self, Error> {
        if bytes.len() != SIZE || bytes[0] != 1 {
            return Err(Error::Missing);
        }
        let mut item = Self(Zeroizing::new([0; SIZE]));
        item.0.copy_from_slice(bytes);
        Ok(item)
    }

    fn derive(&self, pin: &[u8]) -> Key {
        let mut key = Key::default();
        pbkdf2_hmac::<Sha256>(pin, &self.0[1..33], ROUNDS, &mut key[..]);
        key
    }

    fn verify(&self, pin: &[u8], salt: &[u8]) -> Option<[u8; 32]> {
        let key = self.derive(pin);
        mac(&key, CHECK).verify_slice(&self.0[33..65]).ok()?;
        Some(output(&key, salt))
    }

    // Charge the attempt before checking it, even if the process is killed.
    // After three misses wait 30 s, then double up to one hour.
    fn attempt(
        &mut self,
        pin: &[u8],
        salt: &[u8],
        now: u64,
        mut save: impl FnMut(&[u8]) -> Result<(), Error>,
    ) -> Result<[u8; 32], Error> {
        check_pin(pin)?;
        let retry_at = u64::from_be_bytes(self.0[66..].try_into().expect("8-byte timestamp"));
        if now < retry_at {
            return Err(Error::PinRetry(retry_at - now));
        }
        let misses = self.0[65].saturating_add(1);
        let wait = if misses < 3 {
            0
        } else {
            (30_u64 << (misses - 3).min(7)).min(3600)
        };
        self.0[65] = misses;
        self.0[66..].copy_from_slice(&now.saturating_add(wait).to_be_bytes());
        save(&self.0[..])?;
        let key = self.verify(pin, salt).ok_or(Error::PinRetry(wait))?;
        self.0[65..].fill(0);
        save(&self.0[..])?;
        Ok(key)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_exactly_six_ascii_digits() {
        for invalid in ["", "12345", "1234567", "12345 ", "1a3456", "１２３"] {
            assert!(check_pin(invalid.as_bytes()).is_err());
        }
        assert!(check_pin(b"001234").is_ok());
        assert!(Credential::read(&[0; SIZE]).is_err());
        assert!(Credential::read(&[1; SIZE - 1]).is_err());
    }

    #[test]
    fn cooldown_survives_reload_and_success_resets_it() {
        let pin = b"001234";
        let salt = [7; 32];
        let mut item = Credential::new(pin).unwrap();
        let expected = item.verify(pin, &salt).unwrap();
        assert_ne!(expected, item.verify(pin, &[8; 32]).unwrap());
        let mut bytes = vec![];
        for wait in [0, 0, 30] {
            assert_eq!(
                item.attempt(b"001235", &salt, 10, |data| {
                    bytes = data.to_vec();
                    Ok(())
                }),
                Err(Error::PinRetry(wait))
            );
        }
        let mut reloaded = Credential::read(&bytes).unwrap();
        assert_eq!(
            reloaded.attempt(pin, &salt, 20, |_| panic!()),
            Err(Error::PinRetry(20))
        );
        assert_eq!(reloaded.attempt(pin, &salt, 40, |_| Ok(())), Ok(expected));
        assert_eq!(&reloaded.0[65..], &[0; 9]);
        assert_eq!(
            reloaded.attempt(pin, &salt, 41, |_| Err(Error::Missing)),
            Err(Error::Missing)
        );
    }
}
