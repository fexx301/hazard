// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {BalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {BeforeSwapDelta, toBeforeSwapDelta} from "v4-core/types/BeforeSwapDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/types/PoolOperation.sol";

import {HazardCurve} from "./HazardCurve.sol";
import {HazardSettlementReceiver} from "./HazardSettlementReceiver.sol";
import {BreachToken} from "./Tokens.sol";
import {HazardCoverRouter} from "./HazardCoverRouter.sol";
import {PoolStatus, EpochOutcome, BreachType, EpochSettlementMessage} from "../interfaces/HazardTypes.sol";

/// @title HazardHook — Uniswap v4 hook running per-agent credit default swap markets (Sepolia)
/// @notice One hzUSD/BREACH v4 pool. Buying cover is an exact-output swap hzUSD -> BREACH that the hook prices on
///         the bounded cubic credit-spread curve in beforeSwap and settles itself via beforeSwapReturnDelta (no AMM
///         liquidity is used). Each agent's market lives in hook storage. Epoch verdicts arrive from Hedera over CCIP.
contract HazardHook is IHooks, HazardSettlementReceiver, EIP712, Ownable {
    using SafeERC20 for IERC20;

    // ------------------------------------------------------------------ refusal codes (spec §2.2)
    error POST_BREACH_SNIPE_REFUSED();
    error POOL_IN_WATCH_LOCK();
    error COVER_CAP_EXCEEDED();
    error STALE_WATCH_ATTESTATION();
    error EPOCH_NOT_SETTLED_CLEAN();
    error JUNIOR_PREMIUM_ALREADY_CLAIMED();

    error NotPoolManager();
    error OnlyHazardRouting();
    error NativeLiquidityDisabled();
    error MarketExists();
    error UnknownMarket();
    error MarketClosed();
    error MaxCostExceeded(uint256 cost, uint256 maxCost);
    error WrongEpoch(uint32 got, uint32 expected);
    error NotOperator();
    error NotLotHolder();
    error AlreadyRedeemed();
    error ZeroAmount();
    error PoolNotInitialized();
    error UnhookedNotImplemented();
    error EpochNotBreached();
    error InvalidBreachType();
    error SELLBACK_EXCEEDS_PREMIUMS();
    error MinRefundNotMet(uint256 refund, uint256 minRefund);
    error SELLBACK_TOO_SOON();

    struct AgentMarket {
        address operator;
        bytes32 ensNode;
        bytes32 slaSpecHash;
        uint32 epochId;
        uint64 epochEndTs;
        uint64 epochDurationSec;
        uint16 baselineSpreadBps;
        PoolStatus status;
        uint64 watchBreachHcsTs; // earliest known breach time; anti-snipe watermark
        BreachType breachType;
        bytes32 breachProofDigest;
        uint256 juniorBond;
        uint256 seniorLiquidity; // hzUSD value owned by senior LPs (principal + crystallised yield)
        uint256 seniorShares;
        uint256 seniorRebates; // CCIP-BnM owned by senior LPs
        uint256 breachOI; // open BREACH shares in the current epoch
        uint256 payoutReserve; // hzUSD set aside for breach redemptions
    }

    struct EpochLedger {
        EpochOutcome outcome;
        uint256 seniorPremiumsAccrued;
        uint256 juniorPremiumsAccrued;
        bool juniorClaimed;
        bool seniorCrystallised;
    }

    struct BreachLot {
        bytes32 agentId;
        uint32 epochId;
        address holder;
        uint256 shares;
        uint64 acquiredTs;
        bool redeemed;
    }

    bytes32 private constant WATCH_TYPEHASH = keccak256(
        "WatchAttestation(bytes32 agentId,uint32 epochId,uint64 hcsConsensusTs,uint8 breachType,bytes32 proofDigest)"
    );
    uint64 public constant MAX_WATCH_AGE = 1 hours;
    uint256 private constant SENIOR_PREMIUM_BPS = 9_500;
    uint256 private constant SELLBACK_KEEP_BPS = 9_500; // v3: 5% of each sell-back refund stays in the pot for underwriters
    uint64 public constant SELLBACK_MIN_HOLD = 10 minutes; // v3: a push cannot be reverted in the same breath

    IPoolManager public immutable poolManager;
    IERC20 public immutable collateral; // hzUSD
    BreachToken public immutable breach;
    HazardCoverRouter public immutable coverRouter;

    PoolKey public poolKey;
    bool public poolInitialized;
    address public watchAttester;

    mapping(bytes32 agentId => AgentMarket) public markets;
    mapping(bytes32 agentId => mapping(uint32 epochId => EpochLedger)) public epochLedgers;
    mapping(bytes32 agentId => mapping(address lp => uint256)) public seniorSharesOf;
    BreachLot[] public lots;

    event MarketRegistered(bytes32 indexed agentId, address indexed operator, bytes32 ensNode, uint16 baselineSpreadBps, uint256 juniorBond);
    event SeniorDeposited(bytes32 indexed agentId, address indexed lp, uint256 amount, uint256 shares);
    event SeniorWithdrawn(bytes32 indexed agentId, address indexed lp, uint256 shares, uint256 amount, uint256 rebate);
    event BreachCoverBought(
        uint256 indexed lotId, bytes32 indexed agentId, address indexed buyer, uint256 shares, uint256 cost, uint64 acquiredTs, uint256 newSpreadBps
    );
    event CoverSoldBack(uint256 indexed lotId, bytes32 indexed agentId, address indexed seller, uint256 shares, uint256 refund, uint256 newSpreadBps);
    event WatchFrozen(bytes32 indexed agentId, uint64 hcsConsensusTs, BreachType breachType, bytes32 proofDigest);
    event EpochSettledCCIP(
        bytes32 indexed agentId, uint32 indexed epochId, bool breached, uint256 juniorSlashed, uint256 seniorLoss, uint256 ccipRebateReceived, bytes32 ccipMessageId
    );
    event BreachRedeemed(uint256 indexed lotId, address indexed holder, uint256 payout);
    event RefusedLotReleased(uint256 indexed lotId, uint256 shares);
    event JuniorPremiumClaimed(bytes32 indexed agentId, uint32 indexed epochId, address operator, uint256 amount);
    event SeniorYieldCrystallised(bytes32 indexed agentId, uint32 indexed epochId, uint256 amount);

    /// @param owner_ explicit, because under CREATE2 the deployer factory would otherwise be msg.sender
    constructor(
        IPoolManager poolManager_,
        IERC20 collateral_,
        address ccipRouter_,
        uint64 hederaSelector_,
        address sepoliaBnM_,
        address owner_
    )
        HazardSettlementReceiver(ccipRouter_, hederaSelector_, sepoliaBnM_)
        EIP712("HazardHook", "1")
        Ownable(owner_)
    {
        poolManager = poolManager_;
        collateral = collateral_;
        breach = new BreachToken();
        coverRouter = new HazardCoverRouter(poolManager_);
        watchAttester = owner_;
        Hooks.validateHookPermissions(IHooks(address(this)), getHookPermissions());
    }

    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    function getHookPermissions() public pure returns (Hooks.Permissions memory p) {
        p.beforeAddLiquidity = true; // native v4 liquidity is disabled: underwriting goes through depositSeniorLiquidity
        p.beforeSwap = true;
        p.beforeSwapReturnDelta = true;
    }

    // ================================================================== admin

    function initializePool() external onlyOwner {
        (Currency c0, Currency c1) = address(collateral) < address(breach)
            ? (Currency.wrap(address(collateral)), Currency.wrap(address(breach)))
            : (Currency.wrap(address(breach)), Currency.wrap(address(collateral)));
        poolKey = PoolKey({currency0: c0, currency1: c1, fee: 0, tickSpacing: 60, hooks: IHooks(address(this))});
        poolManager.initialize(poolKey, TickMath.getSqrtPriceAtTick(0));
        poolInitialized = true;
    }

    function setHederaController(address controller) external onlyOwner {
        _setHederaController(controller);
    }

    function setWatchAttester(address attester) external onlyOwner {
        watchAttester = attester;
    }

    // ================================================================== market setup & underwriting

    function registerMarket(
        bytes32 agentId,
        bytes32 ensNode,
        bytes32 slaSpecHash,
        uint16 baselineSpreadBps,
        uint64 epochDurationSec,
        uint256 juniorBondAmount
    ) external {
        AgentMarket storage m = markets[agentId];
        if (m.operator != address(0)) revert MarketExists();
        require(baselineSpreadBps >= 10 && baselineSpreadBps <= 9_000 && juniorBondAmount >= 100e6, "bad params"); // v3: $100 minimum bond
        collateral.safeTransferFrom(msg.sender, address(this), juniorBondAmount);
        m.operator = msg.sender;
        m.ensNode = ensNode;
        m.slaSpecHash = slaSpecHash;
        m.epochId = 1;
        m.epochDurationSec = epochDurationSec;
        m.epochEndTs = uint64(block.timestamp) + epochDurationSec;
        m.baselineSpreadBps = baselineSpreadBps;
        m.status = PoolStatus.INSURED;
        m.juniorBond = juniorBondAmount;
        emit MarketRegistered(agentId, msg.sender, ensNode, baselineSpreadBps, juniorBondAmount);
    }

    function depositSeniorLiquidity(bytes32 agentId, uint256 amount) external returns (uint256 shares) {
        AgentMarket storage m = _openMarket(agentId);
        if (m.status == PoolStatus.WATCH) revert POOL_IN_WATCH_LOCK();
        if (amount == 0) revert ZeroAmount();
        collateral.safeTransferFrom(msg.sender, address(this), amount);
        shares = m.seniorShares == 0 ? amount : (amount * m.seniorShares) / m.seniorLiquidity;
        if (shares == 0) revert ZeroAmount(); // v3: a dust deposit cannot mint nothing
        m.seniorShares += shares;
        m.seniorLiquidity += amount;
        seniorSharesOf[agentId][msg.sender] += shares;
        emit SeniorDeposited(agentId, msg.sender, amount, shares);
    }

    function withdrawSeniorLiquidity(bytes32 agentId, uint256 shares) external returns (uint256 amount, uint256 rebate) {
        AgentMarket storage m = markets[agentId];
        if (m.operator == address(0)) revert UnknownMarket();
        if (m.status == PoolStatus.WATCH) revert POOL_IN_WATCH_LOCK();
        if (shares == 0) revert ZeroAmount();
        seniorSharesOf[agentId][msg.sender] -= shares;
        amount = (shares * m.seniorLiquidity) / m.seniorShares;
        rebate = (shares * m.seniorRebates) / m.seniorShares;
        m.seniorShares -= shares;
        m.seniorLiquidity -= amount;
        m.seniorRebates -= rebate;
        // capital backing open cover cannot leave (keeps OI <= Q_cap <= B + L)
        if (m.status == PoolStatus.INSURED && m.breachOI > HazardCurve.cap(m.juniorBond, m.seniorLiquidity)) {
            revert COVER_CAP_EXCEEDED();
        }
        collateral.safeTransfer(msg.sender, amount);
        if (rebate > 0) IERC20(rebateToken).safeTransfer(msg.sender, rebate);
        emit SeniorWithdrawn(agentId, msg.sender, shares, amount, rebate);
    }

    // ================================================================== pricing views

    function quoteBreachBuy(bytes32 agentId, uint256 shares)
        public
        view
        returns (uint256 cost, uint16 marginalSpreadBps, uint16 effectiveRateBps, uint16 postTradeSpreadBps)
    {
        AgentMarket storage m = markets[agentId];
        if (m.operator == address(0)) revert UnknownMarket();
        if (shares == 0) revert ZeroAmount();
        uint256 qCap = HazardCurve.cap(m.juniorBond, m.seniorLiquidity);
        uint256 q1 = m.breachOI + shares;
        if (q1 > qCap) revert COVER_CAP_EXCEEDED();
        cost = HazardCurve.cost(m.baselineSpreadBps, m.breachOI, q1, qCap);
        marginalSpreadBps = uint16(HazardCurve.spreadBps(m.baselineSpreadBps, m.breachOI, qCap));
        effectiveRateBps = uint16((cost * 10_000) / shares);
        postTradeSpreadBps = uint16(HazardCurve.spreadBps(m.baselineSpreadBps, q1, qCap));
    }

    function currentSpreadBps(bytes32 agentId) external view returns (uint16) {
        AgentMarket storage m = markets[agentId];
        if (m.operator == address(0)) revert UnknownMarket();
        if (m.status == PoolStatus.BREACHED) return 10_000;
        return uint16(HazardCurve.spreadBps(m.baselineSpreadBps, m.breachOI, HazardCurve.cap(m.juniorBond, m.seniorLiquidity)));
    }

    function availableCover(bytes32 agentId) external view returns (uint256) {
        AgentMarket storage m = markets[agentId];
        if (m.status != PoolStatus.INSURED) return 0;
        uint256 qCap = HazardCurve.cap(m.juniorBond, m.seniorLiquidity);
        return qCap > m.breachOI ? qCap - m.breachOI : 0;
    }

    function lotCount() external view returns (uint256) {
        return lots.length;
    }

    // ================================================================== buying cover (routes through the v4 pool)

    /// @notice Buy `shares` BREACH cover for the agent's current epoch. Pays hzUSD; the lot records buyer and time.
    ///         Routed as an exact-output swap through the v4 pool by HazardCoverRouter.
    function buyBreachCover(bytes32 agentId, uint256 shares, uint256 maxCost) external returns (uint256 lotId) {
        if (!poolInitialized) revert PoolNotInitialized();
        (uint256 cost,,,) = quoteBreachBuy(agentId, shares);
        if (cost > maxCost) revert MaxCostExceeded(cost, maxCost);
        collateral.safeTransferFrom(msg.sender, address(coverRouter), cost);
        coverRouter.route(poolKey, address(collateral), address(breach), agentId, msg.sender, shares, cost);
        lotId = lots.length - 1; // recorded inside beforeSwap
    }

    function beforeSwap(address sender, PoolKey calldata, SwapParams calldata params, bytes calldata hookData)
        external
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        // all flow must come through buyBreachCover / sellBackCover so every BREACH unit has a timestamped lot
        if (sender != address(coverRouter)) revert OnlyHazardRouting();
        if (params.amountSpecified < 0) return _sellBack(params, hookData); // exact input BREACH: a sell-back
        (bytes32 agentId, address buyer, uint256 expectedCost) = abi.decode(hookData, (bytes32, address, uint256));
        AgentMarket storage m = _openMarket(agentId);
        if (m.status != PoolStatus.INSURED) revert POOL_IN_WATCH_LOCK(); // no new cover once a breach is in flight

        uint256 shares = uint256(params.amountSpecified);
        uint256 qCap = HazardCurve.cap(m.juniorBond, m.seniorLiquidity);
        uint256 q1 = m.breachOI + shares;
        if (q1 > qCap) revert COVER_CAP_EXCEEDED();
        uint256 cost = HazardCurve.cost(m.baselineSpreadBps, m.breachOI, q1, qCap);
        require(cost == expectedCost, "price moved");
        m.breachOI = q1;

        uint256 senior = (cost * SENIOR_PREMIUM_BPS) / 10_000;
        EpochLedger storage ledger = epochLedgers[agentId][m.epochId];
        ledger.seniorPremiumsAccrued += senior;
        ledger.juniorPremiumsAccrued += cost - senior;

        uint64 ts = uint64(block.timestamp);
        lots.push(BreachLot(agentId, m.epochId, buyer, shares, ts, false));
        emit BreachCoverBought(lots.length - 1, agentId, buyer, shares, cost, ts, HazardCurve.spreadBps(m.baselineSpreadBps, q1, qCap));

        // hook takes the premium and supplies the BREACH units: the AMM curve is bypassed entirely
        poolManager.take(Currency.wrap(address(collateral)), address(this), cost);
        Currency claim = Currency.wrap(address(breach));
        poolManager.sync(claim);
        breach.mint(address(poolManager), shares);
        poolManager.settle();

        // exact output: specified = BREACH (hook pays -shares), unspecified = hzUSD (hook is owed +cost)
        return (IHooks.beforeSwap.selector, toBeforeSwapDelta(-int128(int256(shares)), int128(int256(cost))), 0);
    }

    // ================================================================== selling cover back (routes through the v4 pool)

    /// @notice What selling `shares` of lot `lotId` back to the pool refunds now, and the odds after. The refund is the
    ///         curve's integral over the shares removed (rounded down), paid from this week's premium pot: never from
    ///         the bond or underwriters' capital, so a refund larger than the pot is refused.
    function quoteSellBack(uint256 lotId, uint256 shares) public view returns (uint256 refund, uint16 postTradeSpreadBps) {
        BreachLot storage lot = lots[lotId];
        AgentMarket storage m = markets[lot.agentId];
        if (m.status != PoolStatus.INSURED) revert POOL_IN_WATCH_LOCK(); // no exits once a breach is in flight
        if (lot.epochId != m.epochId) revert WrongEpoch(lot.epochId, m.epochId);
        if (lot.redeemed) revert AlreadyRedeemed();
        if (shares == 0 || shares > lot.shares) revert ZeroAmount();
        if (block.timestamp < lot.acquiredTs + SELLBACK_MIN_HOLD) revert SELLBACK_TOO_SOON();
        uint256 qCap = HazardCurve.cap(m.juniorBond, m.seniorLiquidity);
        refund = (HazardCurve.refund(m.baselineSpreadBps, m.breachOI - shares, m.breachOI, qCap) * SELLBACK_KEEP_BPS) / 10_000;
        EpochLedger storage l = epochLedgers[lot.agentId][m.epochId];
        if (refund > l.seniorPremiumsAccrued + l.juniorPremiumsAccrued) revert SELLBACK_EXCEEDS_PREMIUMS();
        postTradeSpreadBps = uint16(HazardCurve.spreadBps(m.baselineSpreadBps, m.breachOI - shares, qCap));
    }

    /// @notice Sell `shares` of your lot back to the pool for hzUSD, lowering the odds. Routed as an exact-input
    ///         BREACH -> hzUSD swap through the v4 pool by HazardCoverRouter.
    function sellBackCover(uint256 lotId, uint256 shares, uint256 minRefund) external returns (uint256 refund) {
        BreachLot storage lot = lots[lotId];
        if (lot.holder != msg.sender) revert NotLotHolder();
        (refund,) = quoteSellBack(lotId, shares);
        if (refund < minRefund) revert MinRefundNotMet(refund, minRefund);
        IERC20(address(breach)).safeTransfer(address(coverRouter), shares);
        coverRouter.routeSell(poolKey, address(collateral), address(breach), lot.agentId, msg.sender, shares, refund, lotId);
    }

    function _sellBack(SwapParams calldata params, bytes calldata hookData) internal returns (bytes4, BeforeSwapDelta, uint24) {
        (bytes32 agentId, address seller, uint256 expectedRefund, uint256 lotId) = abi.decode(hookData, (bytes32, address, uint256, uint256));
        uint256 shares = uint256(-params.amountSpecified);
        BreachLot storage lot = lots[lotId];
        if (lot.holder != seller || lot.agentId != agentId) revert NotLotHolder();
        (uint256 refund, uint16 newSpread) = quoteSellBack(lotId, shares); // re-checks status, week, size and the pot
        require(refund == expectedRefund, "price moved");
        AgentMarket storage m = markets[agentId];
        m.breachOI -= shares;
        lot.shares -= shares;
        if (refund > 0) {
            // debit the pot pro rata (95/5 as it was paid); junior clamped so neither bucket can underflow on rounding
            EpochLedger storage ledger = epochLedgers[agentId][m.epochId];
            uint256 s = ledger.seniorPremiumsAccrued;
            uint256 junior = refund - (refund * s) / (s + ledger.juniorPremiumsAccrued);
            if (junior > ledger.juniorPremiumsAccrued) junior = ledger.juniorPremiumsAccrued;
            ledger.juniorPremiumsAccrued -= junior;
            ledger.seniorPremiumsAccrued = s - (refund - junior);
        }
        emit CoverSoldBack(lotId, agentId, seller, shares, refund, newSpread);

        // hook takes the BREACH units back and burns them, and pays the refund: the AMM curve is bypassed entirely
        poolManager.take(Currency.wrap(address(breach)), address(this), shares);
        breach.burn(address(this), shares);
        Currency c = Currency.wrap(address(collateral));
        poolManager.sync(c);
        collateral.safeTransfer(address(poolManager), refund);
        poolManager.settle();

        // exact input: specified = BREACH (hook takes +shares), unspecified = hzUSD (hook pays -refund)
        return (IHooks.beforeSwap.selector, toBeforeSwapDelta(int128(int256(shares)), -int128(int256(refund))), 0);
    }

    // ================================================================== breach lifecycle

    /// @notice Fast lane: a signed attestation of an HCS-anchored, verified breach freezes the market within
    ///         seconds, before the CCIP verdict lands. Blocks new cover, LP exits and junior claims.
    function freezeWatch(
        bytes32 agentId,
        uint32 epochId,
        uint64 hcsConsensusTs,
        BreachType breachType,
        bytes32 proofDigest,
        bytes calldata signature
    ) external {
        AgentMarket storage m = _openMarket(agentId);
        if (epochId != m.epochId) revert WrongEpoch(epochId, m.epochId);
        if (breachType == BreachType.NONE) revert InvalidBreachType();
        if (hcsConsensusTs > block.timestamp || block.timestamp - hcsConsensusTs > MAX_WATCH_AGE) {
            revert STALE_WATCH_ATTESTATION();
        }
        bytes32 digest = _hashTypedDataV4(
            keccak256(abi.encode(WATCH_TYPEHASH, agentId, epochId, hcsConsensusTs, uint8(breachType), proofDigest))
        );
        require(ECDSA.recover(digest, signature) == watchAttester, "bad attestation");

        m.status = PoolStatus.WATCH;
        if (m.watchBreachHcsTs == 0 || hcsConsensusTs < m.watchBreachHcsTs) {
            m.watchBreachHcsTs = hcsConsensusTs;
            m.breachType = breachType;
            m.breachProofDigest = proofDigest;
        }
        epochLedgers[agentId][epochId].outcome = EpochOutcome.PENDING_SETTLEMENT;
        emit WatchFrozen(agentId, hcsConsensusTs, breachType, proofDigest);
    }

    /// @dev Canonical settlement from the Hedera HazardEpochController via CCIP.
    function _onEpochSettled(EpochSettlementMessage memory s, bytes32 messageId) internal override {
        AgentMarket storage m = _openMarket(s.agentId);
        if (s.epochId != m.epochId) revert WrongEpoch(s.epochId, m.epochId);
        EpochLedger storage ledger = epochLedgers[s.agentId][s.epochId];
        m.seniorRebates += s.rebateAmountDispatched; // rebate always belongs to senior LPs

        uint256 juniorSlashed;
        uint256 seniorLoss;
        if (s.breached) {
            ledger.outcome = EpochOutcome.SETTLED_BREACHED;
            m.status = PoolStatus.BREACHED;
            if (m.watchBreachHcsTs == 0 || s.hcsConsensusTs < m.watchBreachHcsTs) {
                m.watchBreachHcsTs = s.hcsConsensusTs;
                m.breachType = BreachType(s.breachType);
                m.breachProofDigest = s.breachProofDigest;
            }
            // Tier 1: the whole junior bond is slashed. Tier 2: senior covers any remaining open interest.
            uint256 liability = m.breachOI;
            juniorSlashed = m.juniorBond;
            uint256 fromJunior = liability < juniorSlashed ? liability : juniorSlashed;
            seniorLoss = liability - fromJunior; // <= seniorLiquidity because OI <= Q_cap <= B + L
            m.payoutReserve += liability;
            m.seniorLiquidity = m.seniorLiquidity - seniorLoss + (juniorSlashed - fromJunior)
                + ledger.seniorPremiumsAccrued + ledger.juniorPremiumsAccrued; // operator forfeits its 5% too
            m.juniorBond = 0;
            ledger.seniorCrystallised = true;
            ledger.juniorClaimed = true; // nothing left for the operator
        } else {
            ledger.outcome = EpochOutcome.SETTLED_CLEAN;
            // v3: the 95% senior premium joins the pool at settlement, so no later deposit can share it (finding #2)
            m.seniorLiquidity += ledger.seniorPremiumsAccrued;
            ledger.seniorCrystallised = true;
            // a clean verdict clears any provisional WATCH; open epoch N+1 with fresh open interest
            m.status = PoolStatus.INSURED;
            m.watchBreachHcsTs = 0;
            m.breachType = BreachType.NONE;
            m.breachProofDigest = bytes32(0);
            if (m.breachOI > 0) breach.burn(address(this), m.breachOI);
            m.breachOI = 0;
            m.epochId += 1;
            m.epochEndTs = uint64(block.timestamp) + m.epochDurationSec;
        }
        emit EpochSettledCCIP(s.agentId, s.epochId, s.breached, juniorSlashed, seniorLoss, s.rebateAmountDispatched, messageId);
    }

    function redeemBreachLot(uint256 lotId) external returns (uint256 payout) {
        BreachLot storage lot = lots[lotId];
        if (lot.holder != msg.sender) revert NotLotHolder();
        if (lot.redeemed) revert AlreadyRedeemed();
        AgentMarket storage m = markets[lot.agentId];
        if (epochLedgers[lot.agentId][lot.epochId].outcome != EpochOutcome.SETTLED_BREACHED) revert EpochNotBreached();
        if (lot.acquiredTs >= m.watchBreachHcsTs) revert POST_BREACH_SNIPE_REFUSED();
        lot.redeemed = true;
        payout = lot.shares;
        m.payoutReserve -= payout;
        breach.burn(address(this), payout);
        collateral.safeTransfer(msg.sender, payout);
        emit BreachRedeemed(lotId, msg.sender, payout);
    }

    /// @notice Lots bought at/after the breach time can never redeem; return their reserve to senior LPs.
    function releaseRefusedLot(uint256 lotId) external {
        BreachLot storage lot = lots[lotId];
        AgentMarket storage m = markets[lot.agentId];
        if (lot.redeemed) revert AlreadyRedeemed();
        if (epochLedgers[lot.agentId][lot.epochId].outcome != EpochOutcome.SETTLED_BREACHED) revert EpochNotBreached();
        require(lot.acquiredTs >= m.watchBreachHcsTs, "lot is redeemable");
        lot.redeemed = true;
        m.payoutReserve -= lot.shares;
        m.seniorLiquidity += lot.shares;
        breach.burn(address(this), lot.shares);
        emit RefusedLotReleased(lotId, lot.shares);
    }

    // ================================================================== clean-epoch yield


    function juniorPremiumClaimable(bytes32 agentId, uint32 epochId) public view returns (uint256) {
        EpochLedger storage ledger = epochLedgers[agentId][epochId];
        if (ledger.outcome != EpochOutcome.SETTLED_CLEAN || ledger.juniorClaimed) return 0;
        return ledger.juniorPremiumsAccrued;
    }

    function claimJuniorPremium(bytes32 agentId, uint32 epochId) external returns (uint256 amount) {
        AgentMarket storage m = markets[agentId];
        if (msg.sender != m.operator) revert NotOperator();
        EpochLedger storage ledger = epochLedgers[agentId][epochId];
        if (ledger.juniorClaimed) revert JUNIOR_PREMIUM_ALREADY_CLAIMED();
        if (m.status == PoolStatus.WATCH) revert POOL_IN_WATCH_LOCK();
        if (ledger.outcome != EpochOutcome.SETTLED_CLEAN) revert EPOCH_NOT_SETTLED_CLEAN();
        ledger.juniorClaimed = true;
        amount = ledger.juniorPremiumsAccrued;
        collateral.safeTransfer(msg.sender, amount);
        emit JuniorPremiumClaimed(agentId, epochId, msg.sender, amount);
    }

    // ================================================================== internals & unused hooks

    function _openMarket(bytes32 agentId) internal view returns (AgentMarket storage m) {
        m = markets[agentId];
        if (m.operator == address(0)) revert UnknownMarket();
        if (m.status == PoolStatus.BREACHED) revert MarketClosed();
    }

    function beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        view
        onlyPoolManager
        returns (bytes4)
    {
        revert NativeLiquidityDisabled();
    }

    function beforeInitialize(address, PoolKey calldata, uint160) external pure returns (bytes4) {
        revert UnhookedNotImplemented();
    }

    function afterInitialize(address, PoolKey calldata, uint160, int24) external pure returns (bytes4) {
        revert UnhookedNotImplemented();
    }

    function afterAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, BalanceDelta, BalanceDelta, bytes calldata)
        external
        pure
        returns (bytes4, BalanceDelta)
    {
        revert UnhookedNotImplemented();
    }

    function beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert UnhookedNotImplemented();
    }

    function afterRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, BalanceDelta, BalanceDelta, bytes calldata)
        external
        pure
        returns (bytes4, BalanceDelta)
    {
        revert UnhookedNotImplemented();
    }

    function afterSwap(address, PoolKey calldata, SwapParams calldata, BalanceDelta, bytes calldata)
        external
        pure
        returns (bytes4, int128)
    {
        revert UnhookedNotImplemented();
    }

    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        revert UnhookedNotImplemented();
    }

    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        revert UnhookedNotImplemented();
    }
}
