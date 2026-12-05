// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {Claims} from "reclaim/lib/Claims.sol";

import {HazardBreachVerifier} from "../src/hedera/HazardBreachVerifier.sol";
import {BreachType} from "../src/interfaces/HazardTypes.sol";

/// Runs a REAL Reclaim zkFetch proof (captured live by the off-chain lane, transformForOnchain output) through the
/// exact verifier code, pinned to the attestor key verified in H3.
contract RealReclaimProofTest is Test {
    using stdJson for string;

    address constant ATTESTOR = 0x244897572368Eadf65bfBc5aec98D8e5443a9072;
    bytes32 agent;
    HazardBreachVerifier v;
    Claims.ClaimInfo info;
    Claims.SignedClaim signed;
    string oracleUrl;

    function setUp() public {
        string memory j = vm.readFile("../shared/sample-zktls-proof.json");
        oracleUrl = j.readString(".oracleUrl");
        info = Claims.ClaimInfo(
            j.readString(".onchainProof.claimInfo.provider"),
            j.readString(".onchainProof.claimInfo.parameters"),
            j.readString(".onchainProof.claimInfo.context")
        );
        signed.claim = Claims.CompleteClaimData(
            j.readBytes32(".onchainProof.signedClaim.claim.identifier"),
            j.readAddress(".onchainProof.signedClaim.claim.owner"),
            uint32(j.readUint(".onchainProof.signedClaim.claim.timestampS")),
            uint32(j.readUint(".onchainProof.signedClaim.claim.epoch"))
        );
        bytes[] memory sigs = j.readBytesArray(".onchainProof.signedClaim.signatures");
        for (uint256 i; i < sigs.length; ++i) signed.signatures.push(sigs[i]);

        agent = vm.ensNamehash("price-oracle.hazard.eth");
        v = new HazardBreachVerifier(address(0), ATTESTOR);
        v.pinSla(agent, HazardBreachVerifier.Sla(keccak256(bytes(oracleUrl)), keccak256("hazard.quote.v1"), keccak256("0.0.11654585"), keccak256("0.0.429274"), 10_000, 60, false));
    }

    function test_realProof_identifierAndAttestorSignatureVerify() public view {
        assertEq(Claims.hashClaimInfo(info), signed.claim.identifier, "identifier != hash(claimInfo)");
        address[] memory signers = Claims.recoverSignersOfSignedClaim(signed);
        assertEq(signers.length, 1);
        assertEq(signers[0], ATTESTOR, "signer is not the pinned Reclaim attestor");
        assertEq(v.jsonField(info.parameters, "url"), oracleUrl, "proven url != oracle url");
        assertEq(v.jsonField(info.context, "schema"), "hazard.quote.v1");
    }

    function test_realFreshProof_passesAllCryptoChecks_thenRefusedAsNotABreach() public {
        // signature, identifier, endpoint all pass; a 3-second-old quote is not stale (maxStaleness 60s)
        vm.expectRevert(HazardBreachVerifier.NotABreach.selector);
        v.verifyZkTlsBreach(agent, 1, BreachType.STALE_DATA_200, info, signed, 0, 0);
    }

    function test_realProof_withTighterStalenessSla_isAccepted() public {
        // same real proof against an SLA that allows 0s staleness: now a breach (shows the path end to end)
        v.pinSla(agent, HazardBreachVerifier.Sla(keccak256(bytes(oracleUrl)), keccak256("hazard.quote.v1"), keccak256("0.0.11654585"), keccak256("0.0.429274"), 10_000, 0, false));
        bytes32 digest = v.verifyZkTlsBreach(agent, 1, BreachType.STALE_DATA_200, info, signed, signed.claim.timestampS, bytes32("hcs"));
        assertEq(digest, signed.claim.identifier);
    }

    function test_realProof_tamperedContext_rejected() public {
        info.context = string.concat(info.context, " ");
        vm.expectRevert(HazardBreachVerifier.IdentifierMismatch.selector);
        v.verifyZkTlsBreach(agent, 1, BreachType.STALE_DATA_200, info, signed, 0, 0);
    }

    /// The real proof still verifies under the live SLA shape, which pins an unmatchable tokenHash (TERM_DRIFT off).
    function test_realProof_acceptedWithTermDriftDisabled() public {
        v.pinSla(agent, HazardBreachVerifier.Sla(keccak256(bytes(oracleUrl)), keccak256("hazard.quote.v1"), keccak256("0.0.11654585"), bytes32(uint256(1)), 10_000, 0, false));
        bytes32 digest = v.verifyZkTlsBreach(agent, 1, BreachType.STALE_DATA_200, info, signed, signed.claim.timestampS, bytes32("hcs"));
        assertEq(digest, signed.claim.identifier);
    }

    /// v3: the protocol pins the extraction (Reclaim providerHash: url + method + regexes); any other one is refused
    function test_pinnedExtraction_matchingAccepted_otherRefused() public {
        v.pinSla(agent, HazardBreachVerifier.Sla(keccak256(bytes(oracleUrl)), keccak256("hazard.quote.v1"), keccak256("0.0.11654585"), keccak256("0.0.429274"), 10_000, 0, false));
        v.pinProvider(agent, "0xdead");
        vm.expectRevert(HazardBreachVerifier.WrongExtraction.selector);
        v.verifyZkTlsBreach(agent, 1, BreachType.STALE_DATA_200, info, signed, signed.claim.timestampS, bytes32("hcs"));
        v.pinProvider(agent, "0x294c24745c913341915769080184691376cfd8c03c1fb1d83f115961d4b2d5ac"); // the real proof's providerHash
        bytes32 digest = v.verifyZkTlsBreach(agent, 1, BreachType.STALE_DATA_200, info, signed, signed.claim.timestampS, bytes32("hcs"));
        assertEq(digest, signed.claim.identifier);
    }
}
