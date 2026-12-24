//! TESTNET signer for the demo wallet, using the official `pczt` Signer role.
//! Needed because the published WASM signers did not yet accept the current testnet branch.

use orchard::keys::{SpendAuthorizingKey, SpendingKey};
use pczt::{roles::signer::Signer, Pczt};
use rand::{rand_core::UnwrapErr, rngs::SysRng};
use serde_json::{json, Value};
use zcash_protocol::consensus::NetworkType;

pub fn sign(pczt: &[u8], seed: &[u8]) -> Result<Value, String> {
    // ZIP 32 account 0, coin type 1 (testnet). The network check below rejects mainnet PCZTs.
    let sk = SpendingKey::from_zip32_seed(seed, 1, zip32::AccountId::ZERO).map_err(|e| format!("{e:?}"))?;
    let ask = SpendAuthorizingKey::from(&sk);
    let parsed = Pczt::parse(pczt).map_err(|e| format!("bad PCZT: {e:?}"))?;
    let mut signer = Signer::new(parsed, NetworkType::Test).map_err(|e| format!("{e:?}"))?;
    let mut signed = 0u32;
    // Dummy actions do not belong to this key and are refused; that is expected.
    for index in 0..64 {
        signed += u32::from(signer.sign_ironwood(UnwrapErr(SysRng), index, &ask).is_ok());
        signed += u32::from(signer.sign_orchard(UnwrapErr(SysRng), index, &ask).is_ok());
    }
    if signed == 0 {
        return Err("this key controls none of the spends".into());
    }
    let out = signer.finish().serialize().map_err(|e| format!("{e:?}"))?;
    Ok(json!({ "pczt": hex::encode(out), "signed": signed }))
}
