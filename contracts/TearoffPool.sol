// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface IERC20 {
    function transfer(address to, uint256 value) external returns (bool);
}

/// @dev The subset of the BNB Attestation Service (an EAS deployment) used here.
interface IBAS {
    struct AttestationRequestData {
        address recipient;
        uint64 expirationTime;
        bool revocable;
        bytes32 refUID;
        bytes data;
        uint256 value;
    }
    struct AttestationRequest {
        bytes32 schema;
        AttestationRequestData data;
    }
    function attest(AttestationRequest calldata request) external payable returns (bytes32);
}

/// @title Tearoff reimbursement pool
/// @notice Pays a contributor back, in a BNB Chain token, for one shielded Zcash payment.
/// @dev This contract does NOT verify Zcash. The treasurer, who spends the pool's money,
///      opens the one disclosed output off chain, checks the merchant list there, and then
///      calls `reimburse`. The contract enforces the per-claim cap and one claim per key.
///      The ZEC amount and the merchant are not published: only a commitment salted with the
///      one-output key, which whoever holds the receipt can recompute. The token amount is
///      public, so at the fixed rate the ZEC amount can still be worked out.
contract TearoffPool {
    IERC20 public immutable token;
    IBAS public immutable bas;
    bytes32 public immutable schema;
    address public immutable treasurer;
    /// Token base units paid per 1 ZEC. A fixed pool rate, not a price feed; used off chain.
    uint256 public immutable tokensPerZec;
    uint256 public immutable maxPerClaim;

    mapping(bytes32 claimKey => bytes32 attestation) public claimed;
    /// BAS record ids in order, so anyone can read the ledger without an event indexer.
    bytes32[] public records;

    event Reimbursed(bytes32 indexed claimKey, address indexed payee, uint256 amount, bytes32 attestation);

    error NotTreasurer();
    error AlreadyClaimed();
    error BadAmount();
    error TransferFailed();

    constructor(IERC20 token_, IBAS bas_, bytes32 schema_, uint256 tokensPerZec_, uint256 maxPerClaim_) {
        token = token_;
        bas = bas_;
        schema = schema_;
        treasurer = msg.sender;
        tokensPerZec = tokensPerZec_;
        maxPerClaim = maxPerClaim_;
    }

    modifier onlyTreasurer() {
        if (msg.sender != treasurer) revert NotTreasurer();
        _;
    }

    function recordCount() external view returns (uint256) {
        return records.length;
    }

    /// @param claimKey derived from the Zcash output's one-output key, so each output has one key.
    /// @param commitment salted hash of (output, ZEC amount, merchant receiver).
    function reimburse(bytes32 claimKey, address payee, uint256 amount, bytes32 commitment)
        external
        onlyTreasurer
        returns (bytes32 uid)
    {
        if (claimed[claimKey] != bytes32(0)) revert AlreadyClaimed();
        if (amount == 0 || amount > maxPerClaim || payee == address(0)) revert BadAmount();

        // Mark before any external call.
        claimed[claimKey] = bytes32(uint256(1));
        uid = bas.attest(
            IBAS.AttestationRequest({
                schema: schema,
                data: IBAS.AttestationRequestData({
                    recipient: payee,
                    expirationTime: 0,
                    revocable: false,
                    refUID: bytes32(0),
                    data: abi.encode(claimKey, payee, amount, commitment),
                    value: 0
                })
            })
        );
        claimed[claimKey] = uid;
        records.push(uid);
        emit Reimbursed(claimKey, payee, amount, uid);
        if (!token.transfer(payee, amount)) revert TransferFailed();
    }

    function withdraw(uint256 amount) external onlyTreasurer {
        if (!token.transfer(treasurer, amount)) revert TransferFailed();
    }
}

/// @notice Valueless demo stablecoin. Anyone can mint it; it is not money.
contract DemoUSD {
    string public constant name = "Tearoff Demo USD (no value)";
    string public constant symbol = "tUSD";
    uint8 public constant decimals = 6;
    mapping(address => uint256) public balanceOf;

    event Transfer(address indexed from, address indexed to, uint256 value);

    function mint(address to, uint256 value) external {
        balanceOf[to] += value;
        emit Transfer(address(0), to, value);
    }

    function transfer(address to, uint256 value) external returns (bool) {
        balanceOf[msg.sender] -= value;
        balanceOf[to] += value;
        emit Transfer(msg.sender, to, value);
        return true;
    }
}
