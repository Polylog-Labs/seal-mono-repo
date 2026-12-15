//! Bound JSON structure before typed deserialization, including duplicate keys
//! inside execution objects (which serde_json::Value otherwise overwrites).

use anyhow::{Result, ensure};
use serde::{
    Deserializer,
    de::{self, DeserializeOwned, DeserializeSeed, MapAccess, SeqAccess, Visitor},
};
use serde_json::{Deserializer as JsonDeserializer, Map, Value};
use std::{
    fmt::{Formatter, Result as FmtResult},
    result::Result as StdResult,
};

/// The largest request body: a sealed submission of the larger size class (192 KiB, two proofs and
/// their memos) as base64, its KEM ciphertext and its quote, with room to spare (288 KiB).
pub const MAX_BODY: usize = 589_824;
/// The largest string is the largest submission envelope's ciphertext, in base64.
const MAX_STRING: usize = (crate::domain::relay::CLASS_BYTES[1] + 16).div_ceil(3) * 4;
/// The longest array: a consolidation proof's 173 public values.
const MAX_ARRAY: usize = crate::domain::stark::CONSOLIDATE_VALUES;
struct Bounded(u8);
impl<'de> DeserializeSeed<'de> for Bounded {
    type Value = Value;
    fn deserialize<D: Deserializer<'de>>(self, d: D) -> StdResult<Value, D::Error> {
        if self.0 > 8 {
            return Err(de::Error::custom("JSON too deep"));
        }
        d.deserialize_any(self)
    }
}
impl<'de> Visitor<'de> for Bounded {
    type Value = Value;
    fn expecting(&self, f: &mut Formatter) -> FmtResult {
        f.write_str("bounded JSON")
    }
    fn visit_bool<E: de::Error>(self, v: bool) -> StdResult<Value, E> {
        Ok(v.into())
    }
    fn visit_u64<E: de::Error>(self, v: u64) -> StdResult<Value, E> {
        Ok(v.into())
    }
    fn visit_i64<E: de::Error>(self, v: i64) -> StdResult<Value, E> {
        Ok(v.into())
    }
    fn visit_unit<E: de::Error>(self) -> StdResult<Value, E> {
        Ok(Value::Null)
    }
    fn visit_str<E: de::Error>(self, v: &str) -> StdResult<Value, E> {
        if v.len() > MAX_STRING {
            return Err(E::custom("String too long"));
        }
        Ok(v.into())
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut a: A) -> StdResult<Value, A::Error> {
        let mut out = Vec::new();
        while let Some(v) = a.next_element_seed(Bounded(self.0 + 1))? {
            if out.len() >= MAX_ARRAY {
                return Err(de::Error::custom("Array too long"));
            }
            out.push(v);
        }
        Ok(Value::Array(out))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> StdResult<Value, A::Error> {
        let mut out = Map::new();
        while let Some(key) = a.next_key::<String>()? {
            if key.len() > 64 || out.len() >= 32 || out.contains_key(&key) {
                return Err(de::Error::custom("Invalid object keys"));
            }
            out.insert(key, a.next_value_seed(Bounded(self.0 + 1))?);
        }
        Ok(Value::Object(out))
    }
}
pub fn parse<T: DeserializeOwned>(bytes: &[u8], limit: usize) -> Result<T> {
    ensure!(bytes.len() <= limit, "Request too large");
    let mut d = JsonDeserializer::from_slice(bytes);
    let value = Bounded(0).deserialize(&mut d)?;
    d.end()?;
    Ok(serde_json::from_value(value)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_ambiguous_and_unbounded_wire_data() {
        for input in [
            r#"{"a":1,"a":2}"#.to_owned(),
            r#"{"execution":{"fee":"1","fee":"2"}}"#.to_owned(),
            format!("{}0{}", "[".repeat(10), "]".repeat(10)),
            format!("[{}0]", "0,".repeat(MAX_ARRAY)),
            "{} {}".into(),
            "1e99".into(),
        ] {
            assert!(parse::<Value>(input.as_bytes(), MAX_BODY).is_err());
        }
        assert!(parse::<Value>(br#"{"proof":{"signals":["0","1"]}}"#, MAX_BODY).is_ok());
        assert!(
            parse::<Value>(
                format!("[{}0]", "0,".repeat(MAX_ARRAY - 1)).as_bytes(),
                MAX_BODY
            )
            .is_ok()
        );
        assert!(parse::<Value>(b"{}", 1).is_err());
    }
}
