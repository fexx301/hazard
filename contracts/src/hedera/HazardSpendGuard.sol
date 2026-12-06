// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

interface ISaucerSwapV1Router {
    function swapExactETHForTokens(uint256 amountOutMin, address[] calldata path, address to, uint256 deadline)
        external
        payable
        returns (uint256[] memory amounts);
}

/// @title HazardSpendGuard
/// @notice The buyer agent's swaps on Hedera go through this contract, and it enforces the owner's limits and the
/// market's odds on-chain: a rogue or buggy agent cannot trade more than the odds allow.
///
///   allowed size = maxPerTrade * m(odds),  m = 1 below fullSizeBelowBps, 0 at or above maxOddsBps, linear between
///
/// The odds are the Sepolia hook's live `currentSpreadBps` for the one supplier the owner pinned, signed by Hazard's
/// gateway (the same key that signs the supplier's ENS risk records). Hedera cannot read Sepolia, so this signer is the
/// trust point; a reading is valid for MAX_AGE seconds and only while the market is INSURED.
/// The guard holds no funds: it forwards exactly msg.value to SaucerSwap and the tokens go straight to the agent.
/// Hedera note: inside the EVM msg.value is in tinybars (1 HBAR = 1e8), so every limit here is in tinybars.
contract HazardSpendGuard is EIP712 {
    bytes32 public constant ODDS_TYPEHASH =
        keccak256("OddsReading(bytes32 agentId,uint16 spreadBps,uint8 status,uint64 issuedAt)");
    uint8 public constant STATUS_INSURED = 1; // HazardHook MarketStatus: 0 NONE, 1 INSURED, 2 WATCH, 3 BREACHED
    uint64 public constant MAX_AGE = 120; // seconds a signed reading stays usable
    uint64 public constant FUTURE_SKEW = 10; // Hedera timestamps are record-block starts (~2 s)

    ISaucerSwapV1Router public immutable router;
    address public immutable tokenIn; // WHBAR
    address public immutable tokenOut; // SAUCE

    address public owner;
    address public agent;
    address public oddsSigner;
    bytes32 public supplier; // the one insured supplier whose odds gate these trades
    uint256 public maxPerTrade; // tinybars at full size
    uint256 public dailyCap; // tinybars per UTC day
    uint16 public fullSizeBelowBps;
    uint16 public maxOddsBps;
    bool public paused;
    uint256 public spentDay;
    uint256 public spentToday;

    event Swapped(address indexed agent, bytes32 indexed supplier, uint16 spreadBps, uint256 allowed, uint256 amountIn);
    event LimitsSet(bytes32 supplier, uint256 maxPerTrade, uint256 dailyCap, uint16 fullSizeBelowBps, uint16 maxOddsBps);
    event AgentSet(address agent);
    event Paused(bool paused);

    error NotOwner();
    error NotAgent();
    error GuardPaused();
    error WrongSupplier(bytes32 got);
    error StaleReading(uint64 issuedAt);
    error MarketNotInsured(uint8 status);
    error BadOddsSignature();
    error ODDS_ABOVE_LIMIT(uint16 spreadBps, uint16 maxOddsBps);
    error ODDS_CAP_EXCEEDED(uint256 amountIn, uint256 allowed);
    error DAILY_CAP_EXCEEDED(uint256 spentAfter, uint256 dailyCap);
    error BadLimits();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address _router, address _tokenIn, address _tokenOut, address _owner, address _agent, address _oddsSigner)
        EIP712("HazardSpendGuard", "1")
    {
        router = ISaucerSwapV1Router(_router);
        tokenIn = _tokenIn;
        tokenOut = _tokenOut;
        owner = _owner;
        agent = _agent;
        oddsSigner = _oddsSigner;
    }

    // ---- owner ----

    function setLimits(bytes32 _supplier, uint256 _maxPerTrade, uint256 _dailyCap, uint16 _fullSizeBelowBps, uint16 _maxOddsBps)
        external
        onlyOwner
    {
        if (_fullSizeBelowBps >= _maxOddsBps || _maxOddsBps > 10_000 || _maxPerTrade > _dailyCap) revert BadLimits();
        (supplier, maxPerTrade, dailyCap, fullSizeBelowBps, maxOddsBps) =
            (_supplier, _maxPerTrade, _dailyCap, _fullSizeBelowBps, _maxOddsBps);
        emit LimitsSet(_supplier, _maxPerTrade, _dailyCap, _fullSizeBelowBps, _maxOddsBps);
    }

    /// @notice Replace or revoke (address(0)) the agent key.
    function setAgent(address _agent) external onlyOwner {
        agent = _agent;
        emit AgentSet(_agent);
    }

    function setPaused(bool _paused) external onlyOwner {
        paused = _paused;
        emit Paused(_paused);
    }

    function setOddsSigner(address _signer) external onlyOwner {
        oddsSigner = _signer;
    }

    /// @notice The guard never keeps funds; this only recovers HBAR sent to it by mistake.
    function sweep(address payable to) external onlyOwner {
        (bool ok,) = to.call{value: address(this).balance}("");
        require(ok);
    }

    // ---- agent ----

    /// @notice Size multiplier in bps for given odds: the buyer's rule, enforced here.
    function sizeMultiplierBps(uint16 spreadBps) public view returns (uint256) {
        if (spreadBps <= fullSizeBelowBps) return 10_000;
        if (spreadBps >= maxOddsBps) return 0;
        return (uint256(maxOddsBps - spreadBps) * 10_000) / (maxOddsBps - fullSizeBelowBps);
    }

    function allowedAt(uint16 spreadBps) public view returns (uint256) {
        return (maxPerTrade * sizeMultiplierBps(spreadBps)) / 10_000;
    }

    /// @notice Swap msg.value HBAR for SAUCE, to the agent, if the signed odds allow that size.
    function swap(
        bytes32 agentId,
        uint16 spreadBps,
        uint8 status,
        uint64 issuedAt,
        bytes calldata sig,
        uint256 amountOutMin,
        uint256 deadline
    ) external payable returns (uint256[] memory amounts) {
        if (paused) revert GuardPaused();
        if (msg.sender != agent) revert NotAgent();
        if (agentId != supplier) revert WrongSupplier(agentId);
        if (issuedAt > block.timestamp + FUTURE_SKEW || block.timestamp > issuedAt + MAX_AGE) revert StaleReading(issuedAt);
        if (status != STATUS_INSURED) revert MarketNotInsured(status);
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(ODDS_TYPEHASH, agentId, spreadBps, status, issuedAt)));
        (address signer, ECDSA.RecoverError e,) = ECDSA.tryRecover(digest, sig);
        if (e != ECDSA.RecoverError.NoError || signer != oddsSigner) revert BadOddsSignature();
        if (spreadBps >= maxOddsBps) revert ODDS_ABOVE_LIMIT(spreadBps, maxOddsBps);
        uint256 allowed = allowedAt(spreadBps);
        if (msg.value > allowed) revert ODDS_CAP_EXCEEDED(msg.value, allowed);
        uint256 day = block.timestamp / 1 days;
        if (day != spentDay) (spentDay, spentToday) = (day, 0);
        uint256 after_ = spentToday + msg.value;
        if (after_ > dailyCap) revert DAILY_CAP_EXCEEDED(after_, dailyCap);
        spentToday = after_;
        address[] memory path = new address[](2);
        (path[0], path[1]) = (tokenIn, tokenOut);
        amounts = router.swapExactETHForTokens{value: msg.value}(amountOutMin, path, agent, deadline);
        emit Swapped(msg.sender, agentId, spreadBps, allowed, msg.value);
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }
}
