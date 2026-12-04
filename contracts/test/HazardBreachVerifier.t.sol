// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Claims} from "reclaim/lib/Claims.sol";
import {StringUtils} from "reclaim/lib/StringUtils.sol";

import {HazardBreachVerifier, IBreachSink} from "../src/hedera/HazardBreachVerifier.sol";
import {BreachType} from "../src/interfaces/HazardTypes.sol";

contract RecordingSink is IBreachSink {
    uint256 public calls;
    uint64 public lastTs;
    BreachType public lastType;

    function recordVerifiedBreach(bytes32, uint32, BreachType t, uint64 ts, bytes32, bytes32) external {
        calls++;
        lastTs = ts;
        lastType = t;
    }
}

contract HazardBreachVerifierTest is Test {
    bytes32 constant AGENT = keccak256("price-oracle.hazard.eth");
    string constant URL = "https://oracle.hazard.example/v1/quote?pair=HBAR-SAUCE";
    uint256 witnessKey = 0xBEEF;
    uint256 rogueKey = 0xBAD;
    RecordingSink sink;
    HazardBreachVerifier v;

    function setUp() public {
        vm.warp(1_800_000_000);
        sink = new RecordingSink();
        v = new HazardBreachVerifier(address(sink), vm.addr(witnessKey));
        v.pinSla(
            AGENT,
            HazardBreachVerifier.Sla({
                urlHash: keccak256(bytes(URL)),
                schemaIdHash: keccak256("hazard.quote.v1"),
                payeeHash: keccak256("0.0.11654585"),
                tokenHash: keccak256("0.0.429274"),
                maxPriceAtomic: 10_000, // $0.01 in 6-dec USDC
                maxStalenessSec: 60,
                active: false
            })
        );
    }

    function _proof(string memory url, string memory context, uint32 notaryTs, uint256 key)
        internal
        view
        returns (Claims.ClaimInfo memory info, Claims.SignedClaim memory signed)
    {
        info = Claims.ClaimInfo({
            provider: "http",
            parameters: string.concat('{"body":"","method":"GET","responseMatches":[],"url":"', url, '"}'),
            context: context
        });
        Claims.CompleteClaimData memory c = Claims.CompleteClaimData({
            identifier: Claims.hashClaimInfo(info), owner: address(0x1234), timestampS: notaryTs, epoch: 1
        });
        bytes memory ser = abi.encodePacked(
            StringUtils.bytes2str(abi.encodePacked(c.identifier)), "\n", StringUtils.address2str(c.owner), "\n",
            StringUtils.uint2str(c.timestampS), "\n", StringUtils.uint2str(c.epoch)
        );
        bytes32 h = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n", StringUtils.uint2str(ser.length), ser));
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(key, h);
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = abi.encodePacked(r, s, vv);
        signed = Claims.SignedClaim({claim: c, signatures: sigs});
    }

    function _ctx(string memory quoteTs) internal pure returns (string memory) {
        return string.concat('{"extractedParameters":{"quoteTs":"', quoteTs, '","schema":"hazard.quote.v1"},"providerHash":"0x01"}');
    }

    function test_staleQuote_isBreach_watermarkIsNotaryTime() public {
        // quote 40 minutes old at notary time
        (Claims.ClaimInfo memory i, Claims.SignedClaim memory s) = _proof(URL, _ctx("1799997600"), 1_800_000_000, witnessKey);
        v.verifyZkTlsBreach(AGENT, 1, BreachType.STALE_DATA_200, i, s, 1_800_000_007, bytes32("hcs"));
        assertEq(sink.calls(), 1);
        assertEq(sink.lastTs(), 1_800_000_000);
        assertEq(uint8(sink.lastType()), uint8(BreachType.STALE_DATA_200));
    }

    function test_freshQuote_isNotABreach() public {
        (Claims.ClaimInfo memory i, Claims.SignedClaim memory s) = _proof(URL, _ctx("1799999990"), 1_800_000_000, witnessKey);
        vm.expectRevert(HazardBreachVerifier.NotABreach.selector);
        v.verifyZkTlsBreach(AGENT, 1, BreachType.STALE_DATA_200, i, s, 0, 0);
    }

    function test_latencyOr5xxCodesRejected() public {
        (Claims.ClaimInfo memory i, Claims.SignedClaim memory s) = _proof(URL, _ctx("1799997600"), 1_800_000_000, witnessKey);
        vm.expectRevert(HazardBreachVerifier.UNGRIEFABLE_TRIGGER_REJECTED.selector);
        v.verifyZkTlsBreach(AGENT, 1, BreachType.NONE, i, s, 0, 0);
        vm.expectRevert(HazardBreachVerifier.UNGRIEFABLE_TRIGGER_REJECTED.selector);
        v.verifyZkTlsBreach(AGENT, 1, BreachType.TERM_DRIFT_TX, i, s, 0, 0);
    }

    function test_untrustedWitness_wrongEndpoint_replay_tamper() public {
        (Claims.ClaimInfo memory i, Claims.SignedClaim memory s) = _proof(URL, _ctx("1799997600"), 1_800_000_000, rogueKey);
        vm.expectRevert(abi.encodeWithSelector(HazardBreachVerifier.UntrustedWitness.selector, vm.addr(rogueKey)));
        v.verifyZkTlsBreach(AGENT, 1, BreachType.STALE_DATA_200, i, s, 0, 0);

        (i, s) = _proof("https://evil.example/q", _ctx("1799997600"), 1_800_000_000, witnessKey);
        vm.expectRevert(HazardBreachVerifier.WrongEndpoint.selector);
        v.verifyZkTlsBreach(AGENT, 1, BreachType.STALE_DATA_200, i, s, 0, 0);

        (i, s) = _proof(URL, _ctx("1799997600"), 1_800_000_000, witnessKey);
        v.verifyZkTlsBreach(AGENT, 1, BreachType.STALE_DATA_200, i, s, 0, 0);
        vm.expectRevert(abi.encodeWithSelector(HazardBreachVerifier.ProofAlreadyUsed.selector, s.claim.identifier));
        v.verifyZkTlsBreach(AGENT, 1, BreachType.STALE_DATA_200, i, s, 0, 0);

        (i, s) = _proof(URL, _ctx("1799997601"), 1_800_000_000, witnessKey);
        i.context = _ctx("1"); // tamper after signing
        vm.expectRevert(HazardBreachVerifier.IdentifierMismatch.selector);
        v.verifyZkTlsBreach(AGENT, 1, BreachType.STALE_DATA_200, i, s, 0, 0);
    }

    function test_hcsTimestampCannotPrecedeProof() public {
        (Claims.ClaimInfo memory i, Claims.SignedClaim memory s) = _proof(URL, _ctx("1799997600"), 1_800_000_000, witnessKey);
        vm.expectRevert(abi.encodeWithSelector(HazardBreachVerifier.HcsBeforeProof.selector, uint64(1_799_999_000), uint64(1_800_000_000)));
        v.verifyZkTlsBreach(AGENT, 1, BreachType.STALE_DATA_200, i, s, 1_799_999_000, 0);
    }

    function test_schemaViolation() public {
        string memory ctx = '{"extractedParameters":{"quoteTs":"1799999999","schema":"garbage"}}';
        (Claims.ClaimInfo memory i, Claims.SignedClaim memory s) = _proof(URL, ctx, 1_800_000_000, witnessKey);
        v.verifyZkTlsBreach(AGENT, 1, BreachType.SCHEMA_VIOLATION_200, i, s, 0, 0);
        assertEq(uint8(sink.lastType()), uint8(BreachType.SCHEMA_VIOLATION_200));
    }

    function test_termDriftTx_viaMirrorNodeProof() public {
        string memory mirror = "https://testnet.mirrornode.hedera.com/api/v1/transactions/0.0.11654655-1796300000-000000001";
        string memory drift = '{"extractedParameters":{"payee":"0.0.666","amount":"10000","token":"0.0.429274"}}';
        (Claims.ClaimInfo memory i, Claims.SignedClaim memory s) = _proof(mirror, drift, 1_800_000_000, witnessKey);
        v.verifyHederaTxDrift(AGENT, 1, i, s, 0, 0);
        assertEq(uint8(sink.lastType()), uint8(BreachType.TERM_DRIFT_TX));

        string memory honest = '{"extractedParameters":{"payee":"0.0.11654585","amount":"10000","token":"0.0.429274"}}';
        (i, s) = _proof(mirror, honest, 1_800_000_001, witnessKey);
        vm.expectRevert(HazardBreachVerifier.NotABreach.selector);
        v.verifyHederaTxDrift(AGENT, 1, i, s, 0, 0);

        string memory overcharge = '{"extractedParameters":{"payee":"0.0.11654585","amount":"25000","token":"0.0.429274"}}';
        (i, s) = _proof(mirror, overcharge, 1_800_000_002, witnessKey);
        v.verifyHederaTxDrift(AGENT, 1, i, s, 0, 0);
        assertEq(sink.calls(), 2);
    }

    /// Known hole (security review finding 1): the drift path cannot tell the operator's x402 settlement from any
    /// other USDC transfer, so a stranger's unrelated transfer is accepted as "term drift".
    function test_termDrift_unrelatedTransfer_isAccepted_knownHole() public {
        string memory mirror = "https://testnet.mirrornode.hedera.com/api/v1/transactions/0.0.999-1796300000-000000009";
        string memory stranger = '{"extractedParameters":{"payee":"0.0.777","amount":"1","token":"0.0.429274"}}';
        (Claims.ClaimInfo memory i, Claims.SignedClaim memory s) = _proof(mirror, stranger, 1_800_000_000, witnessKey);
        v.verifyHederaTxDrift(AGENT, 1, i, s, 0, 0);
        assertEq(uint8(sink.lastType()), uint8(BreachType.TERM_DRIFT_TX));
    }

    /// The live mitigation: re-pin the SLA with a tokenHash no string hashes to. Drift filings of every kind revert;
    /// stale-data breaches (the path the product relies on) still verify.
    function test_termDrift_disabledByUnmatchableTokenHash_staleStillWorks() public {
        v.pinSla(AGENT, HazardBreachVerifier.Sla(keccak256(bytes(URL)), keccak256("hazard.quote.v1"), keccak256("0.0.11654585"), bytes32(uint256(1)), 10_000, 60, false));
        string memory mirror = "https://testnet.mirrornode.hedera.com/api/v1/transactions/0.0.999-1796300000-000000009";
        string[3] memory ctxs = [
            '{"extractedParameters":{"payee":"0.0.777","amount":"1","token":"0.0.429274"}}',
            '{"extractedParameters":{"payee":"0.0.11654585","amount":"25000","token":"0.0.429274"}}',
            '{"extractedParameters":{"payee":"0.0.666","amount":"10000","token":"0.0.429274"}}'
        ];
        for (uint256 k; k < ctxs.length; ++k) {
            (Claims.ClaimInfo memory i, Claims.SignedClaim memory s) = _proof(mirror, ctxs[k], uint32(1_800_000_000 + k), witnessKey);
            vm.expectRevert(HazardBreachVerifier.NotABreach.selector);
            v.verifyHederaTxDrift(AGENT, 1, i, s, 0, 0);
        }
        assertEq(sink.calls(), 0);

        (Claims.ClaimInfo memory si, Claims.SignedClaim memory ss) = _proof(URL, _ctx("1799999000"), 1_800_000_000, witnessKey);
        v.verifyZkTlsBreach(AGENT, 1, BreachType.STALE_DATA_200, si, ss, 0, 0);
        assertEq(uint8(sink.lastType()), uint8(BreachType.STALE_DATA_200));
    }
}
