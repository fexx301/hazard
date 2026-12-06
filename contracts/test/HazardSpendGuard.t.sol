// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {HazardSpendGuard} from "../src/hedera/HazardSpendGuard.sol";

contract MockRouter {
    uint256 public lastValue;
    address public lastTo;

    function swapExactETHForTokens(uint256, address[] calldata path, address to, uint256)
        external
        payable
        returns (uint256[] memory amounts)
    {
        require(path.length == 2, "path");
        (lastValue, lastTo) = (msg.value, to);
        amounts = new uint256[](2);
        (amounts[0], amounts[1]) = (msg.value, msg.value * 3);
    }
}

contract HazardSpendGuardTest is Test {
    uint256 constant SIGNER_PK = 0xA11CE;
    uint256 constant HBAR = 1e8; // tinybars
    bytes32 constant SUPPLIER = keccak256("oracle-v3.hazard.eth");

    HazardSpendGuard g;
    MockRouter r;
    address owner = address(0xB0B);
    address agent = address(0xA6E);

    function setUp() public {
        vm.warp(1_800_000_000);
        r = new MockRouter();
        g = new HazardSpendGuard(address(r), address(0x15058), address(0x1183558), owner, agent, vm.addr(SIGNER_PK));
        vm.prank(owner);
        g.setLimits(SUPPLIER, 1 * HBAR, 5 * HBAR, 250, 950); // full size below 2.5%, refused at 9.5%
        vm.deal(agent, 100 * HBAR);
    }

    function _sig(bytes32 agentId, uint16 spread, uint8 status, uint64 issuedAt, uint256 pk) internal view returns (bytes memory) {
        bytes32 h = keccak256(abi.encode(g.ODDS_TYPEHASH(), agentId, spread, status, issuedAt));
        (uint8 v, bytes32 rr, bytes32 s) = vm.sign(pk, keccak256(abi.encodePacked("\x19\x01", g.domainSeparator(), h)));
        return abi.encodePacked(rr, s, v);
    }

    function _swap(uint256 value, uint16 spread) internal returns (uint256[] memory) {
        uint64 t = uint64(block.timestamp);
        bytes memory sig = _sig(SUPPLIER, spread, 1, t, SIGNER_PK);
        vm.prank(agent);
        return g.swap{value: value}(SUPPLIER, spread, 1, t, sig, 0, block.timestamp + 60);
    }

    function test_fullSizeAtLowOdds_forwardsExactValueToAgent() public {
        _swap(1 * HBAR, 180);
        assertEq(r.lastValue(), 1 * HBAR);
        assertEq(r.lastTo(), agent);
        assertEq(address(g).balance, 0); // holds nothing
    }

    function test_sizeShrinksWithOdds_capEnforcedOnChain() public {
        // 6.46% odds: m = floor((950 - 646) * 10000 / (950 - 250)) = 4342 bps -> 0.4342 HBAR allowed
        assertEq(g.allowedAt(646), 43_420_000);
        _swap(43_420_000, 646);
        uint64 t = uint64(block.timestamp);
        bytes memory sig = _sig(SUPPLIER, 646, 1, t, SIGNER_PK);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(HazardSpendGuard.ODDS_CAP_EXCEEDED.selector, 1 * HBAR, 43_420_000));
        g.swap{value: 1 * HBAR}(SUPPLIER, 646, 1, t, sig, 0, block.timestamp + 60);
    }

    function test_oddsAboveLimit_refused() public {
        uint64 t = uint64(block.timestamp);
        bytes memory sig = _sig(SUPPLIER, 2890, 1, t, SIGNER_PK);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(HazardSpendGuard.ODDS_ABOVE_LIMIT.selector, 2890, 950));
        g.swap{value: 0.1e8}(SUPPLIER, 2890, 1, t, sig, 0, block.timestamp + 60);
    }

    function test_marketNotInsured_refusedEvenAtLowOdds() public {
        uint64 t = uint64(block.timestamp);
        bytes memory sig = _sig(SUPPLIER, 180, 3, t, SIGNER_PK); // BREACHED
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(HazardSpendGuard.MarketNotInsured.selector, 3));
        g.swap{value: 0.1e8}(SUPPLIER, 180, 3, t, sig, 0, block.timestamp + 60);
    }

    function test_otherSuppliersReading_refused() public {
        bytes32 other = keccak256("hbar-rate.hazard.eth"); // true odds, but not the supplier this agent buys from
        uint64 t = uint64(block.timestamp);
        bytes memory sig = _sig(other, 180, 1, t, SIGNER_PK);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(HazardSpendGuard.WrongSupplier.selector, other));
        g.swap{value: 0.1e8}(other, 180, 1, t, sig, 0, block.timestamp + 60);
    }

    function test_hoardedReading_refusedAfterMaxAge() public {
        uint64 t = uint64(block.timestamp);
        bytes memory sig = _sig(SUPPLIER, 180, 1, t, SIGNER_PK);
        vm.warp(block.timestamp + 121);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(HazardSpendGuard.StaleReading.selector, t));
        g.swap{value: 0.1e8}(SUPPLIER, 180, 1, t, sig, 0, block.timestamp + 60);
    }

    function test_forgedOrAlteredReading_refused() public {
        uint64 t = uint64(block.timestamp);
        bytes memory forged = _sig(SUPPLIER, 180, 1, t, 0xBAD);
        vm.prank(agent);
        vm.expectRevert(HazardSpendGuard.BadOddsSignature.selector);
        g.swap{value: 0.1e8}(SUPPLIER, 180, 1, t, forged, 0, block.timestamp + 60);
        bytes memory real = _sig(SUPPLIER, 900, 1, t, SIGNER_PK); // signed at 9%, replayed as 1.8%
        vm.prank(agent);
        vm.expectRevert(HazardSpendGuard.BadOddsSignature.selector);
        g.swap{value: 0.1e8}(SUPPLIER, 180, 1, t, real, 0, block.timestamp + 60);
    }

    function test_dailyCap() public {
        for (uint256 i; i < 5; ++i) _swap(1 * HBAR, 180);
        uint64 t = uint64(block.timestamp);
        bytes memory sig = _sig(SUPPLIER, 180, 1, t, SIGNER_PK);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(HazardSpendGuard.DAILY_CAP_EXCEEDED.selector, 6 * HBAR, 5 * HBAR));
        g.swap{value: 1 * HBAR}(SUPPLIER, 180, 1, t, sig, 0, block.timestamp + 60);
        vm.warp(block.timestamp + 1 days);
        _swap(1 * HBAR, 180); // a new day resets the cap
    }

    function test_onlyAgent_andOwnerCanPauseOrRevoke() public {
        uint64 t = uint64(block.timestamp);
        bytes memory sig = _sig(SUPPLIER, 180, 1, t, SIGNER_PK);
        vm.deal(address(this), 1 * HBAR);
        vm.expectRevert(HazardSpendGuard.NotAgent.selector);
        g.swap{value: 0.1e8}(SUPPLIER, 180, 1, t, sig, 0, block.timestamp + 60);

        vm.prank(owner);
        g.setPaused(true);
        vm.prank(agent);
        vm.expectRevert(HazardSpendGuard.GuardPaused.selector);
        g.swap{value: 0.1e8}(SUPPLIER, 180, 1, t, sig, 0, block.timestamp + 60);

        vm.startPrank(owner);
        g.setPaused(false);
        g.setAgent(address(0));
        vm.stopPrank();
        vm.prank(agent);
        vm.expectRevert(HazardSpendGuard.NotAgent.selector);
        g.swap{value: 0.1e8}(SUPPLIER, 180, 1, t, sig, 0, block.timestamp + 60);

        vm.prank(agent);
        vm.expectRevert(HazardSpendGuard.NotOwner.selector);
        g.setLimits(SUPPLIER, 100 * HBAR, 100 * HBAR, 250, 9_000); // the agent cannot loosen its own limits
    }

    function testFuzz_neverExceedsOddsScaledCap(uint16 spread, uint256 value) public {
        spread = uint16(bound(spread, 0, 949));
        value = bound(value, 1, 2 * HBAR);
        uint64 t = uint64(block.timestamp);
        bytes memory sig = _sig(SUPPLIER, spread, 1, t, SIGNER_PK);
        vm.prank(agent);
        try g.swap{value: value}(SUPPLIER, spread, 1, t, sig, 0, block.timestamp + 60) {
            assertLe(value, g.allowedAt(spread));
        } catch {
            assertGt(value, g.allowedAt(spread));
        }
    }
}
