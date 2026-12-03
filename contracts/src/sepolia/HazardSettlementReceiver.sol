// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IAny2EVMMessageReceiver} from "@chainlink/ccip/interfaces/IAny2EVMMessageReceiver.sol";
import {Client} from "@chainlink/ccip/libraries/Client.sol";

import {EpochSettlementMessage} from "../interfaces/HazardTypes.sol";

/// @title HazardSettlementReceiver (Sepolia)
/// @notice CCIP entry point for epoch verdicts from the Hedera HazardEpochController. Accepts only messages from
///         the configured source chain and sender, checks the delivered CCIP-BnM matches the declared rebate, and
///         hands the verdict to the inheriting contract (HazardHook).
abstract contract HazardSettlementReceiver is IAny2EVMMessageReceiver, IERC165 {
    address public immutable ccipRouter;
    uint64 public immutable sourceChainSelector;
    address public immutable rebateToken; // Sepolia CCIP-BnM

    address public hederaController; // set once, after the Hedera side is deployed
    mapping(bytes32 messageId => bool) public processedMessages;

    event SettlementReceived(bytes32 indexed messageId, bytes32 indexed agentId, uint32 indexed epochId, bool breached, uint256 rebate);
    event HederaControllerSet(address controller);

    error InvalidRouter(address sender);
    error WrongSourceChain(uint64 selector);
    error WrongSender(address sender);
    error DuplicateMessage(bytes32 messageId);
    error RebateMismatch(uint256 declared, uint256 delivered);
    error ControllerAlreadySet();

    constructor(address router_, uint64 sourceChainSelector_, address rebateToken_) {
        if (router_ == address(0)) revert InvalidRouter(address(0));
        ccipRouter = router_;
        sourceChainSelector = sourceChainSelector_;
        rebateToken = rebateToken_;
    }

    function supportsInterface(bytes4 interfaceId) public pure virtual override returns (bool) {
        return interfaceId == type(IAny2EVMMessageReceiver).interfaceId || interfaceId == type(IERC165).interfaceId;
    }

    function ccipReceive(Client.Any2EVMMessage calldata message) external override {
        if (msg.sender != ccipRouter) revert InvalidRouter(msg.sender);
        if (message.sourceChainSelector != sourceChainSelector) revert WrongSourceChain(message.sourceChainSelector);
        address sender = _decodeSender(message.sender);
        if (sender != hederaController || sender == address(0)) revert WrongSender(sender);
        if (processedMessages[message.messageId]) revert DuplicateMessage(message.messageId);
        processedMessages[message.messageId] = true;

        EpochSettlementMessage memory m = abi.decode(message.data, (EpochSettlementMessage));
        uint256 delivered;
        for (uint256 i; i < message.destTokenAmounts.length; ++i) {
            if (message.destTokenAmounts[i].token == rebateToken) delivered += message.destTokenAmounts[i].amount;
        }
        if (delivered != m.rebateAmountDispatched) revert RebateMismatch(m.rebateAmountDispatched, delivered);

        emit SettlementReceived(message.messageId, m.agentId, m.epochId, m.breached, delivered);
        _onEpochSettled(m, message.messageId);
    }

    /// @dev CCIP 2.0 OffRamps pass the raw 20-byte source address (seen live 2026-12-03); 1.x passed abi.encode(address).
    function _decodeSender(bytes calldata sender) internal pure returns (address) {
        if (sender.length == 20) return address(bytes20(sender));
        if (sender.length == 32) return abi.decode(sender, (address));
        revert WrongSender(address(0));
    }

    /// @dev Who may wire the Hedera controller is decided by the inheriting contract.
    function _setHederaController(address controller) internal {
        if (hederaController != address(0)) revert ControllerAlreadySet();
        hederaController = controller;
        emit HederaControllerSet(controller);
    }

    function _onEpochSettled(EpochSettlementMessage memory m, bytes32 messageId) internal virtual;
}
