// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Client} from "@chainlink/ccip/libraries/Client.sol";

import {PoolManager} from "v4-core/PoolManager.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {SwapParams} from "v4-core/types/PoolOperation.sol";
import {PoolSwapTest} from "v4-core/test/PoolSwapTest.sol";

import {HazardHook} from "../src/sepolia/HazardHook.sol";
import {HazardTestUSD} from "../src/sepolia/Tokens.sol";
import {PoolStatus, EpochOutcome, BreachType, EpochSettlementMessage} from "../src/interfaces/HazardTypes.sol";

contract MockBnM is ERC20 {
    constructor() ERC20("CCIP-BnM", "BnM") {}

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }
}

contract HazardHookTest is Test {
    uint64 constant HEDERA = 222782988166878823;
    bytes32 constant AGENT = keccak256("price-oracle.hazard.eth");
    uint256 constant USD = 1e6;

    PoolManager manager;
    HazardTestUSD usd;
    MockBnM bnm;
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
        bnm = new MockBnM();
        address flagged = address(
            uint160(Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG)
                | (uint160(0x4a2a2d) << 136)
        );
        deployCodeTo(
            "HazardHook.sol:HazardHook",
            abi.encode(IPoolManager(address(manager)), IERC20(address(usd)), router, HEDERA, address(bnm), address(this)),
            flagged
        );
        hook = HazardHook(flagged);
        vm.startPrank(address(this));
        hook.initializePool();
        hook.setHederaController(controller);
        hook.setWatchAttester(vm.addr(attesterKey));
        vm.stopPrank();

        // spec §1.2 example: B = $4,500, L = $2,000 -> Q_cap = $6,500, p0 = 180 bps
        _fund(operator, 4_500 * USD);
        vm.prank(operator);
        hook.registerMarket(AGENT, bytes32("node"), bytes32("sla"), 180, 7 days, 4_500 * USD);
        _fund(lp, 2_000 * USD);
        vm.prank(lp);
        hook.depositSeniorLiquidity(AGENT, 2_000 * USD);
        _fund(buyer, 1_000 * USD);
        _fund(hunter, 5_000 * USD);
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

    function _settle(bool breached, uint64 hcsTs, uint256 rebate) internal {
        (,,, uint32 epochId,,,,,,,,,,,,,) = hook.markets(AGENT);
        Client.EVMTokenAmount[] memory toks = new Client.EVMTokenAmount[](rebate > 0 ? 1 : 0);
        if (rebate > 0) {
            bnm.mint(address(hook), rebate);
            toks[0] = Client.EVMTokenAmount(address(bnm), rebate);
        }
        EpochSettlementMessage memory s = EpochSettlementMessage(
            AGENT, epochId, breached, breached ? uint8(BreachType.STALE_DATA_200) : 0, hcsTs, bytes32("proof"), rebate
        );
        vm.prank(router);
        hook.ccipReceive(Client.Any2EVMMessage(bytes32(++msgNonce), HEDERA, abi.encode(controller), abi.encode(s), toks));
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

    // ---------------------------------------------------------------- pricing (spec §1.2 worked example)

    function test_quoteMatchesSpecExample() public view {
        (uint256 cost, uint16 marginal, uint16 effective, uint16 post) = hook.quoteBreachBuy(AGENT, 500 * USD);
        assertApproxEqAbs(cost, 9_968_443, 2); // ≈ $9.97
        assertEq(marginal, 180);
        assertEq(effective, 199);
        assertEq(post, 238);
    }

    function test_buyGoesThroughV4PoolAndSplitsPremium() public {
        uint256 lotId = _buy(buyer, 500 * USD);
        (,,,,,,,,,,,,,, uint256 oi,) = _oi();
        assertEq(oi, 500 * USD);
        assertEq(hook.currentSpreadBps(AGENT), 238);
        (,,, address holder, uint256 shares,,) = _lot(lotId);
        assertEq(holder, buyer);
        assertEq(shares, 500 * USD);
        (, uint256 senior, uint256 junior,,) = hook.epochLedgers(AGENT, 1);
        assertEq(senior + junior, 1_000 * USD - usd.balanceOf(buyer));
        assertEq(senior, ((senior + junior) * 9_500) / 10_000);
        assertEq(hook.breach().balanceOf(address(hook)), 500 * USD); // BREACH units in hook custody
    }

    function test_outsideRoutersAreRefused() public {
        PoolSwapTest outside = new PoolSwapTest(IPoolManager(address(manager)));
        (Currency c0, Currency c1, uint24 fee, int24 spacing, IHooks hooks) = hook.poolKey();
        PoolKey memory key = PoolKey(c0, c1, fee, spacing, hooks);
        vm.prank(hunter);
        usd.approve(address(outside), type(uint256).max);
        bool zeroForOne = Currency.unwrap(c0) == address(usd);
        vm.prank(hunter);
        vm.expectRevert(); // OnlyHazardRouting inside beforeSwap, wrapped by the PoolManager
        outside.swap(
            key,
            SwapParams(zeroForOne, int256(10 * USD), zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings(false, false),
            abi.encode(AGENT, hunter, uint256(0))
        );
    }

    function test_coverCapEnforced() public {
        vm.expectRevert(HazardHook.COVER_CAP_EXCEEDED.selector);
        hook.quoteBreachBuy(AGENT, 6_501 * USD);
    }

    // ---------------------------------------------------------------- refusals

    function test_spreadSizingPath_matchesSpecV24() public {
        _buy(buyer, 500 * USD);
        assertEq(hook.currentSpreadBps(AGENT), 238);
        _buy(hunter, 416 * USD);
        assertApproxEqAbs(hook.currentSpreadBps(AGENT), 375, 1);
        (,, uint16 eff,) = hook.quoteBreachBuy(AGENT, 500 * USD);
        assertGe(eff, 500); // a fresh $500 order sits at the 500 bps refusal limit (floor 500.97) at ~375 marginal
    }

    function test_watchLocksBuysAndLpExits_thenSnipeRefused() public {
        uint256 early = _buy(buyer, 500 * USD);
        uint64 tBreach = uint64(block.timestamp + 10);
        vm.warp(tBreach); // sniper buys in the same second as the breach, before the freeze lands
        uint256 snipe = _buy(hunter, 300 * USD);
        vm.warp(tBreach + 5);
        hook.freezeWatch(AGENT, 1, tBreach, BreachType.STALE_DATA_200, bytes32("proof"), _watchSig(1, tBreach));

        vm.prank(hunter);
        vm.expectRevert(); // POOL_IN_WATCH_LOCK inside beforeSwap, wrapped by PoolManager
        hook.buyBreachCover(AGENT, 10 * USD, type(uint256).max);

        vm.prank(lp);
        vm.expectRevert(HazardHook.POOL_IN_WATCH_LOCK.selector);
        hook.withdrawSeniorLiquidity(AGENT, 1);

        _settle(true, tBreach, 0.01e18);

        vm.prank(hunter);
        vm.expectRevert(HazardHook.POST_BREACH_SNIPE_REFUSED.selector);
        hook.redeemBreachLot(snipe);

        uint256 before = usd.balanceOf(buyer);
        vm.prank(buyer);
        assertEq(hook.redeemBreachLot(early), 500 * USD);
        assertEq(usd.balanceOf(buyer) - before, 500 * USD);
    }

    function test_staleWatchAttestationRefused() public {
        uint64 old = uint64(block.timestamp);
        vm.warp(block.timestamp + 2 hours);
        bytes memory sig = _watchSig(1, old);
        vm.expectRevert(HazardHook.STALE_WATCH_ATTESTATION.selector);
        hook.freezeWatch(AGENT, 1, old, BreachType.STALE_DATA_200, bytes32("proof"), sig);
    }

    // ---------------------------------------------------------------- waterfall & junior premium

    function test_breach_waterfall() public {
        _buy(buyer, 500 * USD);
        _fund(operator, 1_000 * USD);
        uint256 opLot = _buy(operator, 100 * USD); // operator buys its own cover
        (, uint256 s0, uint256 j0,,) = hook.epochLedgers(AGENT, 1);
        _settle(true, uint64(block.timestamp + 1), 0);

        (,,,,,,,,,,, uint256 bond, uint256 seniorLiq,,,, uint256 reserve) = hook.markets(AGENT);
        assertEq(bond, 0, "whole junior bond slashed");
        assertEq(reserve, 600 * USD);
        // senior: 2,000 + (4,500 - 600 surplus bond) + all premiums (operator forfeits its 5%)
        assertEq(seniorLiq, 2_000 * USD + 3_900 * USD + s0 + j0);
        assertEq(hook.juniorPremiumClaimable(AGENT, 1), 0);
        vm.prank(operator);
        vm.expectRevert(HazardHook.JUNIOR_PREMIUM_ALREADY_CLAIMED.selector);
        hook.claimJuniorPremium(AGENT, 1);
        opLot; // the operator's own lot redeems 100, but it lost a 4,500 bond: net strictly negative
    }

    function test_cleanEpoch_juniorClaimOnce_ledgerNotMutatedByNextEpoch() public {
        _buy(buyer, 500 * USD);
        vm.prank(operator);
        vm.expectRevert(HazardHook.EPOCH_NOT_SETTLED_CLEAN.selector);
        hook.claimJuniorPremium(AGENT, 1);

        _settle(false, 0, 0.01e18);
        (EpochOutcome o1, uint256 s1, uint256 j1,,) = hook.epochLedgers(AGENT, 1);
        assertEq(uint8(o1), uint8(EpochOutcome.SETTLED_CLEAN));
        assertEq(hook.juniorPremiumClaimable(AGENT, 1), j1);

        vm.prank(operator);
        assertEq(hook.claimJuniorPremium(AGENT, 1), j1);
        vm.prank(operator);
        vm.expectRevert(HazardHook.JUNIOR_PREMIUM_ALREADY_CLAIMED.selector);
        hook.claimJuniorPremium(AGENT, 1);

        // epoch 2: fresh OI, new premiums, then a breach; epoch 1's ledger must be untouched
        assertEq(hook.currentSpreadBps(AGENT), 180);
        _buy(hunter, 200 * USD);
        _settle(true, uint64(block.timestamp + 1), 0);
        (EpochOutcome o1b, uint256 s1b, uint256 j1b, bool c1b,) = hook.epochLedgers(AGENT, 1);
        assertEq(uint8(o1b), uint8(EpochOutcome.SETTLED_CLEAN));
        assertEq(s1b, s1);
        assertEq(j1b, j1);
        assertTrue(c1b);

        (,,,, bool crystallised) = hook.epochLedgers(AGENT, 1);
        assertTrue(crystallised); // v3: the 95% senior premium joined the pool at settlement (finding #2)
    }

    function test_lpCannotWithdrawCapitalBackingOpenCover() public {
        _buy(hunter, 4_000 * USD); // OI 4,000 <= Q_cap 6,500; Q_cap without senior = min(4,500, 6,525) = 4,500
        vm.prank(lp);
        hook.withdrawSeniorLiquidity(AGENT, 1_000 * USD); // still backed: cap = min(5,500, 6,525)
        _buy(hunter, 1_400 * USD); // OI 5,400 <= 5,500
        vm.prank(lp);
        vm.expectRevert(HazardHook.COVER_CAP_EXCEEDED.selector);
        hook.withdrawSeniorLiquidity(AGENT, 1_000 * USD);
    }

    // ---------------------------------------------------------------- helpers

    function _oi()
        internal
        view
        returns (address, bytes32, bytes32, uint32, uint64, uint64, uint16, PoolStatus, uint64, BreachType, bytes32, uint256, uint256, uint256, uint256, uint256)
    {
        (address a, bytes32 b, bytes32 c, uint32 d, uint64 e, uint64 f, uint16 g, PoolStatus h, uint64 i, BreachType j, bytes32 k, uint256 l, uint256 m, uint256 n,, uint256 p,) =
            hook.markets(AGENT);
        return (a, b, c, d, e, f, g, h, i, j, k, l, m, n, p, 0);
    }

    function _lot(uint256 id) internal view returns (bytes32, uint32, uint256, address, uint256, uint64, bool) {
        (bytes32 a, uint32 b, address c, uint256 d, uint64 e, bool f) = hook.lots(id);
        return (a, b, 0, c, d, e, f);
    }
}
