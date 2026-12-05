// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Client} from "@chainlink/ccip/libraries/Client.sol";

import {HazardEpochController} from "../src/hedera/HazardEpochController.sol";
import {HederaSchedule} from "../src/hedera/IHederaScheduleService.sol";
import {HazardSettlementReceiver} from "../src/sepolia/HazardSettlementReceiver.sol";
import {SettlementProbe} from "../src/sepolia/SettlementProbe.sol";
import {BreachType, EpochSettlementMessage} from "../src/interfaces/HazardTypes.sol";

contract MockToken is ERC20 {
    constructor() ERC20("CCIP-BnM", "BnM") {}

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }
}

/// Stands in for the 0x16b system contract. Records the scheduled call so the test can "fire" it.
contract MockHSS {
    int64 public rc = 22;
    bool public capacity = true;
    address public lastTo;
    bytes public lastData;

    function set(int64 rc_, bool cap_) external {
        rc = rc_;
        capacity = cap_;
    }

    function hasScheduleCapacity(uint256, uint256) external view returns (bool) {
        return capacity;
    }

    function scheduleCall(address to, uint256, uint256, uint64, bytes memory data) external returns (int64, address) {
        lastTo = to;
        lastData = data;
        return (rc, rc == 22 ? address(0x5c4ed) : address(0));
    }

    function fire() external returns (bool ok) {
        (ok,) = lastTo.call(lastData);
    }
}

/// Simulates source router + lane + destination router in one: takes the fee and tokens on "Hedera",
/// then delivers to the receiver as the "Sepolia" router would.
contract MockRouter {
    uint256 public constant FEE = 31e8;
    uint64 public constant HEDERA = 222782988166878823;
    ERC20 public srcToken;
    MockToken public dstToken;
    uint256 public nonce;

    constructor(ERC20 src, MockToken dst) {
        srcToken = src;
        dstToken = dst;
    }

    function getFee(uint64, Client.EVM2AnyMessage memory) external pure returns (uint256) {
        return FEE;
    }

    function ccipSend(uint64, Client.EVM2AnyMessage calldata m) external payable returns (bytes32 id) {
        require(msg.value == FEE, "fee");
        id = keccak256(abi.encode(++nonce));
        Client.EVMTokenAmount[] memory dest = new Client.EVMTokenAmount[](m.tokenAmounts.length);
        for (uint256 i; i < m.tokenAmounts.length; ++i) {
            srcToken.transferFrom(msg.sender, address(this), m.tokenAmounts[i].amount);
            address receiver = abi.decode(m.receiver, (address));
            dstToken.mint(receiver, m.tokenAmounts[i].amount);
            dest[i] = Client.EVMTokenAmount(address(dstToken), m.tokenAmounts[i].amount);
        }
        HazardSettlementReceiver(abi.decode(m.receiver, (address))).ccipReceive(
            Client.Any2EVMMessage(id, HEDERA, abi.encode(msg.sender), m.data, dest)
        );
    }
}

contract EpochSettlementTest is Test {
    bytes32 constant AGENT = keccak256("price-oracle.hazard.eth");
    uint64 constant SEPOLIA = 16015286601757825753;

    MockToken hedBnM;
    MockToken sepBnM;
    MockRouter router;
    MockHSS hss;
    HazardEpochController controller;
    SettlementProbe probe;
    address operator = makeAddr("operator");

    function setUp() public {
        vm.warp(1_800_000_000);
        hedBnM = new MockToken();
        sepBnM = new MockToken();
        router = new MockRouter(hedBnM, sepBnM);
        vm.etch(HederaSchedule.HSS, address(new MockHSS()).code);
        hss = MockHSS(HederaSchedule.HSS);
        hss.set(22, true);

        controller = new HazardEpochController(address(router), address(hedBnM), SEPOLIA);
        probe = new SettlementProbe(address(router), router.HEDERA(), address(sepBnM));
        probe.setHederaController(address(controller));
        controller.setSepoliaReceiver(address(probe));
        vm.deal(address(controller), 100e8);
        hedBnM.mint(operator, 1e18);
    }

    function _open(uint32 epochId) internal {
        controller.openEpoch(AGENT, epochId, uint64(block.timestamp + 120), bytes32("sla"), bytes32("topic"));
    }

    function test_cleanEpoch_scheduleFiresAndDeliversRebate() public {
        _open(1);
        vm.startPrank(operator);
        hedBnM.approve(address(controller), 0.01e18);
        controller.accrueOperatorRebate(AGENT, 1, 0.01e18);
        vm.stopPrank();

        vm.expectRevert(HazardEpochController.EpochNotDue.selector);
        controller.finalizeEpoch(AGENT, 1);

        vm.warp(block.timestamp + 120);
        assertTrue(hss.fire(), "scheduled finalize failed");

        (bytes32 agentId, uint32 epochId, bool breached,,,, uint256 rebate) = probe.last();
        assertEq(agentId, AGENT);
        assertEq(epochId, 1);
        assertFalse(breached);
        assertEq(rebate, 0.01e18);
        assertEq(sepBnM.balanceOf(address(probe)), 0.01e18);
        assertEq(address(controller).balance, 100e8 - router.FEE());
    }

    function test_breach_finalizesEarly_keepsEarliestTimestamp_scheduleBecomesNoop() public {
        _open(1);
        controller.recordVerifiedBreach(AGENT, 1, BreachType.STALE_DATA_200, 1_800_000_050, bytes32("tx1"), bytes32("p1"));
        controller.recordVerifiedBreach(AGENT, 1, BreachType.TERM_DRIFT_TX, 1_800_000_010, bytes32("tx2"), bytes32("p2"));
        controller.recordVerifiedBreach(AGENT, 1, BreachType.SCHEMA_VIOLATION_200, 1_800_000_090, bytes32("tx3"), bytes32("p3"));

        controller.finalizeEpoch(AGENT, 1); // before expiry: allowed because breached
        (,, bool breached, uint8 bt, uint64 ts, bytes32 digest, uint256 rebate) = probe.last();
        assertTrue(breached);
        assertEq(bt, uint8(BreachType.TERM_DRIFT_TX));
        assertEq(ts, 1_800_000_010);
        assertEq(digest, bytes32("p2"));
        assertEq(rebate, 0);

        vm.warp(block.timestamp + 120);
        assertTrue(hss.fire(), "late schedule must not fail");
        assertEq(probe.settlements(), 1);
    }

    function test_scheduledCallSeesEarlierBlockTimestamp_stillFinalizes() public {
        _open(1); // expiry = now + 120
        vm.warp(block.timestamp + 120 - 2); // Hedera block.timestamp can trail the scheduled second
        assertTrue(hss.fire(), "schedule must not revert on block-time lag");
        assertEq(probe.settlements(), 1);
    }

    /// v3 (finding #9): a breach proof timed outside the epoch's [open, expiry] window is refused
    function test_breachOutsideEpochWindowRefused() public {
        uint64 opened = uint64(block.timestamp);
        _open(1);
        uint64 expiry = opened + 120;
        vm.expectRevert(abi.encodeWithSelector(HazardEpochController.BreachOutsideEpoch.selector, opened - 1, opened, expiry));
        controller.recordVerifiedBreach(AGENT, 1, BreachType.STALE_DATA_200, opened - 1, bytes32("tx"), bytes32("p"));
        vm.expectRevert(abi.encodeWithSelector(HazardEpochController.BreachOutsideEpoch.selector, expiry + 1, opened, expiry));
        controller.recordVerifiedBreach(AGENT, 1, BreachType.STALE_DATA_200, expiry + 1, bytes32("tx"), bytes32("p"));
        controller.recordVerifiedBreach(AGENT, 1, BreachType.STALE_DATA_200, opened + 1, bytes32("tx"), bytes32("p")); // inside: fine
    }

    function test_finalizeTooEarlyStillRefused() public {
        _open(1);
        vm.warp(block.timestamp + 120 - 4);
        vm.expectRevert(HazardEpochController.EpochNotDue.selector);
        controller.finalizeEpoch(AGENT, 1);
    }

    function test_scheduleFailureReverts() public {
        hss.set(21, true);
        vm.expectRevert(abi.encodeWithSelector(HazardEpochController.ScheduleFailed.selector, int64(21)));
        _open(1);

        hss.set(22, false);
        vm.expectRevert();
        _open(1);
    }

    function test_onlyRecorderMayRecordBreach_andNoneRejected() public {
        _open(1);
        vm.prank(operator);
        vm.expectRevert(HazardEpochController.NotBreachRecorder.selector);
        controller.recordVerifiedBreach(AGENT, 1, BreachType.STALE_DATA_200, 1, 0, 0);
        vm.expectRevert(HazardEpochController.InvalidBreachType.selector);
        controller.recordVerifiedBreach(AGENT, 1, BreachType.NONE, 1, 0, 0);
    }

    function test_receiverRejectsForeignSenderAndDirectCalls() public {
        Client.Any2EVMMessage memory m = Client.Any2EVMMessage(
            bytes32("x"), router.HEDERA(), abi.encode(address(0xBAD)), "", new Client.EVMTokenAmount[](0)
        );
        vm.expectRevert(abi.encodeWithSelector(HazardSettlementReceiver.InvalidRouter.selector, address(this)));
        probe.ccipReceive(m);
        vm.prank(address(router));
        vm.expectRevert(abi.encodeWithSelector(HazardSettlementReceiver.WrongSender.selector, address(0xBAD)));
        probe.ccipReceive(m);
    }

    function test_receiverAcceptsRaw20ByteSender_ccip2() public {
        EpochSettlementMessage memory st = EpochSettlementMessage(AGENT, 1, false, 0, 0, 0, 0);
        Client.Any2EVMMessage memory m = Client.Any2EVMMessage(
            bytes32("raw"), router.HEDERA(), abi.encodePacked(address(controller)), abi.encode(st), new Client.EVMTokenAmount[](0)
        );
        vm.prank(address(router));
        probe.ccipReceive(m);
        assertEq(probe.settlements(), 1);
    }

    function test_receiverRejectsRebateMismatch() public {
        EpochSettlementMessage memory s = EpochSettlementMessage(AGENT, 1, false, 0, 0, 0, 5);
        Client.Any2EVMMessage memory m = Client.Any2EVMMessage(
            bytes32("x"), router.HEDERA(), abi.encode(address(controller)), abi.encode(s), new Client.EVMTokenAmount[](0)
        );
        vm.prank(address(router));
        vm.expectRevert(abi.encodeWithSelector(HazardSettlementReceiver.RebateMismatch.selector, 5, 0));
        probe.ccipReceive(m);
    }
}
