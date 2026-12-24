//! Tearoff core: open exactly one shielded Zcash output with its outgoing cipher key.
//!
//! Everything cryptographic comes from the official `orchard`, `zcash_primitives`,
//! `zcash_note_encryption` and `zcash_address` crates. Nothing is re-implemented here.

use orchard::{
    keys::{FullViewingKey, Scope},
    note_encryption::{IronwoodDomain, OrchardDomain},
    Address, Note,
};
use serde_json::{json, Value};
use zcash_address::{
    unified::{self, Container, Encoding},
    ZcashAddress,
};
use zcash_note_encryption::{
    try_output_recovery_with_ock, Domain, EphemeralKeyBytes, OutgoingCipherKey,
};
use zcash_primitives::transaction::Transaction;
use zcash_protocol::consensus::{BranchId, NetworkType};

#[cfg(not(target_arch = "wasm32"))]
mod sign;

type Res<T> = Result<T, String>;

fn parse_tx(raw: &[u8]) -> Res<Transaction> {
    // v5+ transactions carry their own branch id; the argument only matters for old formats.
    Transaction::read(raw, BranchId::Nu5).map_err(|e| format!("cannot parse transaction: {e}"))
}

fn txid_hex(tx: &Transaction) -> String {
    tx.txid().to_string()
}

fn encode_orchard_address(to: &Address) -> Res<String> {
    let receiver = unified::Receiver::Orchard(to.to_raw_address_bytes());
    let ua = unified::Address::try_from_items(
        unified::Revision::R0,
        vec![unified::Uitem::Data(receiver)],
    )
    .map_err(|e| e.to_string())?;
    Ok(ua.encode(&NetworkType::Test))
}

fn opened(pool: &str, index: usize, note: Note, to: Address, memo: [u8; 512]) -> Res<Value> {
    let end = memo.iter().rposition(|b| *b != 0).map_or(0, |i| i + 1);
    // 0xF6 marks "no memo" (ZIP 302).
    let text = if memo[0] == 0xF6 { "" } else { std::str::from_utf8(&memo[..end]).unwrap_or("") };
    Ok(json!({
        "pool": pool,
        "index": index,
        "zatoshi": note.value().inner().to_string(),
        "receiver": hex::encode(to.to_raw_address_bytes()),
        "address": encode_orchard_address(&to)?,
        "memo": text,
    }))
}

/// Verifier side: only the raw transaction, the output position and its OCK.
pub fn open(raw: &[u8], pool: &str, index: usize, ock: [u8; 32]) -> Res<Value> {
    let tx = parse_tx(raw)?;
    let ock = OutgoingCipherKey(ock);
    macro_rules! open_in {
        ($bundle:expr, $domain:ident) => {{
            let bundle = $bundle.ok_or("the transaction has no bundle in that pool")?;
            let action = bundle.actions().iter().nth(index).ok_or("no such output")?;
            let domain = $domain::for_action(action);
            let (note, to, memo) = try_output_recovery_with_ock(
                &domain,
                &ock,
                action,
                &action.encrypted_note().out_ciphertext,
            )
            .ok_or("this key does not open this output")?;
            opened(pool, index, note, to, memo)?
        }};
    }
    let mut v = match pool {
        "ironwood" => open_in!(tx.ironwood_bundle(), IronwoodDomain),
        "orchard" => open_in!(tx.orchard_bundle(), OrchardDomain),
        _ => return Err("pool must be ironwood or orchard".into()),
    };
    v["txid"] = json!(txid_hex(&tx));
    Ok(v)
}

fn orchard_fvk(ufvk: &str) -> Res<FullViewingKey> {
    let (net, _, key) = unified::Ufvk::decode(ufvk.trim()).map_err(|e| format!("bad viewing key: {e}"))?;
    if net != NetworkType::Test {
        return Err("this demo accepts testnet viewing keys only".into());
    }
    key.items()
        .into_iter()
        .find_map(|item| match item {
            unified::Fvk::Orchard(bytes) => FullViewingKey::from_bytes(&bytes),
            _ => None,
        })
        .ok_or_else(|| "the viewing key has no Orchard component".into())
}

/// Payer side: find the outputs this viewing key *sent* and derive one OCK for each.
/// Change (sent back to ourselves) is flagged so it is never disclosed by accident.
pub fn disclose(raw: &[u8], ufvk: &str) -> Res<Value> {
    let tx = parse_tx(raw)?;
    let fvk = orchard_fvk(ufvk)?;
    let mut found = Vec::new();
    macro_rules! scan {
        ($bundle:expr, $domain:ident, $pool:expr) => {{
            if let Some(bundle) = $bundle {
                for (index, action) in bundle.actions().iter().enumerate() {
                    for scope in [Scope::External, Scope::Internal] {
                        let domain = $domain::for_action(action);
                        let ock = $domain::derive_ock(
                            &fvk.to_ovk(scope),
                            action.cv_net(),
                            &action.cmx().to_bytes(),
                            &EphemeralKeyBytes(action.encrypted_note().epk_bytes),
                        );
                        if let Some((note, to, memo)) = try_output_recovery_with_ock(
                            &domain,
                            &ock,
                            action,
                            &action.encrypted_note().out_ciphertext,
                        ) {
                            let mut v = opened($pool, index, note, to, memo)?;
                            v["ock"] = json!(hex::encode(ock.0));
                            v["change"] = json!(fvk.scope_for_address(&to) == Some(Scope::Internal));
                            found.push(v);
                            break;
                        }
                    }
                }
            }
        }};
    }
    scan!(tx.ironwood_bundle(), IronwoodDomain, "ironwood");
    scan!(tx.orchard_bundle(), OrchardDomain, "orchard");
    Ok(json!({ "txid": txid_hex(&tx), "outputs": found }))
}

/// Raw Orchard receiver (hex) of a testnet unified address, for allow-list comparison.
pub fn receiver(address: &str) -> Res<Value> {
    let parsed = ZcashAddress::try_from_encoded(address.trim()).map_err(|e| e.to_string())?;
    let (net, _, ua) = unified::Address::decode(&parsed.encode()).map_err(|e| e.to_string())?;
    if net != NetworkType::Test {
        return Err("testnet addresses only".into());
    }
    ua.items()
        .into_iter()
        .find_map(|r| match r {
            unified::Receiver::Orchard(b) => Some(json!({ "receiver": hex::encode(b) })),
            _ => None,
        })
        .ok_or_else(|| "address has no Orchard receiver".into())
}

/// Default external Orchard-receiver unified address of a testnet viewing key.
pub fn address(ufvk: &str) -> Res<Value> {
    let to = orchard_fvk(ufvk)?.address_at(0u32, Scope::External);
    Ok(json!({ "address": encode_orchard_address(&to)? }))
}

/// JSON in, JSON out. Shared by the CLI and the browser build.
pub fn call(request: &str) -> String {
    fn run(request: &str) -> Res<Value> {
        let q: Value = serde_json::from_str(request).map_err(|e| e.to_string())?;
        let s = |k: &str| q[k].as_str().ok_or(format!("missing {k}"));
        let raw = || hex::decode(s("tx")?).map_err(|e| e.to_string());
        match s("op")? {
            "open" => {
                let ock = hex::decode(s("ock")?)
                    .ok()
                    .and_then(|b| <[u8; 32]>::try_from(b).ok())
                    .ok_or("ock must be 32 bytes of hex")?;
                let index = q["index"].as_u64().ok_or("missing index")? as usize;
                open(&raw()?, s("pool")?, index, ock)
            }
            "disclose" => disclose(&raw()?, s("ufvk")?),
            "receiver" => receiver(s("address")?),
            "address" => address(s("ufvk")?),
            #[cfg(not(target_arch = "wasm32"))]
            "sign" => sign::sign(
                &hex::decode(s("pczt")?).map_err(|e| e.to_string())?,
                &hex::decode(s("seed")?).map_err(|e| e.to_string())?,
            ),
            other => Err(format!("unknown op {other}")),
        }
    }
    match run(request) {
        Ok(v) => json!({ "ok": v }).to_string(),
        Err(e) => json!({ "error": e }).to_string(),
    }
}

/// Browser ABI: reserve `len` bytes, write the request there, call `tearoff_call`.
#[no_mangle]
pub extern "C" fn tearoff_alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()) as *mut u8
}

/// Returns a pointer to a 4-byte little-endian length followed by the JSON reply.
///
/// # Safety
/// `ptr`/`len` must come from `tearoff_alloc`.
#[no_mangle]
pub unsafe extern "C" fn tearoff_call(ptr: *mut u8, len: usize) -> *const u8 {
    let request = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let reply = call(std::str::from_utf8(&request).unwrap_or(""));
    let mut out = (reply.len() as u32).to_le_bytes().to_vec();
    out.extend_from_slice(reply.as_bytes());
    Box::leak(out.into_boxed_slice()).as_ptr()
}
