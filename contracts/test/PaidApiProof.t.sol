// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {Claims} from "reclaim/lib/Claims.sol";
import {HazardBreachVerifier} from "../src/hedera/HazardBreachVerifier.sol";
import {BreachType} from "../src/interfaces/HazardTypes.sol";

/// A real paid x402 API Hazard does not run: Vibe Springs' Base gas oracle ($0.001 USDC per call on Base mainnet).
/// shared/paid-api-zktls-proof.json is a Reclaim zkTLS proof of a paid response (the payment header redacted),
/// captured 6 December 2026. The SLA is the supplier's own published promise: the response is of type "gas_price".
contract PaidApiProofTest is Test {
    using stdJson for string;

    address constant ATTESTOR = 0x244897572368Eadf65bfBc5aec98D8e5443a9072;
    string constant PROVIDER = "0x3eeb9753c7872a6fed67529e1c39dbb0653059c7c3de2f5adc680fed2f7ca993"; // url + GET + "type" regex

    HazardBreachVerifier v;
    Claims.ClaimInfo info;
    Claims.SignedClaim signed;
    string url;
    bytes32 agent;

    function setUp() public {
        string memory j = vm.readFile("../shared/paid-api-zktls-proof.json");
        url = j.readString(".url");
        info = Claims.ClaimInfo(j.readString(".onchainProof.claimInfo.provider"), j.readString(".onchainProof.claimInfo.parameters"),
            j.readString(".onchainProof.claimInfo.context"));
        signed.claim = Claims.CompleteClaimData(j.readBytes32(".onchainProof.signedClaim.claim.identifier"),
            j.readAddress(".onchainProof.signedClaim.claim.owner"), uint32(j.readUint(".onchainProof.signedClaim.claim.timestampS")),
            uint32(j.readUint(".onchainProof.signedClaim.claim.epoch")));
        bytes[] memory sigs = j.readBytesArray(".onchainProof.signedClaim.signatures");
        for (uint256 i; i < sigs.length; ++i) signed.signatures.push(sigs[i]);
        agent = vm.ensNamehash("base-gas.hazard.eth");
        v = new HazardBreachVerifier(address(0), ATTESTOR);
        _pin("gas_price");
        v.pinProvider(agent, PROVIDER);
    }

    // no freshness promise (the response carries no unix time), so staleness is set to "never"
    function _pin(string memory schema) internal {
        v.pinSla(agent, HazardBreachVerifier.Sla(keccak256(bytes(url)), keccak256(bytes(schema)), keccak256("0.0.11654585"),
            bytes32(uint256(1)), 10_000, type(uint64).max, false));
    }

    function test_realPaidResponse_passesEveryCheck_andKeepsItsPromise() public {
        vm.expectRevert(HazardBreachVerifier.NotABreach.selector); // signatures, endpoint, extraction accepted; type is gas_price
        v.verifyZkTlsBreach(agent, 1, BreachType.SCHEMA_VIOLATION_200, info, signed, 0, 0);
    }

    function test_staleClaim_onAProofWithNoTimestamp_neverPays() public {
        vm.expectRevert(abi.encodeWithSignature("MissingField(string)", "quoteTs")); // nothing to time it by: refused, not paid
        v.verifyZkTlsBreach(agent, 1, BreachType.STALE_DATA_200, info, signed, 0, 0);
    }

    function test_sameProof_againstADifferentPromise_isABreach() public {
        _pin("gas_price_v2"); // had the supplier promised another type, this paid response would be a proven breach
        bytes32 digest = v.verifyZkTlsBreach(agent, 1, BreachType.SCHEMA_VIOLATION_200, info, signed, signed.claim.timestampS, bytes32("hcs"));
        assertEq(digest, signed.claim.identifier);
    }

    function test_anyOtherExtraction_isRefused() public {
        v.pinProvider(agent, "0x00");
        vm.expectRevert(HazardBreachVerifier.WrongExtraction.selector);
        v.verifyZkTlsBreach(agent, 1, BreachType.SCHEMA_VIOLATION_200, info, signed, 0, 0);
    }
}
