// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title Checks one disclosed Zcash (Ironwood) output inside the EVM
/// @notice Given a block header, a transaction and the outgoing cipher key of ONE output, this
///         contract works out from the bytes alone that the block carries proof of work, that the
///         transaction is in it, and what that output paid, to whom and with which memo.
/// @dev Stateless and ownerless. It does not know which chain of blocks is the longest, and it does
///      not check the zero-knowledge proofs inside the block: it relies on miners for that, as any
///      light client does. Only version 6 transactions and the Ironwood pool are supported.
///      Rules: Zcash protocol specification, ZIP 244, ZIP 229 and ZIP 2005.
contract ShieldedPaymentVerifier {
    uint256 internal constant P = 0x40000000000000000000000000000000224698fc094cf91b992d30ed00000001;
    uint256 internal constant R = 0x40000000000000000000000000000000224698fc0994a8dd8c46eb2100000001;
    /// Sinsemilla Q for "z.cash:Orchard-NoteCommit-M", and the blinding base "z.cash:Orchard-NoteCommit-r".
    uint256 internal constant QX = 0x178007a056fbcd0df79ff2b479b0ed5dc5960f5afd46dd2a320eba0940a8745d;
    uint256 internal constant QY = 0x32a058938ac670834ebec2d96ef4c92c8822128881db5e9e87270a5a7349ac63;
    uint256 internal constant RX = 0x26b206c328a94533cd239fab936f3df2239ec55cfc14a47c2c022c480ffc6e13;
    uint256 internal constant RY = 0x3cde564b686dc04ca9541a2f2366e1c679c7c07823e0dcf6c34153c622cf37e3;
    /// keccak256 of the 1024 Sinsemilla S points, x then y, 32 bytes each.
    bytes32 public constant TABLE_HASH = 0xc8e6e28574e78071d23257f9551ddf8df5aa6e0b20f0c861ae0cb5ac758c60cc;

    uint256 internal constant ACTION = 820;
    uint256 internal constant HEADER = 1487;
    uint256 internal constant POINTS_PER_PART = 380;

    address internal immutable part0;
    address internal immutable part1;
    address internal immutable part2;

    struct Proof {
        bytes header; // full raw block header with its Equihash solution
        bytes32[] branch; // Merkle siblings of the transaction, in hashing byte order
        uint256 position; // index of the transaction in the block
        bytes20 txHead; // version, group id, branch id, lock time, expiry
        bytes32 transparentDigest;
        bytes32 saplingDigest;
        bytes32 orchardDigest;
        bytes actions; // the Ironwood actions, 820 bytes each
        bytes9 tail; // flags and value balance
        uint256 output; // which action is disclosed
        bytes32 ock; // its outgoing cipher key
    }

    /// A Zcash address: diversifier, and pk_d and g_d as Pallas points.
    struct Receiver {
        bytes11 d;
        uint256 pkX;
        uint256 pkY;
        uint256 gX;
        uint256 gY;
    }

    struct Payment {
        bytes32 blockHash; // display order, like explorers
        uint256 blockTime;
        bytes32 txid; // display order
        uint64 zatoshi;
        bytes memo; // 512 bytes
    }

    error BadTable();
    error BadHeader();
    error NotEnoughWork();
    error BadEquihash();
    error NotInBlock();
    error BadTransaction();
    error KeyDoesNotOpen();
    error OtherReceiver();
    error CommitmentMismatch();
    error PrecompileFailed();

    constructor(address a, address b, address c) {
        (part0, part1, part2) = (a, b, c);
        // Each part starts with a STOP byte so it can never run as code.
        bytes memory all = new bytes(1024 * 64);
        uint256 at;
        address[3] memory parts = [a, b, c];
        for (uint256 i; i < 3; i++) {
            uint256 size = (i == 2 ? 1024 - 2 * POINTS_PER_PART : POINTS_PER_PART) * 64;
            address part = parts[i];
            if (part.code.length != size + 1) revert BadTable();
            assembly {
                extcodecopy(part, add(add(all, 32), at), 1, size)
            }
            at += size;
        }
        if (keccak256(all) != TABLE_HASH) revert BadTable();
    }

    /// @notice Opens the disclosed output, or reverts with the first thing that is wrong.
    /// @param maxTarget the easiest block target the caller accepts.
    function open(Proof calldata p, Receiver calldata to, uint256 maxTarget)
        external
        view
        returns (Payment memory out)
    {
        bytes32 root;
        (out.blockHash, root, out.blockTime) = _checkHeader(p.header, maxTarget);
        bytes32 id = _txid(p);
        bytes32 node = id;
        uint256 position = p.position;
        for (uint256 i; i < p.branch.length; i++) {
            node = position & 1 == 0 ? _sha256d(node, p.branch[i]) : _sha256d(p.branch[i], node);
            position >>= 1;
        }
        if (node != root || position != 0) revert NotInBlock();
        out.txid = bytes32(_swap(uint256(id)));
        (out.zatoshi, out.memo) = _openOutput(p.actions[p.output * ACTION:(p.output + 1) * ACTION], p.ock, to);
    }

    // ---------------------------------------------------------------- block

    function _checkHeader(bytes calldata header, uint256 maxTarget)
        internal
        view
        returns (bytes32 hash, bytes32 root, uint256 time)
    {
        if (header.length != HEADER || bytes3(header[140:143]) != 0xfd4005) revert BadHeader();
        uint256 value = _swap(uint256(sha256(abi.encodePacked(sha256(header)))));
        uint256 bits = _swap(uint256(bytes32(bytes4(header[104:108]))));
        uint256 exponent = bits >> 24;
        // Zcash targets are far above 2^24 and below 2^255, so other encodings are refused.
        if (bits & 0x800000 != 0 || exponent < 4 || exponent > 32) revert BadHeader();
        uint256 target = (bits & 0x7fffff) << (8 * (exponent - 3));
        if (target > maxTarget || value > target) revert NotEnoughWork();
        _checkEquihash(header);
        return (bytes32(value), bytes32(header[36:68]), _swap(uint256(bytes32(bytes4(header[100:104])))));
    }

    /// Equihash (200, 9): 512 distinct indices whose hashes collide 20 bits at a time and XOR to zero.
    function _checkEquihash(bytes calldata header) internal view {
        uint256[] memory xors = new uint256[](512);
        uint256[] memory firsts = new uint256[](512);
        uint256[] memory seen = new uint256[](8192);
        // One BLAKE2b input buffer per block. The first 128 header bytes are the same for every index.
        (bytes32 s0, bytes32 s1) = _blakeInit("ZcashPoW\xc8\x00\x00\x00\x09\x00\x00\x00", 50);
        bool ok = true;
        assembly ("memory-safe") {
            let buf := mload(0x40) // 213 bytes of precompile input, then 64 of output
            let res := add(buf, 224)
            mstore(buf, 0)
            mstore(add(buf, 160), 0)
            mstore(add(buf, 192), 0)
            mstore8(add(buf, 3), 12)
            mstore(add(buf, 4), s0)
            mstore(add(buf, 36), s1)
            calldatacopy(add(buf, 68), header.offset, 128)
            mstore8(add(buf, 196), 128)
            ok := staticcall(gas(), 9, buf, 213, res, 64)
            s0 := mload(res)
            s1 := mload(add(res, 32))
            // Second and last block: 12 header bytes, then the index.
            calldatacopy(add(buf, 68), calldatasize(), 128)
            calldatacopy(add(buf, 68), add(header.offset, 128), 12)
            mstore(add(buf, 4), s0)
            mstore(add(buf, 36), s1)
            mstore8(add(buf, 196), 144)
            mstore8(add(buf, 212), 1)
            let solution := add(header.offset, 143)
            for { let i := 0 } lt(i, 512) { i := add(i, 1) } {
                let bit_ := mul(i, 21)
                let index := and(shr(sub(235, and(bit_, 7)), calldataload(add(solution, shr(3, bit_)))), 0x1fffff)
                // Distinctness bitmap.
                let slot := add(add(seen, 32), shl(5, shr(8, index)))
                let mask := shl(and(index, 255), 1)
                let word := mload(slot)
                if and(word, mask) { ok := 0 }
                mstore(slot, or(word, mask))
                let half := shr(1, index)
                mstore8(add(buf, 80), half)
                mstore8(add(buf, 81), shr(8, half))
                mstore8(add(buf, 82), shr(16, half))
                ok := and(ok, staticcall(gas(), 9, buf, 213, res, 64))
                mstore(add(add(xors, 32), shl(5, i)), shr(56, mload(add(res, mul(25, and(index, 1))))))
                mstore(add(add(firsts, 32), shl(5, i)), index)
            }
            let count := 512
            for { let zeroBits := 20 } gt(count, 1) { zeroBits := add(zeroBits, 20) } {
                count := shr(1, count)
                for { let i := 0 } lt(i, count) { i := add(i, 1) } {
                    let x := add(add(xors, 32), shl(6, i))
                    let f := add(add(firsts, 32), shl(6, i))
                    let v := xor(mload(x), mload(add(x, 32)))
                    if shr(sub(200, zeroBits), v) { ok := 0 }
                    let first := mload(f)
                    if iszero(lt(first, mload(add(f, 32)))) { ok := 0 }
                    mstore(add(add(xors, 32), shl(5, i)), v)
                    mstore(add(add(firsts, 32), shl(5, i)), first)
                }
            }
            if mload(add(xors, 32)) { ok := 0 }
        }
        if (!ok) revert BadEquihash();
    }

    function _sha256d(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return sha256(abi.encodePacked(sha256(abi.encodePacked(a, b))));
    }

    // ---------------------------------------------------------------- transaction

    /// The transaction id of a version 6 transaction, in hashing byte order.
    function _txid(Proof calldata p) internal view returns (bytes32) {
        uint256 n = p.actions.length / ACTION;
        if (n == 0 || p.actions.length % ACTION != 0 || p.output >= n) revert BadTransaction();
        // Version 6 with the overwinter bit, and its version group id.
        if (bytes8(p.txHead) != 0x0600008098b684d8) revert BadTransaction();
        bytes memory compact = new bytes(148 * n);
        bytes memory memos = new bytes(512 * n);
        bytes memory rest = new bytes(160 * n);
        bytes calldata actions = p.actions;
        assembly ("memory-safe") {
            // An action is cv 32, nullifier 32, rk 32, cmx 32, epk 32, enc 580, out 80.
            let a := actions.offset
            let c := add(compact, 32)
            let m := add(memos, 32)
            let r := add(rest, 32)
            for { let i := 0 } lt(i, n) { i := add(i, 1) } {
                calldatacopy(c, add(a, 32), 32)
                calldatacopy(add(c, 32), add(a, 96), 116)
                calldatacopy(m, add(a, 212), 512)
                calldatacopy(r, a, 32)
                calldatacopy(add(r, 32), add(a, 64), 32)
                calldatacopy(add(r, 64), add(a, 724), 96)
                a := add(a, ACTION)
                c := add(c, 148)
                m := add(m, 512)
                r := add(r, 160)
            }
        }
        bytes32 ironwood = _blake32(
            "ZTxIdIronwd_H_v6",
            abi.encodePacked(
                _blake32("ZTxIdIrnActCH_v6", compact),
                _blake32("ZTxIdIrnActMH_v6", memos),
                _blake32("ZTxIdIrnActNH_v6", rest),
                p.tail
            )
        );
        // "ZcashTxHash_" and the consensus branch id.
        bytes16 personal = bytes16("ZcashTxHash_") | (bytes16(bytes4(uint32(uint160(p.txHead) >> 64))) >> 96);
        return _blake32(
            personal,
            abi.encodePacked(
                _blake32("ZTxIdHeadersHash", abi.encodePacked(p.txHead)),
                p.transparentDigest,
                p.saplingDigest,
                p.orchardDigest,
                ironwood
            )
        );
    }

    // ---------------------------------------------------------------- the one output

    function _openOutput(bytes calldata action, bytes32 ock, Receiver calldata to)
        internal
        view
        returns (uint64 zatoshi, bytes memory memo)
    {
        bytes32 epk = bytes32(action[128:160]);
        uint256 esk;
        {
            // The one-output key gives the receiver's pk_d and the ephemeral secret.
            bytes memory small = _decrypt(ock, action[740:820]);
            bytes32 pk;
            assembly ("memory-safe") {
                pk := mload(add(small, 32))
                esk := mload(add(small, 64))
            }
            esk = _swap(esk);
            if (pk != _encode(to.pkX, to.pkY)) revert OtherReceiver();
            if (esk == 0 || esk >= R) revert KeyDoesNotOpen();
        }
        bytes memory note;
        {
            (uint256 x, uint256 y) = _affine(_mul(esk, to.pkX, to.pkY));
            note = _decrypt(_blake32("Zcash_OrchardKDF", abi.encodePacked(_encode(x, y), epk)), action[160:740]);
            // What the merchant can read is the same text only if epk = [esk] g_d.
            (x, y) = _affine(_mul(esk, to.gX, to.gY));
            if (_encode(x, y) != epk) revert KeyDoesNotOpen();
        }
        bytes32 rseed;
        bytes11 d;
        bytes8 value;
        assembly ("memory-safe") {
            d := and(mload(add(note, 33)), shl(168, not(0)))
            value := and(mload(add(note, 44)), shl(192, not(0)))
            rseed := mload(add(note, 52))
        }
        if (note[0] != 0x03) revert KeyDoesNotOpen();
        if (d != to.d) revert OtherReceiver();
        if (!_commits(to, value, bytes32(action[32:64]), rseed, bytes32(action[96:128]))) revert CommitmentMismatch();
        zatoshi = uint64(_swap(uint256(bytes32(value))));
        memo = new bytes(512);
        assembly ("memory-safe") {
            mcopy(add(memo, 32), add(note, 84), 512)
        }
    }

    /// Recomputes the note commitment. This ties value and receiver to what the network accepted.
    function _commits(Receiver calldata to, bytes8 value, bytes32 rho, bytes32 rseed, bytes32 cmx)
        internal
        view
        returns (bool)
    {
        bytes32 g = _encode(to.gX, to.gY);
        bytes32 pk = _encode(to.pkX, to.pkY);
        uint256 psi = _wide(abi.encodePacked(rseed, bytes1(0x09), rho), P);
        // ZIP 2005: Ironwood binds the blinding factor to every field of the note.
        uint256 rcm = _wide(abi.encodePacked(rseed, bytes1(0x0b), g, pk, value, rho, bytes32(_swap(psi))), R);

        // 1086 message bits, least significant first: g 256, pk 256, value 64, rho 255, psi 255.
        uint256 v = _swap(uint256(bytes32(value)));
        uint256 rhoNum = _swap(uint256(rho));
        uint256[5] memory words = [
            _swap(uint256(g)),
            _swap(uint256(pk)),
            v | (rhoNum << 64),
            (rhoNum >> 192) | (psi << 63),
            psi >> 193
        ];
        (uint256 x, uint256 y, uint256 z) = _sinsemilla(words);
        (uint256 bx, uint256 by) = _affine(_mul(rcm, RX, RY));
        (x, y, z) = _addAffine(x, y, z, bx, by);
        (x,) = _affine(Jacobian(x, y, z));
        return bytes32(_swap(x)) == cmx;
    }

    // ---------------------------------------------------------------- Pallas

    struct Jacobian {
        uint256 x;
        uint256 y;
        uint256 z;
    }

    /// 109 words of 10 bits; each step is (acc + S) + acc, sharing one z coordinate.
    function _sinsemilla(uint256[5] memory words) internal view returns (uint256 x, uint256 y, uint256 z) {
        (address a, address b, address c) = (part0, part1, part2);
        (x, y, z) = (QX, QY, 1);
        assembly ("memory-safe") {
            for { let i := 0 } lt(i, 1090) { i := add(i, 10) } {
                let at := add(words, shl(5, shr(8, i)))
                let off := and(i, 255)
                let w := shr(off, mload(at))
                // A word can straddle two slots; the fifth slot is the last one and never straddles.
                if gt(off, 246) { w := or(w, shl(sub(256, off), mload(add(at, 32)))) }
                w := and(w, 1023)
                switch lt(w, POINTS_PER_PART)
                case 1 { extcodecopy(a, 0, add(1, shl(6, w)), 64) }
                default {
                    w := sub(w, POINTS_PER_PART)
                    switch lt(w, POINTS_PER_PART)
                    case 1 { extcodecopy(b, 0, add(1, shl(6, w)), 64) }
                    default { extcodecopy(c, 0, add(1, shl(6, sub(w, POINTS_PER_PART))), 64) }
                }
                // acc + S, and acc rescaled to the same z.
                let zz := mulmod(z, z, P)
                let h := addmod(mulmod(mload(0), zz, P), sub(P, x), P)
                let r := addmod(mulmod(mload(32), mulmod(zz, z, P), P), sub(P, y), P)
                let hh := mulmod(h, h, P)
                let u := mulmod(x, hh, P)
                let s := mulmod(y, mulmod(h, hh, P), P)
                z := mulmod(z, h, P)
                let x3 := addmod(mulmod(r, r, P), sub(P, addmod(mulmod(h, hh, P), addmod(u, u, P), P)), P)
                let y3 := addmod(mulmod(r, addmod(u, sub(P, x3), P), P), sub(P, s), P)
                // (acc + S) + acc with equal z.
                h := addmod(u, sub(P, x3), P)
                r := addmod(s, sub(P, y3), P)
                hh := mulmod(h, h, P)
                let v := mulmod(x3, hh, P)
                x := addmod(mulmod(r, r, P), sub(P, addmod(v, mulmod(u, hh, P), P)), P)
                y := addmod(mulmod(r, addmod(v, sub(P, x), P), P), sub(P, mulmod(y3, mulmod(h, hh, P), P)), P)
                z := mulmod(z, h, P)
            }
        }
    }

    /// [k](px, py) for 0 < k < R. No exceptional case can occur for such k in a group of prime order R.
    function _mul(uint256 k, uint256 px, uint256 py) internal pure returns (Jacobian memory out) {
        if (k == 0) revert KeyDoesNotOpen();
        uint256 bit_ = 1 << 254;
        while (k & bit_ == 0) bit_ >>= 1;
        (uint256 x, uint256 y, uint256 z) = (px, py, 1);
        assembly ("memory-safe") {
            for { bit_ := shr(1, bit_) } bit_ { bit_ := shr(1, bit_) } {
                let yy := mulmod(y, y, P)
                let s := mulmod(4, mulmod(x, yy, P), P)
                let m := mulmod(3, mulmod(x, x, P), P)
                z := mulmod(2, mulmod(y, z, P), P)
                x := addmod(mulmod(m, m, P), sub(P, addmod(s, s, P)), P)
                y := addmod(mulmod(m, addmod(s, sub(P, x), P), P), sub(P, mulmod(8, mulmod(yy, yy, P), P)), P)
                if and(k, bit_) {
                    let zz := mulmod(z, z, P)
                    let h := addmod(mulmod(px, zz, P), sub(P, x), P)
                    let r := addmod(mulmod(py, mulmod(zz, z, P), P), sub(P, y), P)
                    let hh := mulmod(h, h, P)
                    let hhh := mulmod(h, hh, P)
                    let v := mulmod(x, hh, P)
                    x := addmod(mulmod(r, r, P), sub(P, addmod(hhh, addmod(v, v, P), P)), P)
                    y := addmod(mulmod(r, addmod(v, sub(P, x), P), P), sub(P, mulmod(y, hhh, P)), P)
                    z := mulmod(z, h, P)
                }
            }
        }
        (out.x, out.y, out.z) = (x, y, z);
    }

    function _addAffine(uint256 x, uint256 y, uint256 z, uint256 bx, uint256 by)
        internal
        pure
        returns (uint256, uint256, uint256)
    {
        uint256 zz = mulmod(z, z, P);
        uint256 h = addmod(mulmod(bx, zz, P), P - x, P);
        uint256 r = addmod(mulmod(by, mulmod(zz, z, P), P), P - y, P);
        uint256 hh = mulmod(h, h, P);
        uint256 hhh = mulmod(h, hh, P);
        uint256 v = mulmod(x, hh, P);
        uint256 x3 = addmod(mulmod(r, r, P), P - addmod(hhh, addmod(v, v, P), P), P);
        uint256 y3 = addmod(mulmod(r, addmod(v, P - x3, P), P), P - mulmod(y, hhh, P), P);
        return (x3, y3, mulmod(z, h, P));
    }

    /// Reverts on the point at infinity, which is also what an exceptional addition leaves behind.
    function _affine(Jacobian memory p) internal view returns (uint256 x, uint256 y) {
        uint256 z = p.z;
        if (z == 0) revert CommitmentMismatch();
        (bool ok, bytes memory out) =
            address(5).staticcall(abi.encode(uint256(32), uint256(32), uint256(32), z, P - 2, P));
        if (!ok) revert PrecompileFailed();
        uint256 inv = abi.decode(out, (uint256));
        uint256 inv2 = mulmod(inv, inv, P);
        return (mulmod(p.x, inv2, P), mulmod(p.y, mulmod(inv2, inv, P), P));
    }

    /// The 32-byte encoding of a point: x little endian, with the parity of y in the top bit.
    function _encode(uint256 x, uint256 y) internal pure returns (bytes32) {
        return bytes32(_swap(x | ((y & 1) << 255)));
    }

    // ---------------------------------------------------------------- hashing

    function _blakeInit(bytes16 personal, uint256 length) internal pure returns (bytes32 h0, bytes32 h1) {
        h0 = bytes32(
            uint256(0x08c9bcf367e6096a3ba7ca8485ae67bb2bf894fe72f36e3cf1361d5f3af54fa5) ^ (length << 248)
                ^ (uint256(0x0101) << 224)
        );
        h1 = bytes32(
            uint256(0xd182e6ad7f520e511f6c3e2b8c68059b6bbd41fbabd9831f79217e1319cde05b) ^ uint256(uint128(personal))
        );
    }

    /// Personalised BLAKE2b through the EVM's compression precompile.
    function _blake(bytes16 personal, uint256 length, bytes memory data)
        internal
        view
        returns (bytes32 h0, bytes32 h1)
    {
        (h0, h1) = _blakeInit(personal, length);
        bool ok = true;
        assembly ("memory-safe") {
            let buf := mload(0x40)
            let size := mload(data)
            let from := add(data, 32)
            mstore(buf, 0)
            mstore8(add(buf, 3), 12)
            mstore(add(buf, 4), h0)
            mstore(add(buf, 36), h1)
            for { let done := 0 } 1 {} {
                let left := sub(size, done)
                let last := lt(left, 129)
                let take := 128
                if last {
                    take := left
                    calldatacopy(add(buf, 68), calldatasize(), 128)
                }
                mcopy(add(buf, 68), add(from, done), take)
                done := add(done, take)
                // Byte counter, little endian (inputs stay far below 2^24), and the final flag.
                mstore(add(buf, 196), 0)
                mstore8(add(buf, 196), done)
                mstore8(add(buf, 197), shr(8, done))
                mstore8(add(buf, 198), shr(16, done))
                mstore8(add(buf, 212), last)
                ok := and(ok, staticcall(gas(), 9, buf, 213, add(buf, 4), 64))
                if last { break }
            }
            h0 := mload(add(buf, 4))
            h1 := mload(add(buf, 36))
        }
        if (!ok) revert PrecompileFailed();
    }

    function _blake32(bytes16 personal, bytes memory data) internal view returns (bytes32 h) {
        (h,) = _blake(personal, 32, data);
    }

    /// PRF^expand, read as a 512-bit little-endian number and reduced.
    function _wide(bytes memory data, uint256 modulus) internal view returns (uint256) {
        (bytes32 lo, bytes32 hi) = _blake("Zcash_ExpandSeed", 64, data);
        uint256 shift = addmod(type(uint256).max, 1, modulus);
        return addmod(mulmod(_swap(uint256(hi)), shift, modulus), _swap(uint256(lo)), modulus);
    }

    // ---------------------------------------------------------------- ChaCha20-Poly1305

    /// Decrypts with an all-zero nonce and no extra data, and checks the tag first.
    function _decrypt(bytes32 key, bytes calldata sealed_) internal pure returns (bytes memory text) {
        uint256 size = sealed_.length - 16;
        // One spare word: the loop below writes whole 64-byte blocks.
        text = new bytes((size + 63) & ~uint256(63));
        (uint256 k0, uint256 k1) = _lanes(uint256(key));
        (bytes32 poly,) = _chacha(k0, k1, 0);
        if (_poly1305(poly, sealed_[:size]) != uint256(uint128(bytes16(sealed_[size:])))) revert KeyDoesNotOpen();
        for (uint256 at; at < size; at += 64) {
            (bytes32 a, bytes32 b) = _chacha(k0, k1, 1 + at / 64);
            assembly ("memory-safe") {
                let from := add(sealed_.offset, at)
                let into := add(add(text, 32), at)
                mstore(into, xor(a, calldataload(from)))
                mstore(add(into, 32), xor(b, calldataload(add(from, 32))))
            }
        }
        assembly ("memory-safe") {
            mstore(text, size)
        }
    }

    /// Eight little-endian 32-bit words, spread over the 64-bit lanes of two EVM words.
    function _lanes(uint256 key) internal pure returns (uint256 lo, uint256 hi) {
        uint256 le = _swap(key); // word i now sits at bit 32 * i
        for (uint256 i; i < 4; i++) {
            lo |= ((le >> (32 * i)) & 0xffffffff) << (64 * i);
            hi |= ((le >> (128 + 32 * i)) & 0xffffffff) << (64 * i);
        }
    }

    /// One ChaCha20 block. Each row of the state is one EVM word, so a round works on four lanes at once.
    function _chacha(uint256 k0, uint256 k1, uint256 counter) internal pure returns (bytes32 lo, bytes32 hi) {
        assembly ("memory-safe") {
            function rot(x, n, m) -> y {
                y := and(or(shl(n, x), shr(sub(32, n), x)), m)
            }
            let m := 0x00000000ffffffff00000000ffffffff00000000ffffffff00000000ffffffff
            let a := 0x000000006b2065740000000079622d32000000003320646e0000000061707865
            let b := k0
            let c := k1
            let d := counter
            for { let i := 0 } lt(i, 20) { i := add(i, 1) } {
                a := and(add(a, b), m)
                d := rot(xor(d, a), 16, m)
                c := and(add(c, d), m)
                b := rot(xor(b, c), 12, m)
                a := and(add(a, b), m)
                d := rot(xor(d, a), 8, m)
                c := and(add(c, d), m)
                b := rot(xor(b, c), 7, m)
                // Move between columns and diagonals by turning whole lanes.
                switch and(i, 1)
                case 0 {
                    b := or(shr(64, b), shl(192, b))
                    c := or(shr(128, c), shl(128, c))
                    d := or(shr(192, d), shl(64, d))
                }
                default {
                    b := or(shr(192, b), shl(64, b))
                    c := or(shr(128, c), shl(128, c))
                    d := or(shr(64, d), shl(192, d))
                }
            }
            a := and(add(a, 0x000000006b2065740000000079622d32000000003320646e0000000061707865), m)
            b := and(add(b, k0), m)
            c := and(add(c, k1), m)
            d := and(add(d, counter), m)
            function pack(x) -> y {
                y := or(and(x, 0xffffffff), and(shr(32, x), shl(32, 0xffffffff)))
                y := or(y, or(and(shr(64, x), shl(64, 0xffffffff)), and(shr(96, x), shl(96, 0xffffffff))))
            }
            lo := or(pack(a), shl(128, pack(b)))
            hi := or(pack(c), shl(128, pack(d)))
        }
        return (bytes32(_swap(uint256(lo))), bytes32(_swap(uint256(hi))));
    }

    /// Returns the tag as a big-endian number, ready to compare with the 16 tag bytes.
    function _poly1305(bytes32 key, bytes calldata text) internal pure returns (uint256) {
        uint256 q = (1 << 130) - 5;
        uint256 k = _swap(uint256(key));
        uint256 r = k & 0x0ffffffc0ffffffc0ffffffc0fffffff;
        uint256 size = text.length;
        uint256 acc;
        for (uint256 at; at < size; at += 16) {
            uint256 chunk;
            assembly ("memory-safe") {
                chunk := shr(128, calldataload(add(text.offset, at)))
            }
            if (size - at < 16) chunk &= ~((uint256(1) << (8 * (16 - (size - at)))) - 1);
            acc = mulmod(addmod(acc, (_swap(chunk) >> 128) | (1 << 128), q), r, q);
        }
        acc = mulmod(addmod(acc, (size << 64) | (1 << 128), q), r, q);
        return _swap(uint256(uint128(acc + (k >> 128)))) >> 128;
    }

    /// Reverses the 32 bytes of a word.
    function _swap(uint256 v) internal pure returns (uint256) {
        unchecked {
            uint256 m = 0x00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff;
            v = ((v >> 8) & m) | ((v & m) << 8);
            m = 0x0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff;
            v = ((v >> 16) & m) | ((v & m) << 16);
            m = 0x00000000ffffffff00000000ffffffff00000000ffffffff00000000ffffffff;
            v = ((v >> 32) & m) | ((v & m) << 32);
            m = 0x0000000000000000ffffffffffffffff0000000000000000ffffffffffffffff;
            v = ((v >> 64) & m) | ((v & m) << 64);
            return (v >> 128) | (v << 128);
        }
    }
}
