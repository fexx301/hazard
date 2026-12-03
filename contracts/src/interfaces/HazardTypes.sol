// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Canonical enums and the cross-chain settlement payload (spec §2.2, §2.4).
/// uint8 values are part of the frozen interface: never reorder.

enum PoolStatus {
    UNINITIALIZED,
    INSURED,
    WATCH,
    BREACHED
}

enum EpochOutcome {
    OPEN,
    PENDING_SETTLEMENT,
    SETTLED_CLEAN,
    SETTLED_BREACHED
}

/// Only operator-controlled, cryptographically provable failures. Latency and 5xx have no code on purpose.
enum BreachType {
    NONE,
    TERM_DRIFT_TX,
    STALE_DATA_200,
    SCHEMA_VIOLATION_200
}

/// Sent Hedera (296) -> Sepolia (11155111) over Chainlink CCIP, ABI-encoded.
struct EpochSettlementMessage {
    bytes32 agentId;
    uint32 epochId;
    bool breached;
    uint8 breachType; // BreachType; 0 if clean
    uint64 hcsConsensusTs; // earliest verified breach, unix seconds; 0 if clean
    bytes32 breachProofDigest;
    uint256 rebateAmountDispatched; // must equal the CCIP-BnM amount delivered with the message
}
