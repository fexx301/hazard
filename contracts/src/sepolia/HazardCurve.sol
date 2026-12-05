// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title HazardCurve — bounded binary credit-spread curve (spec §1.2), closed form, no exp/ln.
///   p(q)          = p0 + (1 - p0) (q / Q)^2                         marginal BREACH price, in [p0, 1]
///   Cost(q0->q1)  = p0 (q1 - q0) + (1 - p0) (q1^3 - q0^3) / (3 Q^2)  exact integral of p
///   Q             = min(B + L, floor(1.45 B))
/// Amounts are token base units (hzUSD, 6 decimals); 1 BREACH share pays 1 hzUSD unit on breach.
library HazardCurve {
    uint256 internal constant WAD = 1e18;
    uint256 internal constant BPS = 10_000;

    function cap(uint256 juniorBond, uint256 seniorLiquidity) internal pure returns (uint256) {
        return Math.min(juniorBond + seniorLiquidity, (juniorBond * 145) / 100);
    }

    /// Cost rounded UP so the pool never undercharges.
    function cost(uint256 p0Bps, uint256 q0, uint256 q1, uint256 qCap) internal pure returns (uint256) {
        require(q0 <= q1 && q1 <= qCap && qCap > 0, "curve: range");
        uint256 dq = q1 - q0;
        uint256 linear = Math.mulDiv(p0Bps, dq, BPS, Math.Rounding.Ceil);
        uint256 cubeDiff = q1 * q1 * q1 - q0 * q0 * q0; // q <= ~1e15 in practice; cube fits easily in 256 bits
        uint256 convex = Math.mulDiv((BPS - p0Bps) * cubeDiff, 1, 3 * BPS * qCap * qCap, Math.Rounding.Ceil);
        return linear + convex;
    }

    /// Refund for selling cover back from q0 down to q1: the same integral, rounded DOWN so the pool never overpays.
    function refund(uint256 p0Bps, uint256 q1, uint256 q0, uint256 qCap) internal pure returns (uint256) {
        require(q1 <= q0 && q0 <= qCap && qCap > 0, "curve: range");
        uint256 linear = Math.mulDiv(p0Bps, q0 - q1, BPS);
        uint256 convex = Math.mulDiv((BPS - p0Bps) * (q0 * q0 * q0 - q1 * q1 * q1), 1, 3 * BPS * qCap * qCap);
        return linear + convex;
    }

    /// floor(p(q) * 10_000)
    function spreadBps(uint256 p0Bps, uint256 q, uint256 qCap) internal pure returns (uint256) {
        if (qCap == 0) return BPS;
        return p0Bps + Math.mulDiv(BPS - p0Bps, q * q, qCap * qCap);
    }
}
