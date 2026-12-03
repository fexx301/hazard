// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {HazardSettlementReceiver} from "./HazardSettlementReceiver.sol";
import {EpochSettlementMessage} from "../interfaces/HazardTypes.sol";

/// @notice Minimal concrete receiver used to prove the live HIP-1215 -> CCIP -> Sepolia path before HazardHook
///         exists. It only records what arrived.
contract SettlementProbe is HazardSettlementReceiver, Ownable {
    EpochSettlementMessage public last;
    bytes32 public lastMessageId;
    uint256 public settlements;

    constructor(address router_, uint64 sourceChainSelector_, address rebateToken_)
        HazardSettlementReceiver(router_, sourceChainSelector_, rebateToken_)
        Ownable(msg.sender)
    {}

    function setHederaController(address controller) external onlyOwner {
        _setHederaController(controller);
    }

    function _onEpochSettled(EpochSettlementMessage memory m, bytes32 messageId) internal override {
        last = m;
        lastMessageId = messageId;
        settlements++;
    }
}
