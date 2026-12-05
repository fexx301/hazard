// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Claims} from "reclaim/lib/Claims.sol";

import {BreachType} from "../interfaces/HazardTypes.sol";

interface IBreachSink {
    function recordVerifiedBreach(
        bytes32 agentId,
        uint32 epochId,
        BreachType breachType,
        uint64 hcsConsensusTs,
        bytes32 hcsTxHash,
        bytes32 proofDigest
    ) external;
}

/// @title HazardBreachVerifier
/// @notice Verifies Reclaim zkTLS proofs of operator-controlled breaches and forwards them to the epoch controller.
///         Uses Reclaim's Claims library (identifier = hash(claimInfo); EIP-191 witness signatures) pinned to the
///         attestor keys we verified, instead of the upgradeable Semaphore-based Reclaim.sol wrapper.
///
///   STALE_DATA_200        proof of a paid 200 OK whose extracted `quoteTs` lags the notary time by > maxStalenessSec
///   SCHEMA_VIOLATION_200  proof of a paid 200 OK whose extracted `schema` differs from the pinned schema id
///   TERM_DRIFT_TX         proof of the Hedera Mirror Node record of the x402 payment showing payee/amount drift
///
/// Latency and 5xx have no breach code: they are warnings only and can never pay out.
/// The breach time used for anti-snipe is the attestor-signed notary time, so no filer can move it.
contract HazardBreachVerifier is Ownable {
    error UNGRIEFABLE_TRIGGER_REJECTED();
    error UntrustedWitness(address signer);
    error NoSignatures();
    error DuplicateWitness();
    error IdentifierMismatch();
    error ProofAlreadyUsed(bytes32 identifier);
    error UnknownSla();
    error WrongEndpoint();
    error NotABreach();
    error MissingField(string key);
    error HcsBeforeProof(uint64 hcsTs, uint64 notaryTs);
    error WrongExtraction();

    struct Sla {
        bytes32 urlHash; // keccak256 of the exact paid endpoint URL proven by zkFetch
        bytes32 schemaIdHash; // keccak256 of the pinned schema id string
        bytes32 payeeHash; // keccak256 of the pinned Hedera payee account id, e.g. "0.0.11654585"
        bytes32 tokenHash; // keccak256 of the pinned payment token id, e.g. "0.0.429274"
        uint256 maxPriceAtomic; // pinned x402 price in token base units
        uint64 maxStalenessSec;
        bool active;
    }

    bytes public constant MIRROR_TX_PREFIX = "https://testnet.mirrornode.hedera.com/api/v1/transactions/";

    IBreachSink public sink;
    mapping(address => bool) public trustedWitness;
    mapping(bytes32 agentId => Sla) public slas;
    mapping(bytes32 identifier => bool) public usedProofs;
    /// v3: keccak256 of the Reclaim providerHash string (url + method + extraction regexes) the protocol pinned for a
    /// supplier. A proof made with any other extraction is refused, so a filer cannot pick which number is quoteTs.
    mapping(bytes32 agentId => bytes32) public providerHashOf;

    event SlaPinned(bytes32 indexed agentId, bytes32 urlHash, uint64 maxStalenessSec, uint256 maxPriceAtomic);
    event BreachVerified(
        bytes32 indexed agentId,
        uint32 indexed epochId,
        BreachType breachType,
        bytes32 proofDigest,
        uint64 notaryTs,
        uint64 hcsConsensusTs,
        bytes32 hcsTxHash
    );

    constructor(address sink_, address witness) Ownable(msg.sender) {
        sink = IBreachSink(sink_);
        trustedWitness[witness] = true;
    }

    function setWitness(address witness, bool trusted) external onlyOwner {
        trustedWitness[witness] = trusted;
    }

    function setSink(address sink_) external onlyOwner {
        sink = IBreachSink(sink_);
    }

    /// @notice SLA terms are pinned by the protocol, never by the operator being insured.
    function pinSla(bytes32 agentId, Sla calldata sla) external onlyOwner {
        slas[agentId] = sla;
        slas[agentId].active = true;
        emit SlaPinned(agentId, sla.urlHash, sla.maxStalenessSec, sla.maxPriceAtomic);
    }

    function pinProvider(bytes32 agentId, string calldata providerHash) external onlyOwner {
        providerHashOf[agentId] = keccak256(bytes(providerHash));
    }

    // ------------------------------------------------------------------ breach filing

    function verifyZkTlsBreach(
        bytes32 agentId,
        uint32 epochId,
        BreachType breachType,
        Claims.ClaimInfo calldata claimInfo,
        Claims.SignedClaim calldata signedClaim,
        uint64 hcsConsensusTs,
        bytes32 hcsTxHash
    ) external returns (bytes32 proofDigest) {
        if (breachType != BreachType.STALE_DATA_200 && breachType != BreachType.SCHEMA_VIOLATION_200) {
            revert UNGRIEFABLE_TRIGGER_REJECTED();
        }
        Sla storage sla = _sla(agentId);
        proofDigest = _verifyClaim(claimInfo, signedClaim);
        if (keccak256(bytes(jsonField(claimInfo.parameters, "url"))) != sla.urlHash) revert WrongEndpoint();
        bytes32 pinned = providerHashOf[agentId];
        if (pinned != 0 && keccak256(bytes(jsonField(claimInfo.context, "providerHash"))) != pinned) revert WrongExtraction();

        uint64 notaryTs = signedClaim.claim.timestampS;
        if (breachType == BreachType.STALE_DATA_200) {
            uint256 quoteTs = parseUint(jsonField(claimInfo.context, "quoteTs"));
            if (notaryTs <= quoteTs || notaryTs - quoteTs <= sla.maxStalenessSec) revert NotABreach();
        } else {
            if (keccak256(bytes(jsonField(claimInfo.context, "schema"))) == sla.schemaIdHash) revert NotABreach();
        }
        _forward(agentId, epochId, breachType, proofDigest, notaryTs, hcsConsensusTs, hcsTxHash);
    }

    /// @notice TERM_DRIFT_TX: zkTLS proof of the Mirror Node record of the paid x402 settlement.
    function verifyHederaTxDrift(
        bytes32 agentId,
        uint32 epochId,
        Claims.ClaimInfo calldata claimInfo,
        Claims.SignedClaim calldata signedClaim,
        uint64 hcsConsensusTs,
        bytes32 hcsTxHash
    ) external returns (bytes32 proofDigest) {
        Sla storage sla = _sla(agentId);
        proofDigest = _verifyClaim(claimInfo, signedClaim);
        if (!_startsWith(bytes(jsonField(claimInfo.parameters, "url")), MIRROR_TX_PREFIX)) revert WrongEndpoint();
        if (keccak256(bytes(jsonField(claimInfo.context, "token"))) != sla.tokenHash) revert NotABreach();

        bool payeeDrift = keccak256(bytes(jsonField(claimInfo.context, "payee"))) != sla.payeeHash;
        bool priceDrift = parseUint(jsonField(claimInfo.context, "amount")) > sla.maxPriceAtomic;
        if (!payeeDrift && !priceDrift) revert NotABreach();
        _forward(agentId, epochId, BreachType.TERM_DRIFT_TX, proofDigest, signedClaim.claim.timestampS, hcsConsensusTs, hcsTxHash);
    }

    // ------------------------------------------------------------------ internals

    function _sla(bytes32 agentId) internal view returns (Sla storage sla) {
        sla = slas[agentId];
        if (!sla.active) revert UnknownSla();
    }

    function _verifyClaim(Claims.ClaimInfo calldata claimInfo, Claims.SignedClaim calldata signedClaim)
        internal
        returns (bytes32 identifier)
    {
        identifier = signedClaim.claim.identifier;
        if (Claims.hashClaimInfo(claimInfo) != identifier) revert IdentifierMismatch();
        if (usedProofs[identifier]) revert ProofAlreadyUsed(identifier);
        if (signedClaim.signatures.length == 0) revert NoSignatures();
        address[] memory signers = Claims.recoverSignersOfSignedClaim(signedClaim);
        for (uint256 i; i < signers.length; ++i) {
            if (!trustedWitness[signers[i]]) revert UntrustedWitness(signers[i]);
            for (uint256 j; j < i; ++j) {
                if (signers[i] == signers[j]) revert DuplicateWitness();
            }
        }
        usedProofs[identifier] = true;
    }

    function _forward(
        bytes32 agentId,
        uint32 epochId,
        BreachType breachType,
        bytes32 proofDigest,
        uint64 notaryTs,
        uint64 hcsConsensusTs,
        bytes32 hcsTxHash
    ) internal {
        // HCS anchoring necessarily happens after the proof exists
        if (hcsConsensusTs != 0 && hcsConsensusTs < notaryTs) revert HcsBeforeProof(hcsConsensusTs, notaryTs);
        emit BreachVerified(agentId, epochId, breachType, proofDigest, notaryTs, hcsConsensusTs, hcsTxHash);
        // anti-snipe watermark = attestor-signed notary time (cannot be shifted by the filer)
        if (address(sink) != address(0)) {
            sink.recordVerifiedBreach(agentId, epochId, breachType, notaryTs, hcsTxHash, proofDigest);
        }
    }

    // ------------------------------------------------------------------ tiny JSON helpers (flat string values only)

    /// Returns the string value of the first `"key":"value"` in `json`. Reverts if absent.
    function jsonField(string calldata json, string memory key) public pure returns (string memory) {
        bytes calldata j = bytes(json);
        bytes memory needle = abi.encodePacked('"', key, '":"');
        uint256 n = needle.length;
        if (j.length < n) revert MissingField(key);
        for (uint256 i; i <= j.length - n; ++i) {
            if (j[i] != needle[0]) continue;
            bool hit = true;
            for (uint256 k = 1; k < n; ++k) {
                if (j[i + k] != needle[k]) {
                    hit = false;
                    break;
                }
            }
            if (!hit) continue;
            uint256 start = i + n;
            uint256 end = start;
            while (end < j.length && j[end] != '"') ++end;
            if (end == j.length) revert MissingField(key);
            return string(j[start:end]);
        }
        revert MissingField(key);
    }

    function parseUint(string memory s) public pure returns (uint256 v) {
        bytes memory b = bytes(s);
        if (b.length == 0) revert NotABreach();
        for (uint256 i; i < b.length; ++i) {
            uint8 c = uint8(b[i]);
            if (c < 48 || c > 57) revert NotABreach();
            v = v * 10 + (c - 48);
        }
    }

    function _startsWith(bytes memory s, bytes memory prefix) internal pure returns (bool) {
        if (s.length < prefix.length) return false;
        for (uint256 i; i < prefix.length; ++i) {
            if (s[i] != prefix[i]) return false;
        }
        return true;
    }
}
