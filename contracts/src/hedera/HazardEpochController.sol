// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IRouterClient} from "@chainlink/ccip/interfaces/IRouterClient.sol";
import {Client} from "@chainlink/ccip/libraries/Client.sol";

import {BreachType, EpochSettlementMessage} from "../interfaces/HazardTypes.sol";
import {IHederaScheduleService, HederaSchedule} from "./IHederaScheduleService.sol";

/// @title HazardEpochController (Hedera Testnet, chain 296)
/// @notice Opens insurance epochs, self-schedules their close through HIP-1215 (no keeper), and on close
///         sends the verdict plus the operator's CCIP-BnM rebate to the Sepolia HazardHook over Chainlink CCIP.
contract HazardEpochController is Ownable {
    using SafeERC20 for IERC20;

    struct Epoch {
        uint64 expirySecond;
        uint64 breachHcsTs; // earliest verified breach; 0 = none
        BreachType breachType;
        bool dispatched;
        bytes32 slaSpecHash;
        bytes32 hcsTopicId;
        bytes32 proofDigest;
        uint256 rebateAccrued;
        address schedule;
        bytes32 ccipMessageId;
    }

    /// v3: when each epoch opened, so a breach proof timed outside its week is refused (finding #9)
    mapping(bytes32 agentId => mapping(uint32 epochId => uint64)) public epochOpenedAt;

    IRouterClient public immutable router;
    IERC20 public immutable ccipBnM;
    uint64 public immutable destChainSelector;

    address public sepoliaReceiver;
    address public breachRecorder; // the party allowed to record verified breaches (HazardBreachVerifier)
    uint256 public scheduleGasLimit = 1_000_000;
    uint256 public receiverGasLimit = 600_000;
    /// Hedera's block.timestamp is the start of its ~2s record block, so a call scheduled for second T can
    /// observe T-1 or T-2 (measured live 2026-12-03: scheduled T=…043 ran with block.timestamp …042).
    uint64 public constant BLOCK_TIME_SLACK = 3;

    mapping(bytes32 agentId => mapping(uint32 epochId => Epoch)) public epochs;

    event EpochOpened(bytes32 indexed agentId, uint32 indexed epochId, uint64 expirySecond, address schedule);
    event RebateAccrued(bytes32 indexed agentId, uint32 indexed epochId, address from, uint256 amount);
    event BreachRecorded(
        bytes32 indexed agentId, uint32 indexed epochId, BreachType breachType, uint64 hcsConsensusTs, bytes32 hcsTxHash, bytes32 proofDigest
    );
    event EpochDispatchedCCIP(
        bytes32 indexed agentId, uint32 indexed epochId, bytes32 messageId, bool breached, uint256 rebate, uint256 fee
    );
    event FinalizeSkipped(bytes32 indexed agentId, uint32 indexed epochId);

    error BreachOutsideEpoch(uint64 breachTs, uint64 openedAt, uint64 expiry);
    error ScheduleFailed(int64 responseCode);
    error NoScheduleCapacity(uint256 expirySecond, uint256 gasLimit);
    error EpochExists();
    error UnknownEpoch();
    error EpochAlreadyDispatched();
    error EpochNotDue();
    error NotBreachRecorder();
    error InvalidBreachType();
    error ReceiverNotSet();
    error InsufficientFeeBalance(uint256 fee, uint256 balance);

    constructor(address router_, address ccipBnM_, uint64 destChainSelector_) Ownable(msg.sender) {
        router = IRouterClient(router_);
        ccipBnM = IERC20(ccipBnM_);
        destChainSelector = destChainSelector_;
        breachRecorder = msg.sender;
    }

    event FeesFunded(address from, uint256 amount);

    receive() external payable {}

    /// @notice Explicit HBAR top-up for CCIP fees and the scheduled call's gas (this contract is the schedule payer).
    ///         Hedera does not run receive() on native HBAR transfers, so use this.
    function fundFees() external payable {
        emit FeesFunded(msg.sender, msg.value);
    }

    // ---------------------------------------------------------------- admin

    function setSepoliaReceiver(address receiver) external onlyOwner {
        sepoliaReceiver = receiver;
    }

    function setBreachRecorder(address recorder) external onlyOwner {
        breachRecorder = recorder;
    }

    function setGasLimits(uint256 scheduleGas, uint256 receiverGas) external onlyOwner {
        scheduleGasLimit = scheduleGas;
        receiverGasLimit = receiverGas;
    }

    function withdrawHbar(address payable to, uint256 amount) external onlyOwner {
        (bool ok,) = to.call{value: amount}("");
        require(ok);
    }

    // ---------------------------------------------------------------- epochs

    /// @notice Opens an epoch and schedules its own finalization at expirySecond via HIP-1215.
    function openEpoch(bytes32 agentId, uint32 epochId, uint64 expirySecond, bytes32 slaSpecHash, bytes32 hcsTopicId)
        external
        onlyOwner
        returns (address schedule)
    {
        Epoch storage e = epochs[agentId][epochId];
        if (e.expirySecond != 0) revert EpochExists();

        IHederaScheduleService hss = IHederaScheduleService(HederaSchedule.HSS);
        if (!hss.hasScheduleCapacity(expirySecond, scheduleGasLimit)) {
            revert NoScheduleCapacity(expirySecond, scheduleGasLimit);
        }
        int64 rc;
        (rc, schedule) = hss.scheduleCall(
            address(this), expirySecond, scheduleGasLimit, 0, abi.encodeCall(this.finalizeEpoch, (agentId, epochId))
        );
        // scheduleCall never reverts: check both outputs
        if (rc != HederaSchedule.SUCCESS || schedule == address(0)) revert ScheduleFailed(rc);

        e.expirySecond = expirySecond;
        epochOpenedAt[agentId][epochId] = uint64(block.timestamp);
        e.slaSpecHash = slaSpecHash;
        e.hcsTopicId = hcsTopicId;
        e.schedule = schedule;
        emit EpochOpened(agentId, epochId, expirySecond, schedule);
    }

    /// @notice Operator escrows its per-epoch surety rebate. Forfeited to Sepolia senior LPs on breach.
    function accrueOperatorRebate(bytes32 agentId, uint32 epochId, uint256 amount) external {
        Epoch storage e = epochs[agentId][epochId];
        if (e.expirySecond == 0) revert UnknownEpoch();
        if (e.dispatched) revert EpochAlreadyDispatched();
        ccipBnM.safeTransferFrom(msg.sender, address(this), amount);
        e.rebateAccrued += amount;
        emit RebateAccrued(agentId, epochId, msg.sender, amount);
    }

    /// @notice Records a breach already verified by HazardBreachVerifier. Keeps the EARLIEST HCS timestamp,
    ///         because that timestamp is the anti-snipe watermark on Sepolia.
    function recordVerifiedBreach(
        bytes32 agentId,
        uint32 epochId,
        BreachType breachType,
        uint64 hcsConsensusTs,
        bytes32 hcsTxHash,
        bytes32 proofDigest
    ) external {
        if (msg.sender != breachRecorder) revert NotBreachRecorder();
        if (breachType == BreachType.NONE || hcsConsensusTs == 0) revert InvalidBreachType();
        Epoch storage e = epochs[agentId][epochId];
        if (e.expirySecond == 0) revert UnknownEpoch();
        if (e.dispatched) revert EpochAlreadyDispatched();
        uint64 opened = epochOpenedAt[agentId][epochId];
        if (hcsConsensusTs < opened || hcsConsensusTs > e.expirySecond) revert BreachOutsideEpoch(hcsConsensusTs, opened, e.expirySecond);
        if (e.breachHcsTs == 0 || hcsConsensusTs < e.breachHcsTs) {
            e.breachHcsTs = hcsConsensusTs;
            e.breachType = breachType;
            e.proofDigest = proofDigest;
        }
        emit BreachRecorded(agentId, epochId, breachType, hcsConsensusTs, hcsTxHash, proofDigest);
    }

    /// @notice Called by the HIP-1215 schedule at expiry, or by anyone earlier once a breach is recorded.
    ///         Permissionless because the outcome is fully determined by stored state.
    function finalizeEpoch(bytes32 agentId, uint32 epochId) external returns (bytes32 messageId) {
        Epoch storage e = epochs[agentId][epochId];
        if (e.expirySecond == 0) revert UnknownEpoch();
        if (e.dispatched) {
            // the schedule still fires after an early breach finalization; let it succeed as a no-op
            emit FinalizeSkipped(agentId, epochId);
            return e.ccipMessageId;
        }
        bool breached = e.breachHcsTs != 0;
        if (!breached && block.timestamp + BLOCK_TIME_SLACK < e.expirySecond) revert EpochNotDue();
        if (sepoliaReceiver == address(0)) revert ReceiverNotSet();

        e.dispatched = true;
        uint256 rebate = e.rebateAccrued;
        Client.EVM2AnyMessage memory message = buildMessage(agentId, epochId);

        if (rebate > 0) ccipBnM.forceApprove(address(router), rebate);
        uint256 fee = router.getFee(destChainSelector, message);
        if (address(this).balance < fee) revert InsufficientFeeBalance(fee, address(this).balance);
        messageId = router.ccipSend{value: fee}(destChainSelector, message);

        e.ccipMessageId = messageId;
        emit EpochDispatchedCCIP(agentId, epochId, messageId, breached, rebate, fee);
    }

    // ---------------------------------------------------------------- views

    function settlementPayload(bytes32 agentId, uint32 epochId) public view returns (EpochSettlementMessage memory) {
        Epoch storage e = epochs[agentId][epochId];
        return EpochSettlementMessage({
            agentId: agentId,
            epochId: epochId,
            breached: e.breachHcsTs != 0,
            breachType: uint8(e.breachType),
            hcsConsensusTs: e.breachHcsTs,
            breachProofDigest: e.proofDigest,
            rebateAmountDispatched: e.rebateAccrued
        });
    }

    function buildMessage(bytes32 agentId, uint32 epochId) public view returns (Client.EVM2AnyMessage memory message) {
        uint256 rebate = epochs[agentId][epochId].rebateAccrued;
        Client.EVMTokenAmount[] memory tokens = new Client.EVMTokenAmount[](rebate > 0 ? 1 : 0);
        if (rebate > 0) tokens[0] = Client.EVMTokenAmount({token: address(ccipBnM), amount: rebate});
        message = Client.EVM2AnyMessage({
            receiver: abi.encode(sepoliaReceiver),
            data: abi.encode(settlementPayload(agentId, epochId)),
            tokenAmounts: tokens,
            feeToken: address(0), // pay in native HBAR
            extraArgs: Client._argsToBytes(
                Client.GenericExtraArgsV2({gasLimit: receiverGasLimit, allowOutOfOrderExecution: true})
            )
        });
    }

    function quoteFinalizeFee(bytes32 agentId, uint32 epochId) external view returns (uint256) {
        return router.getFee(destChainSelector, buildMessage(agentId, epochId));
    }
}
