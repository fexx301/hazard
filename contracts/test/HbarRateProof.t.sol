// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {Claims} from "reclaim/lib/Claims.sol";
import {HazardBreachVerifier} from "../src/hedera/HazardBreachVerifier.sol";
import {BreachType} from "../src/interfaces/HazardTypes.sol";

/// A supplier Hazard does not run: Hedera's official HBAR/USD exchange rate (mirror node). A real Reclaim zkTLS proof
/// of its live response (shared/hbar-rate-zktls-proof.json, captured 5 December 2026) checked by the v3 verifier.
contract HbarRateProofTest is Test {
    using stdJson for string;

    address constant ATTESTOR = 0x244897572368Eadf65bfBc5aec98D8e5443a9072;
    string constant PROVIDER = "0xf74cf018ff537befc385947fe1f2446e72c76b39e1629866c435f4af5d8eba1e"; // url + GET + "timestamp" regex

    HazardBreachVerifier v;
    Claims.ClaimInfo info;
    Claims.SignedClaim signed;
    string url;
    bytes32 agent;

    function setUp() public {
        string memory j = vm.readFile("../shared/hbar-rate-zktls-proof.json");
        url = j.readString(".url");
        info = Claims.ClaimInfo(j.readString(".onchainProof.claimInfo.provider"), j.readString(".onchainProof.claimInfo.parameters"),
            j.readString(".onchainProof.claimInfo.context"));
        signed.claim = Claims.CompleteClaimData(j.readBytes32(".onchainProof.signedClaim.claim.identifier"),
            j.readAddress(".onchainProof.signedClaim.claim.owner"), uint32(j.readUint(".onchainProof.signedClaim.claim.timestampS")),
            uint32(j.readUint(".onchainProof.signedClaim.claim.epoch")));
        bytes[] memory sigs = j.readBytesArray(".onchainProof.signedClaim.signatures");
        for (uint256 i; i < sigs.length; ++i) signed.signatures.push(sigs[i]);
        agent = vm.ensNamehash("hbar-rate.hazard.eth");
        v = new HazardBreachVerifier(address(0), ATTESTOR);
        _pin(3_900); // Hedera updates the rate hourly: the SLA follows the supplier's own promise
        v.pinProvider(agent, PROVIDER);
    }

    function _pin(uint64 staleness) internal {
        v.pinSla(agent, HazardBreachVerifier.Sla(keccak256(bytes(url)), keccak256("hazard.quote.v1"), keccak256("0.0.11654585"),
            bytes32(uint256(1)), 10_000, staleness, false));
    }

    function test_realThirdPartyProof_passesEveryCheck_thenWithinItsSla() public {
        vm.expectRevert(HazardBreachVerifier.NotABreach.selector); // signatures, endpoint and extraction all accepted
        v.verifyZkTlsBreach(agent, 1, BreachType.STALE_DATA_200, info, signed, 0, 0);
    }

    function test_sameProof_underAStricterSla_wouldBeABreach() public {
        _pin(60); // why the SLA must match the supplier's real cadence: 60 s would flag an hourly feed
        bytes32 digest = v.verifyZkTlsBreach(agent, 1, BreachType.STALE_DATA_200, info, signed, signed.claim.timestampS, bytes32("hcs"));
        assertEq(digest, signed.claim.identifier);
    }

    function test_anyOtherExtraction_isRefused() public {
        v.pinProvider(agent, "0x00");
        vm.expectRevert(HazardBreachVerifier.WrongExtraction.selector);
        v.verifyZkTlsBreach(agent, 1, BreachType.STALE_DATA_200, info, signed, 0, 0);
    }
}
