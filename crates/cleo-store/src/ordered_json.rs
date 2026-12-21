// SPDX-License-Identifier: MIT
// Copyright (c) 2026 kryptobaseddev
//
//! Insertion-order-preserving JSON value and RFC 6901 JSON Pointer helpers.
//!
//! `serde_json::Value` stores object keys in a `BTreeMap` (alphabetical order),
//! which reorders JSON payloads stored in `SQLite` (`verification_json`,
//! `acceptance_json`, LAFS envelopes) and breaks byte-for-byte parity with
//! Node's `JSON.stringify`. `OrderedJson` preserves exact insertion order with
//! zero extra crate dependencies.

use serde::de::{self, Deserializer, MapAccess, SeqAccess, Visitor};
use serde::ser::{SerializeMap, SerializeSeq};
use serde::{Deserialize, Serialize, Serializer};
use std::fmt;

/// A JSON value whose object entries retain their exact insertion order.
#[derive(Debug, Clone, PartialEq)]
pub enum OrderedJson {
    /// JSON `null`.
    Null,
    /// JSON boolean.
    Bool(bool),
    /// JSON number (exact `serde_json::Number` representation).
    Number(serde_json::Number),
    /// JSON string.
    String(String),
    /// JSON array.
    Array(Vec<OrderedJson>),
    /// JSON object preserving key insertion order.
    Object(Vec<(String, OrderedJson)>),
}

impl OrderedJson {
    /// Construct an object from ordered key-value pairs.
    #[must_use]
    pub fn object(entries: Vec<(String, OrderedJson)>) -> Self {
        Self::Object(entries)
    }

    /// Construct a string value.
    #[must_use]
    pub fn string(value: impl Into<String>) -> Self {
        Self::String(value.into())
    }

    /// Construct a signed integer value.
    #[must_use]
    pub fn int(value: i64) -> Self {
        Self::Number(serde_json::Number::from(value))
    }

    /// Construct an unsigned integer value.
    #[must_use]
    pub fn uint(value: u64) -> Self {
        Self::Number(serde_json::Number::from(value))
    }

    /// Parse a JSON string into an `OrderedJson` preserving object key order.
    ///
    /// # Errors
    ///
    /// Returns a `serde_json::Error` if `input` is not valid JSON.
    pub fn parse(input: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(input)
    }

    /// Serialize compactly (identical to Node's `JSON.stringify(value)`).
    ///
    /// # Errors
    ///
    /// Returns a `serde_json::Error` if serialization fails.
    pub fn to_compact_string(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string(self)
    }

    /// Serialize with 2-space indentation (identical to `JSON.stringify(v, null, 2)`).
    ///
    /// # Errors
    ///
    /// Returns a `serde_json::Error` if serialization fails.
    pub fn to_pretty_string(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string_pretty(self)
    }

    /// Look up a key on an object value.
    #[must_use]
    pub fn get(&self, key: &str) -> Option<&Self> {
        match self {
            Self::Object(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    /// Return the underlying string if this value is `OrderedJson::String`.
    #[must_use]
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(s) => Some(s.as_str()),
            _ => None,
        }
    }

    /// Return the underlying boolean if this value is `OrderedJson::Bool`.
    #[must_use]
    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(b) => Some(*b),
            _ => None,
        }
    }

    /// Return the underlying array slice if this value is `OrderedJson::Array`.
    #[must_use]
    pub fn as_array(&self) -> Option<&[Self]> {
        match self {
            Self::Array(items) => Some(items.as_slice()),
            _ => None,
        }
    }

    /// Return the underlying object entries if this value is `OrderedJson::Object`.
    #[must_use]
    pub fn as_object(&self) -> Option<&[(String, Self)]> {
        match self {
            Self::Object(entries) => Some(entries.as_slice()),
            _ => None,
        }
    }

    /// UTF-8 byte count matching `@cleocode/lafs/budgetEnforcement.ts#projectionFieldBytes`.
    ///
    /// Strings return their raw UTF-8 byte length (unquoted); every other JSON
    /// value returns the UTF-8 byte length of its compact JSON serialization.
    #[must_use]
    pub fn projection_field_bytes(&self) -> usize {
        match self {
            Self::String(s) => s.len(),
            other => other.to_compact_string().map_or(0, |s| s.len()),
        }
    }
}

impl Serialize for OrderedJson {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Null => serializer.serialize_unit(),
            Self::Bool(b) => serializer.serialize_bool(*b),
            Self::Number(n) => n.serialize(serializer),
            Self::String(s) => serializer.serialize_str(s),
            Self::Array(items) => {
                let mut seq = serializer.serialize_seq(Some(items.len()))?;
                for item in items {
                    seq.serialize_element(item)?;
                }
                seq.end()
            }
            Self::Object(entries) => {
                let mut map = serializer.serialize_map(Some(entries.len()))?;
                for (k, v) in entries {
                    map.serialize_entry(k, v)?;
                }
                map.end()
            }
        }
    }
}

impl<'de> Deserialize<'de> for OrderedJson {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct OrderedVisitor;

        impl<'de> Visitor<'de> for OrderedVisitor {
            type Value = OrderedJson;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("any valid JSON value")
            }

            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(OrderedJson::Null)
            }

            fn visit_bool<E: de::Error>(self, v: bool) -> Result<Self::Value, E> {
                Ok(OrderedJson::Bool(v))
            }

            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> {
                Ok(OrderedJson::Number(serde_json::Number::from(v)))
            }

            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> {
                Ok(OrderedJson::Number(serde_json::Number::from(v)))
            }

            fn visit_f64<E: de::Error>(self, v: f64) -> Result<Self::Value, E> {
                serde_json::Number::from_f64(v)
                    .map(OrderedJson::Number)
                    .ok_or_else(|| E::custom("non-finite JSON number"))
            }

            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(OrderedJson::String(v.to_owned()))
            }

            fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
                Ok(OrderedJson::String(v))
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut items = Vec::new();
                while let Some(item) = seq.next_element()? {
                    items.push(item);
                }
                Ok(OrderedJson::Array(items))
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut entries: Vec<(String, OrderedJson)> = Vec::new();
                while let Some((key, val)) = map.next_entry::<String, OrderedJson>()? {
                    // Match JS JSON.parse duplicate-key semantics: overwrite in place.
                    if let Some((_, existing)) = entries.iter_mut().find(|(k, _)| k == &key) {
                        *existing = val;
                    } else {
                        entries.push((key, val));
                    }
                }
                Ok(OrderedJson::Object(entries))
            }
        }

        deserializer.deserialize_any(OrderedVisitor)
    }
}

/// Whether `value` is a syntactic RFC 6901 JSON Pointer (`""` or starts with `'/'`).
#[must_use]
pub fn is_json_pointer(value: &str) -> bool {
    value.is_empty() || value.starts_with('/')
}

/// Decode one RFC 6901 reference token (`~1` -> `/`, then `~0` -> `~`).
fn decode_pointer_token(token: &str) -> String {
    token.replace("~1", "/").replace("~0", "~")
}

/// Parse an unsigned RFC 6901 array index (`0` or `[1-9][0-9]*`).
fn parse_pointer_index(token: &str) -> Option<usize> {
    if token == "0" {
        return Some(0);
    }
    let bytes = token.as_bytes();
    if bytes.is_empty() || bytes[0] == b'0' || !bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    token.parse::<usize>().ok()
}

/// Extract a value from `document` using an RFC 6901 JSON Pointer.
///
/// Mirrors `packages/core/src/dispatch/projection.ts#extractByJsonPointer`,
/// including the `/` alias for the whole document.
#[must_use]
pub fn extract_by_json_pointer<'a>(
    document: &'a OrderedJson,
    pointer: &str,
) -> Option<&'a OrderedJson> {
    if pointer.is_empty() || pointer == "/" {
        return Some(document);
    }
    let rest = pointer.strip_prefix('/')?;
    let mut current = document;
    for raw_token in rest.split('/') {
        let token = decode_pointer_token(raw_token);
        match current {
            OrderedJson::Array(items) => {
                let idx = parse_pointer_index(&token)?;
                current = items.get(idx)?;
            }
            OrderedJson::Object(entries) => {
                current = entries.iter().find(|(k, _)| k == &token).map(|(_, v)| v)?;
            }
            _ => return None,
        }
    }
    Some(current)
}

/// Serialize a resolved `--field <pointer>` value matching
/// `packages/core/src/dispatch/projection.ts#serializePointerValue`.
///
/// # Errors
///
/// Returns a `serde_json::Error` if serialization fails.
pub fn serialize_pointer_value(value: &OrderedJson) -> Result<String, serde_json::Error> {
    match value {
        OrderedJson::String(s) => Ok(s.clone()),
        OrderedJson::Null | OrderedJson::Bool(_) | OrderedJson::Number(_) => {
            value.to_compact_string()
        }
        OrderedJson::Array(_) | OrderedJson::Object(_) => value.to_pretty_string(),
    }
}
