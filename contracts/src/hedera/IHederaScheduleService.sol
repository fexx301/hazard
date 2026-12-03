// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// HIP-1215 functions of the Hedera Schedule Service system contract at 0x16b.
/// scheduleCall does NOT revert on failure: it returns (responseCode, address(0)).
interface IHederaScheduleService {
    function scheduleCall(address to, uint256 expirySecond, uint256 gasLimit, uint64 value, bytes memory callData)
        external
        returns (int64 responseCode, address scheduleAddress);

    function hasScheduleCapacity(uint256 expirySecond, uint256 gasLimit) external view returns (bool hasCapacity);
}

library HederaSchedule {
    address internal constant HSS = address(0x16b);
    int64 internal constant SUCCESS = 22;
}
