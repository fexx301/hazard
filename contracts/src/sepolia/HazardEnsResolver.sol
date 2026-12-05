// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

import {PoolStatus} from "../interfaces/HazardTypes.sol";

interface IHazardHookView {
    function currentSpreadBps(bytes32 agentId) external view returns (uint16);
    function availableCover(bytes32 agentId) external view returns (uint256);
    function markets(bytes32 agentId)
        external
        view
        returns (
            address operator,
            bytes32 ensNode,
            bytes32 slaSpecHash,
            uint32 epochId,
            uint64 epochEndTs,
            uint64 epochDurationSec,
            uint16 baselineSpreadBps,
            PoolStatus status,
            uint64 watchBreachHcsTs,
            uint8 breachType,
            bytes32 breachProofDigest,
            uint256 juniorBond,
            uint256 seniorLiquidity,
            uint256 seniorShares,
            uint256 seniorRebates,
            uint256 breachOI,
            uint256 payoutReserve
        );
}

/// ENSIP-10 extended resolver interface.
interface IExtendedResolver {
    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory);
}

/// Gateway request shape (same as the ENS offchain-resolver reference).
interface IResolverService {
    function resolve(bytes calldata name, bytes calldata data)
        external
        view
        returns (bytes memory result, uint64 expires, bytes memory sig);
}

/// @title HazardEnsResolver — live credit-risk records for the agent fleet (Sepolia, ENSv2)
/// @notice Resolver set on every <agent>.hazard.eth name. The agentId of a market IS the name's namehash.
///   - agent.risk.spread_bps / coverage_usdc / status: read live from HazardHook on this chain (always fresh;
///     a market that settles BREACHED shows BREACHED with no write).
///   - agent.risk.empirical_fail_bps / last_hcs_seq: off-chain data, served over CCIP-Read (ERC-3668) by the
///     Hazard gateway and verified here against the gateway signer.
///   - every other record (ENSIP-25/26/28/31, agent.sla.*, discovery keys): forwarded to the official ENSv2
///     PermissionedResolver, whose per-key roles stop an operator from editing its own risk/SLA records.
contract HazardEnsResolver is IExtendedResolver, Ownable {
    error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData);
    error InvalidGatewaySignature();
    error GatewayResponseExpired();

    bytes4 private constant TEXT = 0x59d1d43c; // text(bytes32,string)

    IHazardHookView public immutable hook;
    address public immutable backing; // ENSv2 PermissionedResolver proxy
    string public gatewayUrl;
    mapping(address => bool) public gatewaySigners;

    event GatewayUpdated(string url);
    event GatewaySignerSet(address signer, bool trusted);

    constructor(address hook_, address backing_, string memory gatewayUrl_, address gatewaySigner) Ownable(msg.sender) {
        hook = IHazardHookView(hook_);
        backing = backing_;
        gatewayUrl = gatewayUrl_;
        gatewaySigners[gatewaySigner] = true;
    }

    function setGatewayUrl(string calldata url) external onlyOwner {
        gatewayUrl = url;
        emit GatewayUpdated(url);
    }

    function setGatewaySigner(address signer, bool trusted) external onlyOwner {
        gatewaySigners[signer] = trusted;
        emit GatewaySignerSet(signer, trusted);
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == type(IExtendedResolver).interfaceId || id == 0x01ffc9a7;
    }

    // ------------------------------------------------------------------ ENSIP-10

    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory) {
        if (data.length >= 4 && bytes4(data[:4]) == TEXT) { // v3: no out-of-range slice on short calldata (finding #13)
            (bytes32 node, string memory key) = abi.decode(data[4:], (bytes32, string));
            bytes32 k = keccak256(bytes(key));
            if (k == keccak256("agent.risk.spread_bps")) return abi.encode(_spread(node));
            if (k == keccak256("agent.risk.coverage_usdc")) return abi.encode(_coverage(node));
            if (k == keccak256("agent.risk.status")) return abi.encode(_status(node));
            if (k == keccak256("agent.risk.empirical_fail_bps") || k == keccak256("agent.risk.last_hcs_seq")) {
                bytes memory callData = abi.encodeCall(IResolverService.resolve, (name, data));
                string[] memory urls = new string[](1);
                urls[0] = gatewayUrl;
                revert OffchainLookup(address(this), urls, callData, this.resolveWithProof.selector, callData);
            }
        }
        (bool ok, bytes memory ret) = backing.staticcall(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
        return ret;
    }

    /// @notice CCIP-Read callback: same signature scheme as the ENS offchain-resolver reference gateway.
    function resolveWithProof(bytes calldata response, bytes calldata extraData) external view returns (bytes memory) {
        (bytes memory result, uint64 expires, bytes memory sig) = abi.decode(response, (bytes, uint64, bytes));
        if (expires < block.timestamp) revert GatewayResponseExpired();
        bytes32 digest = keccak256(
            abi.encodePacked(hex"1900", address(this), expires, keccak256(extraData), keccak256(result))
        );
        if (!gatewaySigners[ECDSA.recover(digest, sig)]) revert InvalidGatewaySignature();
        return result;
    }

    // ------------------------------------------------------------------ live hook reads

    function _known(bytes32 node) internal view returns (bool) {
        (address operator,,,,,,,,,,,,,,,,) = hook.markets(node);
        return operator != address(0);
    }

    function _spread(bytes32 node) internal view returns (string memory) {
        if (!_known(node)) return "";
        return Strings.toString(hook.currentSpreadBps(node));
    }

    /// hzUSD (6 decimals) as "6500.00"
    function _coverage(bytes32 node) internal view returns (string memory) {
        if (!_known(node)) return "";
        uint256 cents = hook.availableCover(node) / 1e4;
        uint256 c = cents % 100;
        return string.concat(Strings.toString(cents / 100), ".", c < 10 ? "0" : "", Strings.toString(c));
    }

    function _status(bytes32 node) internal view returns (string memory) {
        (address operator,,,,,,, PoolStatus status,,,,,,,,,) = hook.markets(node);
        if (operator == address(0)) return "";
        if (status == PoolStatus.WATCH) return "WATCH";
        if (status == PoolStatus.BREACHED) return "BREACHED";
        return "INSURED";
    }
}
