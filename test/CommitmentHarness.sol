// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ShieldedPaymentVerifier} from "./ShieldedPaymentVerifier.sol";

/// Test only. A payer writes the encrypted note, so it can lie about the amount; only the note commitment
/// is enforced by Zcash. This calls the commitment check directly with a true and with a false amount.
contract CommitmentHarness is ShieldedPaymentVerifier {
    constructor(address a, address b, address c) ShieldedPaymentVerifier(a, b, c) {}

    function commits(bytes calldata action, bytes32 ock, Receiver calldata to, uint64 extra)
        external
        view
        returns (bool)
    {
        bytes memory small = _decrypt(ock, action[740:820]);
        uint256 esk;
        assembly ("memory-safe") {
            esk := mload(add(small, 64))
        }
        (uint256 x, uint256 y) = _affine(_mul(_swap(esk), to.pkX, to.pkY));
        bytes memory note =
            _decrypt(_blake32("Zcash_OrchardKDF", abi.encodePacked(_encode(x, y), action[128:160])), action[160:740]);
        bytes32 rseed;
        bytes8 value;
        assembly ("memory-safe") {
            value := mload(add(note, 44))
            rseed := mload(add(note, 52))
        }
        value = bytes8(bytes32(_swap(_swap(uint256(bytes32(value))) + extra)));
        return _commits(to, value, bytes32(action[32:64]), rseed, bytes32(action[96:128]));
    }
}
