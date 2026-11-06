//! At-rest protection of collaborative secrets.
//!
//! The core never decides how a secret is protected: the host installs a `SecretVault`. Windows
//! gets DPAPI by default; Android installs a Keystore-backed vault. Whatever the vault returns is
//! stored as an opaque blob, so the on-disk format is the vault's own.

use std::sync::{Arc, OnceLock};

use zeroize::Zeroizing;

use crate::identity::IdentityError;

pub trait SecretVault: Send + Sync {
    fn protect(&self, secret: &[u8]) -> Result<Vec<u8>, IdentityError>;
    fn unprotect(&self, blob: &[u8]) -> Result<Zeroizing<Vec<u8>>, IdentityError>;
}

static VAULT: OnceLock<Arc<dyn SecretVault>> = OnceLock::new();

/// Installs the host vault. Must run before the first secret is read or written; a second call is
/// refused so a secret is never protected by one vault and read through another.
pub fn install(vault: Arc<dyn SecretVault>) -> Result<(), Arc<dyn SecretVault>> {
    VAULT.set(vault)
}

pub(crate) fn current() -> &'static Arc<dyn SecretVault> {
    VAULT.get_or_init(default_vault)
}

#[cfg(windows)]
fn default_vault() -> Arc<dyn SecretVault> {
    Arc::new(DpapiVault)
}

#[cfg(not(windows))]
fn default_vault() -> Arc<dyn SecretVault> {
    Arc::new(UnsupportedVault)
}

/// DPAPI optional entropy. Ties the ciphertext to this purpose, so a blob lifted from another
/// NetsuRush file cannot be unprotected as an identity.
#[cfg(windows)]
const DPAPI_ENTROPY: &[u8] = b"NetsuRush.collab.device-identity.v1";

/// Windows DPAPI, scoped to the current Windows account.
#[cfg(windows)]
pub struct DpapiVault;

#[cfg(windows)]
impl SecretVault for DpapiVault {
    fn protect(&self, secret: &[u8]) -> Result<Vec<u8>, IdentityError> {
        dpapi::run(secret, dpapi::Direction::Protect)
    }

    fn unprotect(&self, blob: &[u8]) -> Result<Zeroizing<Vec<u8>>, IdentityError> {
        dpapi::run(blob, dpapi::Direction::Unprotect).map(Zeroizing::new)
    }
}

/// Refuses every secret, so a platform without an installed vault fails loudly.
#[cfg(not(windows))]
struct UnsupportedVault;

#[cfg(not(windows))]
impl SecretVault for UnsupportedVault {
    fn protect(&self, _secret: &[u8]) -> Result<Vec<u8>, IdentityError> {
        Err(IdentityError::Unsupported)
    }

    fn unprotect(&self, _blob: &[u8]) -> Result<Zeroizing<Vec<u8>>, IdentityError> {
        Err(IdentityError::Unsupported)
    }
}

#[cfg(windows)]
mod dpapi {
    use super::DPAPI_ENTROPY;
    use crate::identity::IdentityError;
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    pub enum Direction {
        Protect,
        Unprotect,
    }

    /// One body for both directions: the two DPAPI calls take and return the same blob shape, and
    /// the output buffer must be released with `LocalFree` either way.
    pub fn run(input: &[u8], direction: Direction) -> Result<Vec<u8>, IdentityError> {
        let input_blob = CRYPT_INTEGER_BLOB {
            cbData: input.len() as u32,
            pbData: input.as_ptr() as *mut u8,
        };
        let entropy_blob = CRYPT_INTEGER_BLOB {
            cbData: DPAPI_ENTROPY.len() as u32,
            pbData: DPAPI_ENTROPY.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB::default();

        // SAFETY: both input blobs point at live slices for the duration of the call, and the
        // output buffer allocated by DPAPI is copied then freed before returning.
        let result = unsafe {
            match direction {
                Direction::Protect => CryptProtectData(
                    &input_blob,
                    None,
                    Some(&entropy_blob),
                    None,
                    None,
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                ),
                Direction::Unprotect => CryptUnprotectData(
                    &input_blob,
                    None,
                    Some(&entropy_blob),
                    None,
                    None,
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                ),
            }
        };
        result.map_err(|err| IdentityError::Dpapi(err.message().to_string()))?;

        // SAFETY: DPAPI reports how many bytes it wrote and owns the buffer until `LocalFree`.
        let bytes =
            unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
        unsafe {
            let _ = LocalFree(Some(HLOCAL(output.pbData as *mut _)));
        }
        Ok(bytes)
    }
}
