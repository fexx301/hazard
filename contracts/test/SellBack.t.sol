// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Client} from "@chainlink/ccip/libraries/Client.sol";
import {PoolManager} from "v4-core/PoolManager.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";

import {HazardHook} from "../src/sepolia/HazardHook.sol";
import {HazardCurve} from "../src/sepolia/HazardCurve.sol";
import {HazardTestUSD} from "../src/sepolia/Tokens.sol";
import {BreachType, EpochSettlementMessage} from "../src/interfaces/HazardTypes.sol";

/// Sell-back: a holder sells cover back to the pool through the v4 PoolManager, so the odds fall on a trade.
/// v3 rules: cover is held at least 10 minutes before it can be sold back, and 5% of each refund stays in the pot. Same market as the spec example: B = $4,500, L = $2,000, Q_cap = $6,500, p0 = 180 bps.
contract SellBackTest is Test {
    uint64 constant HEDERA = 222782988166878823;
    bytes32 constant AGENT = keccak256("price-oracle.hazard.eth");
    uint256 constant USD = 1e6;

    PoolManager manager;
    HazardTestUSD usd;
    HazardHook hook;
    address router = makeAddr("ccipRouter");
    address controller = makeAddr("hederaController");
    address operator = makeAddr("operator");
    address lp = makeAddr("lp");
    address buyer = makeAddr("buyer");
    address hunter = makeAddr("hunter");
    uint256 attesterKey = 0xA11CE;
    uint256 msgNonce;

    function setUp() public {
        vm.warp(1_800_000_000);
        manager = new PoolManager(address(this));
        usd = new HazardTestUSD();
        address flagged = address(
            uint160(Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG)
                | (uint160(0x4a2a2d) << 136)
        );
        deployCodeTo(
            "HazardHook.sol:HazardHook",
            abi.encode(IPoolManager(address(manager)), IERC20(address(usd)), router, HEDERA, makeAddr("bnm"), address(this)),
            flagged
        );
        hook = HazardHook(flagged);
        hook.initializePool();
        hook.setHederaController(controller);
        hook.setWatchAttester(vm.addr(attesterKey));

        _fund(operator, 4_500 * USD);
        vm.prank(operator);
        hook.registerMarket(AGENT, bytes32("node"), bytes32("sla"), 180, 7 days, 4_500 * USD);
        _fund(lp, 2_000 * USD);
        vm.prank(lp);
        hook.depositSeniorLiquidity(AGENT, 2_000 * USD);
        _fund(buyer, 1_000 * USD);
        _fund(hunter, 10_000 * USD);
    }

    // ---------------------------------------------------------------- the headline: odds fall on a trade

    function test_sellBackLowersOddsAndRefundsAlongTheCurve() public {
        uint256 lot = _buy(hunter, 2_000 * USD);
        uint16 before = hook.currentSpreadBps(AGENT);
        uint256 qCap = HazardCurve.cap(4_500 * USD, 2_000 * USD);
        uint256 expected = (HazardCurve.refund(180, 1_000 * USD, 2_000 * USD, qCap) * 9_500) / 10_000; // 5% stays in the pot
        uint256 bal = usd.balanceOf(hunter);

        _hold();

        vm.prank(hunter);
        uint256 refund = hook.sellBackCover(lot, 1_000 * USD, 0);

        assertEq(refund, expected, "refund is the curve integral over the shares removed");
        assertEq(usd.balanceOf(hunter), bal + refund, "refund paid to the seller");
        assertLt(hook.currentSpreadBps(AGENT), before, "odds fell on a trade");
        assertEq(hook.currentSpreadBps(AGENT), HazardCurve.spreadBps(180, 1_000 * USD, qCap), "odds now reflect 1,000 open");
        assertEq(_oi(), 1_000 * USD, "open interest reduced");
        assertEq(_lotShares(lot), 1_000 * USD, "lot reduced");
        assertEq(hook.breach().balanceOf(address(hook)), 1_000 * USD, "BREACH custody matches open interest");
    }

    function test_roundTripNeverProfits() public {
        uint256 bal = usd.balanceOf(buyer);
        uint256 lot = _buy(buyer, 500 * USD);
        _hold();
        vm.prank(buyer);
        hook.sellBackCover(lot, 500 * USD, 0);
        uint256 cost = HazardCurve.cost(180, 0, 500 * USD, HazardCurve.cap(4_500 * USD, 2_000 * USD));
        assertLe(usd.balanceOf(buyer), bal, "buy then sell can't make money");
        assertGe(bal - usd.balanceOf(buyer), (cost * 499) / 10_000, "a push-and-revert costs ~5% of the segment (finding #14)");
    }

    function test_holderGainsWhenOddsRoseAfterBuying() public {
        uint256 bal = usd.balanceOf(buyer);
        uint256 lot = _buy(buyer, 500 * USD); // early, at low odds
        _buy(hunter, 3_000 * USD); // the market moves against the supplier
        _hold();
        vm.prank(buyer);
        hook.sellBackCover(lot, 500 * USD, 0); // sells at the top of the curve
        assertGt(usd.balanceOf(buyer), bal, "cover bought cheap sells dear: a real market price, both ways");
    }

    function test_refundComesOutOfThePremiumPotProRata() public {
        uint256 lot = _buy(hunter, 2_000 * USD);
        (, uint256 s0, uint256 j0,,) = hook.epochLedgers(AGENT, 1);
        _hold();
        vm.prank(hunter);
        uint256 refund = hook.sellBackCover(lot, 1_000 * USD, 0);
        (, uint256 s1, uint256 j1,,) = hook.epochLedgers(AGENT, 1);
        assertEq((s0 - s1) + (j0 - j1), refund, "pot debited by exactly the refund");
        assertApproxEqAbs((s0 - s1) * 10_000, refund * 9_500, 10_000, "95% from the senior share");
        assertEq(usd.balanceOf(address(hook)), 4_500 * USD + 2_000 * USD + s1 + j1, "bond and capital untouched");
    }

    // ---------------------------------------------------------------- the same rules as buying

    function test_noSellBackOnceABreachIsInFlight() public {
        uint256 lot = _buy(hunter, 1_000 * USD);
        uint64 ts = uint64(block.timestamp);
        hook.freezeWatch(AGENT, 1, ts, BreachType.STALE_DATA_200, bytes32("proof"), _watchSig(1, ts));
        _hold();
        vm.prank(hunter);
        vm.expectRevert(HazardHook.POOL_IN_WATCH_LOCK.selector);
        hook.sellBackCover(lot, 1_000 * USD, 0);
    }

    function test_onlyTheHolderSells() public {
        uint256 lot = _buy(hunter, 1_000 * USD);
        _hold();
        vm.prank(buyer);
        vm.expectRevert(HazardHook.NotLotHolder.selector);
        hook.sellBackCover(lot, 1_000 * USD, 0);
    }

    function test_cannotSellMoreThanTheLot() public {
        uint256 lot = _buy(hunter, 1_000 * USD);
        _buy(buyer, 500 * USD);
        _hold();
        vm.prank(hunter);
        vm.expectRevert(HazardHook.ZeroAmount.selector);
        hook.sellBackCover(lot, 1_000 * USD + 1, 0);
    }

    function test_minRefundProtectsTheSeller() public {
        uint256 lot = _buy(hunter, 1_000 * USD);
        _hold();
        (uint256 quote,) = hook.quoteSellBack(lot, 1_000 * USD);
        vm.prank(hunter);
        vm.expectRevert(abi.encodeWithSelector(HazardHook.MinRefundNotMet.selector, quote, quote + 1));
        hook.sellBackCover(lot, 1_000 * USD, quote + 1);
    }

    function test_lastWeeksLotCannotBeSold() public {
        uint256 lot = _buy(hunter, 1_000 * USD);
        _settle(false, 0);
        _hold();
        vm.prank(hunter);
        vm.expectRevert(abi.encodeWithSelector(HazardHook.WrongEpoch.selector, uint32(1), uint32(2)));
        hook.sellBackCover(lot, 1_000 * USD, 0);
    }

    function test_refundLargerThanThePotIsRefused() public {
        // the curve steepens when underwriters withdraw, so a refund can exceed what this week's buyers paid in;
        // it is refused rather than paid from the bond or underwriters' capital
        uint256 lot = _buy(hunter, 6_000 * USD);
        vm.prank(lp);
        hook.withdrawSeniorLiquidity(AGENT, 400 * USD); // Q_cap 6,500 -> 6,100
        _hold();
        vm.prank(hunter);
        vm.expectRevert(HazardHook.SELLBACK_EXCEEDS_PREMIUMS.selector);
        hook.sellBackCover(lot, 6_000 * USD, 0);
    }

    function test_soldBackCoverIsNotPaidOnABreach() public {
        uint256 lot = _buy(hunter, 1_000 * USD);
        _hold();
        vm.prank(hunter);
        hook.sellBackCover(lot, 600 * USD, 0);
        uint64 ts = uint64(block.timestamp + 10);
        vm.warp(ts + 1);
        hook.freezeWatch(AGENT, 1, ts, BreachType.STALE_DATA_200, bytes32("proof"), _watchSig(1, ts));
        _settle(true, ts);
        uint256 bal = usd.balanceOf(hunter);
        vm.prank(hunter);
        hook.redeemBreachLot(lot);
        assertEq(usd.balanceOf(hunter) - bal, 400 * USD, "only the cover still held pays");
    }

    function test_sellBackTooSoonIsRefused() public {
        uint256 lot = _buy(hunter, 1_000 * USD);
        vm.warp(block.timestamp + 10 minutes - 1);
        vm.prank(hunter);
        vm.expectRevert(HazardHook.SELLBACK_TOO_SOON.selector);
        hook.sellBackCover(lot, 1_000 * USD, 0);
        vm.warp(block.timestamp + 1);
        vm.prank(hunter);
        hook.sellBackCover(lot, 1_000 * USD, 0); // exactly 10 minutes later it goes through
    }

    function testFuzz_refundNeverExceedsCost(uint256 bond, uint256 senior, uint256 p0, uint256 a, uint256 b) public pure {
        bond = bound(bond, 100e6, 1_000_000e6);
        senior = bound(senior, 0, 2_000_000e6);
        p0 = bound(p0, 10, 9_000);
        uint256 qCap = HazardCurve.cap(bond, senior);
        a = bound(a, 0, qCap);
        b = bound(b, a, qCap);
        uint256 cost = HazardCurve.cost(p0, a, b, qCap);
        uint256 refund = HazardCurve.refund(p0, a, b, qCap);
        assertLe(refund, cost, "the pool never refunds more than the same segment costs");
        assertLe(cost - refund, 2, "and the gap is only rounding");
    }

    // ---------------------------------------------------------------- helpers

    function _hold() internal {
        vm.warp(block.timestamp + 10 minutes);
    }

    function _fund(address who, uint256 amount) internal {
        usd.faucet(who, amount);
        vm.prank(who);
        usd.approve(address(hook), type(uint256).max);
    }

    function _buy(address who, uint256 shares) internal returns (uint256 lotId) {
        vm.prank(who);
        lotId = hook.buyBreachCover(AGENT, shares, type(uint256).max);
    }

    function _oi() internal view returns (uint256 oi) {
        (,,,,,,,,,,,,,,, oi,) = hook.markets(AGENT);
    }

    function _lotShares(uint256 id) internal view returns (uint256 shares) {
        (,,, shares,,) = hook.lots(id);
    }

    function _settle(bool breached, uint64 hcsTs) internal {
        (,,, uint32 epochId,,,,,,,,,,,,,) = hook.markets(AGENT);
        EpochSettlementMessage memory s = EpochSettlementMessage(
            AGENT, epochId, breached, breached ? uint8(BreachType.STALE_DATA_200) : 0, hcsTs, bytes32("proof"), 0
        );
        vm.prank(router);
        hook.ccipReceive(Client.Any2EVMMessage(bytes32(++msgNonce), HEDERA, abi.encode(controller), abi.encode(s), new Client.EVMTokenAmount[](0)));
    }

    function _watchSig(uint32 epochId, uint64 ts) internal view returns (bytes memory) {
        bytes32 typehash = keccak256(
            "WatchAttestation(bytes32 agentId,uint32 epochId,uint64 hcsConsensusTs,uint8 breachType,bytes32 proofDigest)"
        );
        bytes32 structHash = keccak256(abi.encode(typehash, AGENT, epochId, ts, uint8(BreachType.STALE_DATA_200), bytes32("proof")));
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("HazardHook"), keccak256("1"), block.chainid, address(hook)
            )
        );
        (uint8 v, bytes32 r, bytes32 sg) = vm.sign(attesterKey, keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        return abi.encodePacked(r, sg, v);
    }
}
