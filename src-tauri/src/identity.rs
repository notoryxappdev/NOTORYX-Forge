//! A radio's identity is a private key and the public key made from it. Before a
//! backup is trusted with it, Forge works the public key out again from the
//! private one and compares it with the public key the radio reports.

use anyhow::{anyhow, bail, Result};
use curve25519_dalek::{edwards::EdwardsPoint, montgomery::MontgomeryPoint};

/// Whether two keys belong together. Meshtastic keys are base64 (X25519, 32
/// bytes each). MeshCore keys are hex (Ed25519: a 64-byte expanded private key
/// and a 32-byte public key).
pub fn key_pair_ok(system: &str, private_key: &str, public_key: &str) -> Result<bool> {
    let (private, public) = match system {
        "meshtastic" => (unb64(private_key)?, unb64(public_key)?),
        "meshcore" => (unhex(private_key)?, unhex(public_key)?),
        _ => bail!("Unknown radio system {system}"),
    };
    let want = if system == "meshtastic" { 32 } else { 64 };
    if private.len() != want || public.len() != 32 || private.iter().all(|&b| b == 0) {
        return Ok(false);
    }
    let scalar: [u8; 32] = private[..32].try_into()?;
    let made = match system {
        "meshtastic" => MontgomeryPoint::mul_base_clamped(scalar).to_bytes(),
        _ => EdwardsPoint::mul_base_clamped(scalar).compress().to_bytes(),
    };
    Ok(made[..] == public[..])
}

fn unb64(s: &str) -> Result<Vec<u8>> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(s.trim()).map_err(|_| anyhow!("That key isn't valid base64"))
}

fn unhex(s: &str) -> Result<Vec<u8>> {
    hex::decode(s.trim()).map_err(|_| anyhow!("That key isn't valid hex"))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use sha2::{Digest, Sha512};

    /// An expanded Ed25519 private key and its public key, both hex, from a seed.
    pub(crate) fn meshcore_pair(seed: [u8; 32]) -> (String, String) {
        let mut k: [u8; 64] = Sha512::digest(seed).into();
        k[0] &= 248;
        k[31] = (k[31] & 63) | 64;
        let public = EdwardsPoint::mul_base_clamped(k[..32].try_into().unwrap()).compress().to_bytes();
        (hex::encode(k), hex::encode(public))
    }

    #[test]
    fn meshtastic_keys_match_the_published_x25519_example() {
        // RFC 7748, section 6.1.
        use base64::Engine;
        let b = |h: &str| base64::engine::general_purpose::STANDARD.encode(hex::decode(h).unwrap());
        let private = b("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a");
        let public = b("8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a");
        assert!(key_pair_ok("meshtastic", &private, &public).unwrap());
        assert!(!key_pair_ok("meshtastic", &public, &private).unwrap());
        assert!(!key_pair_ok("meshtastic", "", &public).unwrap());
        assert!(key_pair_ok("meshtastic", "not base64!", &public).is_err());
    }

    #[test]
    fn meshcore_keys_match_the_published_ed25519_example() {
        // RFC 8032, section 7.1, test 1.
        let seed = hex::decode("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60").unwrap();
        let (private, public) = meshcore_pair(seed.try_into().unwrap());
        assert_eq!(public, "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
        assert!(key_pair_ok("meshcore", &private, &public.to_uppercase()).unwrap());
        let (_, other) = meshcore_pair([7; 32]);
        assert!(!key_pair_ok("meshcore", &private, &other).unwrap());
        assert!(!key_pair_ok("meshcore", &"00".repeat(64), &public).unwrap());
        assert!(!key_pair_ok("meshcore", &private[..64], &public).unwrap());
    }
}
