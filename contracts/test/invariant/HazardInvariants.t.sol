// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Client} from "@chainlink/ccip/libraries/Client.sol";
import {PoolManager} from "v4-core/PoolManager.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";

import {HazardHook} from "../../src/sepolia/HazardHook.sol";
import {HazardCurve} from "../../src/sepolia/HazardCurve.sol";
import {HazardTestUSD} from "../../src/sepolia/Tokens.sol";
import {PoolStatus, EpochOutcome, BreachType, EpochSettlementMessage} from "../../src/interfaces/HazardTypes.sol";

/// Mirror of HazardHook.AgentMarket (all static fields, so the public getter's tuple decodes into it).
struct M {
    address operator;
    bytes32 ensNode;
    bytes32 slaSpecHash;
    uint32 epochId;
    uint64 epochEndTs;
    uint64 epochDurationSec;
    uint16 baselineSpreadBps;
    uint8 status;
    uint64 watchBreachHcsTs;
    uint8 breachType;
    bytes32 breachProofDigest;
    uint256 juniorBond;
    uint256 seniorLiquidity;
    uint256 seniorShares;
    uint256 seniorRebates;
    uint256 breachOI;
    uint256 payoutReserve;
}

struct L {
    uint8 outcome;
    uint256 senior;
    uint256 junior;
    bool juniorClaimed;
    bool seniorCrystallised;
}

library View {
    function market(HazardHook h, bytes32 id) internal view returns (M memory m) {
        (, bytes memory ret) = address(h).staticcall(abi.encodeCall(h.markets, (id)));
        m = abi.decode(ret, (M));
    }

    function ledger(HazardHook h, bytes32 id, uint32 e) internal view returns (L memory l) {
        (, bytes memory ret) = address(h).staticcall(abi.encodeCall(h.epochLedgers, (id, e)));
        l = abi.decode(ret, (L));
    }
}

contract HazardHandler is Test {
    using View for HazardHook;

    uint64 constant HEDERA = 222782988166878823;
    bytes32 public constant AGENT = keccak256("price-oracle.hazard.eth");

    HazardHook public hook;
    HazardTestUSD public usd;
    address public router;
    address public controller;
    uint256 attesterKey;
    address[] public actors;
    address public operator;
    uint256 nonce;

    // ghosts
    bool public snipedLotPaid;
    uint256 public nBuys;
    uint256 public nBreaches;
    uint256 public nCleans;
    uint256 public nRedeemed;
    uint256 public nSnipesRefused;
    uint256 public nJuniorClaims;
    uint256 public nSellBacks;
    bool public juniorPaidTwice;
    bool public juniorPaidWhenNotClean;
    mapping(uint32 => bool) public juniorPaid;
    mapping(uint32 => bytes32) public settledLedgerHash; // snapshot at settlement
    uint32[] public settledEpochs;

    constructor(HazardHook hook_, HazardTestUSD usd_, address router_, address controller_, uint256 attesterKey_, address operator_) {
        hook = hook_;
        usd = usd_;
        router = router_;
        controller = controller_;
        attesterKey = attesterKey_;
        operator = operator_;
        for (uint256 i; i < 3; ++i) {
            address a = makeAddr(string.concat("actor", vm.toString(i)));
            actors.push(a);
            usd.faucet(a, 50_000e6);
            vm.prank(a);
            usd.approve(address(hook), type(uint256).max);
        }
        actors.push(operator);
    }

    function settledCount() external view returns (uint256) {
        return settledEpochs.length;
    }

    function _actor(uint256 seed) internal view returns (address) {
        return actors[seed % actors.length];
    }

    function _closed() internal view returns (bool) {
        return hook.market(AGENT).status == uint8(PoolStatus.BREACHED);
    }

    // ------------------------------------------------------------------ actions

    function buy(uint256 seed, uint256 shares) external {
        if (_closed()) return;
        M memory m = hook.market(AGENT);
        uint256 qCap = HazardCurve.cap(m.juniorBond, m.seniorLiquidity);
        if (m.status != uint8(PoolStatus.INSURED) || m.breachOI >= qCap) return;
        shares = bound(shares, 1, qCap - m.breachOI);
        vm.prank(_actor(seed));
        hook.buyBreachCover(AGENT, shares, type(uint256).max);
        nBuys++;
    }

    /// v2 sell-back: any holder sells part of a lot back through the v4 pool. Refused by design in WATCH, for a past
    /// week's lot, or when the refund exceeds this week's premium pot.
    function sellBack(uint256 lotSeed, uint256 shares) external {
        uint256 n = hook.lotCount();
        if (n == 0) return;
        uint256 id = lotSeed % n;
        (,, address holder, uint256 have,, bool redeemed) = hook.lots(id);
        if (redeemed || have == 0) return;
        shares = bound(shares, 1, have);
        vm.prank(holder);
        try hook.sellBackCover(id, shares, 0) {
            nSellBacks++;
        } catch {}
    }

    function deposit(uint256 seed, uint256 amount) external {
        if (_closed() || hook.market(AGENT).status == uint8(PoolStatus.WATCH)) return;
        amount = bound(amount, 1e6, 5_000e6);
        vm.prank(_actor(seed));
        hook.depositSeniorLiquidity(AGENT, amount);
    }

    function withdraw(uint256 seed, uint256 shares) external {
        address a = _actor(seed);
        uint256 have = hook.seniorSharesOf(AGENT, a);
        M memory m = hook.market(AGENT);
        if (have == 0 || m.status == uint8(PoolStatus.WATCH)) return;
        shares = bound(shares, 1, have);
        vm.prank(a);
        try hook.withdrawSeniorLiquidity(AGENT, shares) {} catch {} // may revert COVER_CAP_EXCEEDED by design
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 2 hours));
    }

    function freeze(uint256 back) external {
        M memory m = hook.market(AGENT);
        if (m.status != uint8(PoolStatus.INSURED) || back % 4 != 0) return; // rare: let markets trade first
        uint64 ts = uint64(block.timestamp - bound(back, 0, 30 minutes));
        bytes32 typehash = keccak256(
            "WatchAttestation(bytes32 agentId,uint32 epochId,uint64 hcsConsensusTs,uint8 breachType,bytes32 proofDigest)"
        );
        bytes32 structHash = keccak256(abi.encode(typehash, AGENT, m.epochId, ts, uint8(BreachType.STALE_DATA_200), bytes32("p")));
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("HazardHook"), keccak256("1"), block.chainid, address(hook)
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(attesterKey, keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        hook.freezeWatch(AGENT, m.epochId, ts, BreachType.STALE_DATA_200, bytes32("p"), abi.encodePacked(r, s, v));
    }

    function settle(bool breached, uint256 back) external {
        if (_closed()) return;
        M memory m = hook.market(AGENT);
        breached = breached && back % 5 == 0; // breaches rare so clean epochs, claims and trading get exercised
        uint64 ts = breached ? uint64(block.timestamp - bound(back, 0, 30 minutes)) : 0;
        EpochSettlementMessage memory msg_ =
            EpochSettlementMessage(AGENT, m.epochId, breached, breached ? uint8(BreachType.STALE_DATA_200) : 0, ts, bytes32("p"), 0);
        vm.prank(router);
        hook.ccipReceive(
            Client.Any2EVMMessage(bytes32(++nonce), HEDERA, abi.encodePacked(controller), abi.encode(msg_), new Client.EVMTokenAmount[](0))
        );
        if (breached) nBreaches++;
        else nCleans++;
        settledEpochs.push(m.epochId);
        settledLedgerHash[m.epochId] = keccak256(abi.encode(hook.ledger(AGENT, m.epochId)));
    }

    function redeem(uint256 lotSeed) external {
        uint256 n = hook.lotCount();
        if (n == 0) return;
        uint256 id = lotSeed % n;
        (bytes32 agentId, uint32 epochId, address holder, uint256 shares, uint64 acquiredTs, bool redeemed) = hook.lots(id);
        agentId;
        shares;
        if (redeemed) return;
        vm.prank(holder);
        try hook.redeemBreachLot(id) {
            if (acquiredTs >= hook.market(AGENT).watchBreachHcsTs) snipedLotPaid = true;
            nRedeemed++;
            epochId;
        } catch {
            if (hook.market(AGENT).status == uint8(PoolStatus.BREACHED) && acquiredTs >= hook.market(AGENT).watchBreachHcsTs) nSnipesRefused++;
            try hook.releaseRefusedLot(id) {} catch {}
        }
    }

    function claimJunior(uint256 e) external {
        uint256 n = settledEpochs.length;
        if (n == 0) return;
        uint32 epochId = settledEpochs[e % n];
        bool claimable = hook.juniorPremiumClaimable(AGENT, epochId) > 0 || _cleanUnclaimed(epochId);
        vm.prank(operator);
        try hook.claimJuniorPremium(AGENT, epochId) {
            if (juniorPaid[epochId]) juniorPaidTwice = true;
            if (!claimable) juniorPaidWhenNotClean = true;
            juniorPaid[epochId] = true;
            nJuniorClaims++;
            settledLedgerHash[epochId] = keccak256(abi.encode(hook.ledger(AGENT, epochId))); // claim flag is the only legal change
        } catch {}
    }

    function crystallise(uint256 e) external {
        uint256 n = settledEpochs.length;
        if (n == 0) return;
        uint32 epochId = settledEpochs[e % n];
        try hook.claimCleanYield(AGENT, epochId) {
            settledLedgerHash[epochId] = keccak256(abi.encode(hook.ledger(AGENT, epochId)));
        } catch {}
    }

    function _cleanUnclaimed(uint32 epochId) internal view returns (bool) {
        L memory l = hook.ledger(AGENT, epochId);
        return l.outcome == uint8(EpochOutcome.SETTLED_CLEAN) && !l.juniorClaimed;
    }
}

contract HazardInvariants is Test {
    using View for HazardHook;

    uint64 constant HEDERA = 222782988166878823;
    HazardHook hook;
    HazardTestUSD usd;
    HazardHandler handler;
    bytes32 AGENT;

    function setUp() public {
        vm.warp(1_800_000_000);
        PoolManager manager = new PoolManager(address(this));
        usd = new HazardTestUSD();
        address router = makeAddr("router");
        address controller = makeAddr("controller");
        uint256 attesterKey = 0xA11CE;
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

        address operator = makeAddr("operator");
        handler = new HazardHandler(hook, usd, router, controller, attesterKey, operator);
        AGENT = handler.AGENT();
        usd.faucet(operator, 50_000e6);
        vm.startPrank(operator);
        usd.approve(address(hook), type(uint256).max);
        hook.registerMarket(AGENT, AGENT, bytes32("sla"), 180, 7 days, 4_500e6);
        hook.depositSeniorLiquidity(AGENT, 2_000e6);
        vm.stopPrank();

        targetContract(address(handler));
    }

    function afterInvariant() external view {
        if (vm.envOr("HAZARD_INV_STATS", false)) {
            console2.log(
                string.concat(
                    "buys=", vm.toString(handler.nBuys()), " breaches=", vm.toString(handler.nBreaches()),
                    " cleans=", vm.toString(handler.nCleans()), " redeemed=", vm.toString(handler.nRedeemed()),
                    " snipesRefused=", vm.toString(handler.nSnipesRefused()), " juniorClaims=", vm.toString(handler.nJuniorClaims()), " sellBacks=", vm.toString(handler.nSellBacks())
                )
            );
        }
    }

    /// Theorem 1 (conservation): every hzUSD unit in the hook is accounted to exactly one bucket.
    function invariant_collateralConservation() public view {
        M memory m = hook.market(AGENT);
        uint256 unsettled;
        for (uint32 e = 1; e <= m.epochId; ++e) {
            L memory l = hook.ledger(AGENT, e);
            if (!l.seniorCrystallised) unsettled += l.senior;
            if (!l.juniorClaimed) unsettled += l.junior;
        }
        assertEq(usd.balanceOf(address(hook)), m.juniorBond + m.seniorLiquidity + m.payoutReserve + unsettled, "conservation");
    }

    /// Theorem 1 (solvency): open interest never exceeds Q_cap <= B + L while cover can be bought.
    function invariant_openInterestWithinCap() public view {
        M memory m = hook.market(AGENT);
        if (m.status == uint8(PoolStatus.INSURED)) {
            uint256 qCap = HazardCurve.cap(m.juniorBond, m.seniorLiquidity);
            assertLe(m.breachOI, qCap, "OI > Q_cap");
            assertLe(qCap, m.juniorBond + m.seniorLiquidity, "Q_cap > B + L");
        }
    }

    /// Theorem 1 (payout): after a breach the reserve covers every unredeemed lot of the breached epoch 1:1.
    function invariant_reserveCoversUnredeemedLots() public view {
        M memory m = hook.market(AGENT);
        if (m.status != uint8(PoolStatus.BREACHED)) return;
        uint256 owed;
        for (uint256 i; i < hook.lotCount(); ++i) {
            (, uint32 epochId,, uint256 shares,, bool redeemed) = hook.lots(i);
            if (epochId == m.epochId && !redeemed) owed += shares;
        }
        assertEq(m.payoutReserve, owed, "reserve != unredeemed lots");
        assertEq(hook.breach().balanceOf(address(hook)), owed, "BREACH custody != owed");
    }

    /// Theorem 3: no lot acquired at/after the breach watermark is ever paid.
    function invariant_noSnipedLotPaid() public view {
        assertFalse(handler.snipedLotPaid(), "post-breach lot redeemed");
    }

    /// Junior premium: claimable only on SETTLED_CLEAN and at most once per epoch.
    function invariant_juniorPremiumRules() public view {
        assertFalse(handler.juniorPaidTwice(), "junior paid twice");
        assertFalse(handler.juniorPaidWhenNotClean(), "junior paid on non-clean epoch");
        M memory m = hook.market(AGENT);
        for (uint32 e = 1; e <= m.epochId; ++e) {
            L memory l = hook.ledger(AGENT, e);
            if (l.outcome != uint8(EpochOutcome.SETTLED_CLEAN) || l.juniorClaimed) {
                assertEq(hook.juniorPremiumClaimable(AGENT, e), 0, "claimable on non-clean/claimed epoch");
            }
        }
    }

    /// Settling epoch N+1 never mutates epoch N's ledger (only its own claim/crystallise flags, tracked by the handler).
    function invariant_settledLedgersImmutable() public view {
        for (uint256 i; i < handler.settledCount(); ++i) {
            uint32 e = handler.settledEpochs(i);
            assertEq(keccak256(abi.encode(hook.ledger(AGENT, e))), handler.settledLedgerHash(e), "settled ledger mutated");
        }
    }
}

/// Pure math properties of the curve and the self-sabotage bound (Theorem 2), fuzzed over all parameters.
contract HazardCurveFuzz is Test {
    function testFuzz_selfSabotageStrictlyNegative(uint256 bond, uint256 senior, uint256 p0, uint256 q1) public pure {
        bond = bound(bond, 100e6, 1_000_000e6);
        senior = bound(senior, 0, 2_000_000e6);
        p0 = bound(p0, 10, 9_000);
        uint256 qCap = HazardCurve.cap(bond, senior);
        q1 = bound(q1, 1, qCap);
        uint256 cost = HazardCurve.cost(p0, 0, q1, qCap);
        // operator redeems q1, paid cost, and loses its whole bond (junior premium + rebate forfeited too)
        int256 net = int256(q1) - int256(cost) - int256(bond);
        assertLt(net, 0, "self-sabotage profitable");
        // closed-form bound: net <= (2/3)(1-p0) Q_cap - B <= 0.9667 B - B
        assertLe(net * 10_000, -int256(bond) * 333, "bound -0.0333 B violated");
    }

    function testFuzz_costIsPathIndependentAndBounded(uint256 bond, uint256 senior, uint256 p0, uint256 a, uint256 b) public pure {
        bond = bound(bond, 100e6, 1_000_000e6);
        senior = bound(senior, 0, 2_000_000e6);
        p0 = bound(p0, 10, 9_000);
        uint256 qCap = HazardCurve.cap(bond, senior);
        a = bound(a, 0, qCap);
        b = bound(b, a, qCap);
        uint256 whole = HazardCurve.cost(p0, 0, b, qCap);
        uint256 split = HazardCurve.cost(p0, 0, a, qCap) + HazardCurve.cost(p0, a, b, qCap);
        assertApproxEqAbs(split, whole, 2, "path dependent beyond rounding");
        assertGe(HazardCurve.cost(p0, a, b, qCap) + 1, (p0 * (b - a)) / 10_000, "below baseline");
        assertLe(HazardCurve.cost(p0, a, b, qCap), b - a + 1, "above 1:1 payout");
        uint256 s = HazardCurve.spreadBps(p0, b, qCap);
        assertGe(s, p0);
        assertLe(s, 10_000);
    }
}
