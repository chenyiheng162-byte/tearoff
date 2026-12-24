// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ShieldedPaymentVerifier} from "./ShieldedPaymentVerifier.sol";

interface IPool {
    function token() external view returns (address);
    function treasurer() external view returns (address);
    function tokensPerZec() external view returns (uint256);
    function maxPerClaim() external view returns (uint256);
    function claimed(bytes32 claimKey) external view returns (bytes32);
}

interface IToken {
    function transfer(address to, uint256 value) external returns (bool);
    function balanceOf(address owner) external view returns (uint256);
}

/// @title Tearoff backstop: being ignored no longer means not being paid
/// @notice If the treasurer of a Tearoff pool does not answer, the contributor can prove the shielded
///         payment to this contract instead. It checks the Zcash block, the transaction and the one
///         disclosed output itself. The treasurer then has a fixed time to object, in public; if they
///         stay silent, anyone can trigger the payout.
/// @dev Using it makes that ONE payment readable by everyone: its key is in the call data. The normal
///      path through the pool publishes neither the merchant, the memo nor the Zcash transaction.
contract TearoffBackstop {
    ShieldedPaymentVerifier public immutable verifier;
    IPool public immutable pool;
    IToken public immutable token;
    address public immutable treasurer;
    uint256 public immutable tokensPerZec;
    uint256 public immutable maxPerClaim;
    /// Easiest Zcash block target accepted. One made-up block must cost more than the claims it could carry.
    uint256 public immutable maxTarget;
    uint256 public immutable objectionPeriod;

    enum State {
        None,
        Waiting,
        Objected,
        Paid
    }

    struct Claim {
        address payee;
        uint64 payableAt;
        State state;
        uint256 amount;
    }

    ShieldedPaymentVerifier.Receiver[] public merchants;
    mapping(bytes32 claimKey => Claim) public claims;
    /// Tokens promised to claims that are still waiting; the treasurer cannot withdraw these.
    uint256 public reserved;

    event Opened(bytes32 indexed claimKey, address indexed payee, uint256 amount, uint256 payableAt, bytes32 txid);
    event Objected(bytes32 indexed claimKey, string reason);
    event Paid(bytes32 indexed claimKey, address indexed payee, uint256 amount);
    event Released(bytes32 indexed claimKey);

    error NotTreasurer();
    error BadMemo();
    error AlreadyClaimed();
    error AlreadyOpened();
    error BadAmount();
    error NotFunded();
    error NotWaiting();
    error TooEarly();
    error TransferFailed();

    constructor(
        ShieldedPaymentVerifier verifier_,
        IPool pool_,
        uint256 maxTarget_,
        uint256 objectionPeriod_,
        ShieldedPaymentVerifier.Receiver[] memory merchants_
    ) {
        verifier = verifier_;
        pool = pool_;
        token = IToken(pool_.token());
        treasurer = pool_.treasurer();
        tokensPerZec = pool_.tokensPerZec();
        maxPerClaim = pool_.maxPerClaim();
        maxTarget = maxTarget_;
        objectionPeriod = objectionPeriod_;
        for (uint256 i; i < merchants_.length; i++) merchants.push(merchants_[i]);
    }

    modifier onlyTreasurer() {
        if (msg.sender != treasurer) revert NotTreasurer();
        _;
    }

    /// @notice Checks a payment without changing anything. Works for payments already reimbursed too.
    function check(ShieldedPaymentVerifier.Proof calldata proof, uint256 merchant)
        public
        view
        returns (bytes32 claimKey, address payee, uint256 amount, ShieldedPaymentVerifier.Payment memory payment)
    {
        payment = verifier.open(proof, merchants[merchant], maxTarget);
        payee = _payee(payment.memo);
        amount = uint256(payment.zatoshi) * tokensPerZec / 1e8;
        claimKey = claimKeyOf(proof.ock, payment.txid, proof.output);
    }

    /// @notice Open a claim without the treasurer. Anyone may send it; only the payee in the memo is paid.
    function open(ShieldedPaymentVerifier.Proof calldata proof, uint256 merchant) external returns (bytes32 claimKey) {
        address payee;
        uint256 amount;
        ShieldedPaymentVerifier.Payment memory payment;
        (claimKey, payee, amount, payment) = check(proof, merchant);
        if (pool.claimed(claimKey) != bytes32(0)) revert AlreadyClaimed();
        if (claims[claimKey].state != State.None) revert AlreadyOpened();
        if (amount == 0 || amount > maxPerClaim) revert BadAmount();
        if (token.balanceOf(address(this)) < reserved + amount) revert NotFunded();
        reserved += amount;
        uint64 payableAt = uint64(block.timestamp + objectionPeriod);
        claims[claimKey] = Claim(payee, payableAt, State.Waiting, amount);
        emit Opened(claimKey, payee, amount, payableAt, payment.txid);
    }

    /// @notice The treasurer refuses, with a reason everyone can read. For kickbacks or a made-up block.
    function object(bytes32 claimKey, string calldata reason) external onlyTreasurer {
        Claim storage c = claims[claimKey];
        if (c.state != State.Waiting) revert NotWaiting();
        if (block.timestamp >= c.payableAt) revert NotWaiting();
        c.state = State.Objected;
        reserved -= c.amount;
        emit Objected(claimKey, reason);
    }

    /// @notice Pay a claim nobody objected to. If the pool paid it in the meantime, only the reserve is freed.
    function pay(bytes32 claimKey) external {
        Claim storage c = claims[claimKey];
        if (c.state != State.Waiting) revert NotWaiting();
        if (block.timestamp < c.payableAt) revert TooEarly();
        c.state = State.Paid;
        reserved -= c.amount;
        if (pool.claimed(claimKey) != bytes32(0)) {
            emit Released(claimKey);
            return;
        }
        emit Paid(claimKey, c.payee, c.amount);
        if (!token.transfer(c.payee, c.amount)) revert TransferFailed();
    }

    /// @notice The treasurer can take back what is not promised to a waiting claim.
    function withdraw(uint256 amount) external onlyTreasurer {
        if (token.balanceOf(address(this)) < reserved + amount) revert NotFunded();
        if (!token.transfer(treasurer, amount)) revert TransferFailed();
    }

    /// @notice The same key the page and the pool use, so one payment is never paid by both paths.
    function claimKeyOf(bytes32 ock, bytes32 txid, uint256 output) public pure returns (bytes32) {
        return sha256(
            abi.encodePacked("tearoff-claim|", _hex(ock), "|", _hex(txid), "|ironwood|", _decimal(output))
        );
    }

    /// The memo must be exactly "tearoff1:<chain id>:<this pool>:<payee>", padded with zero bytes.
    function _payee(bytes memory memo) internal view returns (address payee) {
        bytes memory start = abi.encodePacked("tearoff1:", _decimal(block.chainid), ":0x");
        uint256 at = start.length;
        for (uint256 i; i < at; i++) if (memo[i] != start[i]) revert BadMemo();
        if (_address(memo, at) != address(pool)) revert BadMemo();
        if (memo[at + 40] != ":" || memo[at + 41] != "0" || memo[at + 42] != "x") revert BadMemo();
        payee = _address(memo, at + 43);
        for (uint256 i = at + 83; i < memo.length; i++) if (memo[i] != 0) revert BadMemo();
        if (payee == address(0)) revert BadMemo();
    }

    function _address(bytes memory text, uint256 at) internal pure returns (address) {
        uint160 v;
        for (uint256 i; i < 40; i++) {
            uint8 c = uint8(text[at + i]);
            if (c >= 48 && c <= 57) c -= 48;
            else if (c >= 97 && c <= 102) c -= 87;
            else if (c >= 65 && c <= 70) c -= 55;
            else revert BadMemo();
            v = (v << 4) | c;
        }
        return address(v);
    }

    function _hex(bytes32 v) internal pure returns (bytes memory out) {
        out = new bytes(64);
        for (uint256 i; i < 64; i++) out[i] = bytes16("0123456789abcdef")[uint256(v) >> (252 - 4 * i) & 15];
    }

    function _decimal(uint256 v) internal pure returns (bytes memory out) {
        uint256 digits = 1;
        for (uint256 t = v; t > 9; t /= 10) digits++;
        out = new bytes(digits);
        for (uint256 i = digits; i > 0; i--) {
            out[i - 1] = bytes1(uint8(48 + v % 10));
            v /= 10;
        }
    }
}
