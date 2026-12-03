// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {HazardEnsResolver, IResolverService} from "../src/sepolia/HazardEnsResolver.sol";
import {PoolStatus} from "../src/interfaces/HazardTypes.sol";

contract MockHookView {
    PoolStatus public st = PoolStatus.INSURED;
    mapping(bytes32 => bool) public known;

    function set(bytes32 n, PoolStatus s) external {
        known[n] = true;
        st = s;
    }

    function currentSpreadBps(bytes32) external pure returns (uint16) {
        return 238;
    }

    function availableCover(bytes32) external pure returns (uint256) {
        return 6_000_050_000; // 6000.05 hzUSD
    }

    function markets(bytes32 n)
        external
        view
        returns (address, bytes32, bytes32, uint32, uint64, uint64, uint16, PoolStatus, uint64, uint8, bytes32, uint256, uint256, uint256, uint256, uint256, uint256)
    {
        return (known[n] ? address(1) : address(0), n, 0, 1, 0, 0, 180, st, 0, 0, 0, 0, 0, 0, 0, 0, 0);
    }
}

contract MockBacking {
    function text(bytes32, string calldata key) external pure returns (string memory) {
        if (keccak256(bytes(key)) == keccak256("agent.sla.hash")) return "0xsla";
        return "";
    }
}

contract HazardEnsResolverTest is Test {
    bytes32 constant NODE = keccak256("price-oracle.hazard.eth node");
    uint256 gatewayKey = 0x6A7E;
    MockHookView hook;
    HazardEnsResolver r;

    function setUp() public {
        hook = new MockHookView();
        hook.set(NODE, PoolStatus.INSURED);
        r = new HazardEnsResolver(address(hook), address(new MockBacking()), "https://gw.example/{sender}/{data}.json", vm.addr(gatewayKey));
    }

    function _text(bytes32 node, string memory key) internal view returns (string memory) {
        return abi.decode(r.resolve("", abi.encodeWithSelector(0x59d1d43c, node, key)), (string));
    }

    function test_liveKeysReadFromHook() public {
        assertEq(_text(NODE, "agent.risk.spread_bps"), "238");
        assertEq(_text(NODE, "agent.risk.coverage_usdc"), "6000.05");
        assertEq(_text(NODE, "agent.risk.status"), "INSURED");
        hook.set(NODE, PoolStatus.BREACHED);
        assertEq(_text(NODE, "agent.risk.status"), "BREACHED");
        assertEq(_text(bytes32("unknown"), "agent.risk.spread_bps"), "");
    }

    function test_otherKeysForwardToPermissionedResolver() public view {
        assertEq(_text(NODE, "agent.sla.hash"), "0xsla");
    }

    function test_offchainKeysRevertWithOffchainLookup() public {
        bytes memory data = abi.encodeWithSelector(0x59d1d43c, NODE, "agent.risk.empirical_fail_bps");
        bytes memory callData = abi.encodeCall(IResolverService.resolve, (bytes("\x0cprice-oracle\x06hazard\x03eth\x00"), data));
        string[] memory urls = new string[](1);
        urls[0] = "https://gw.example/{sender}/{data}.json";
        vm.expectRevert(
            abi.encodeWithSelector(HazardEnsResolver.OffchainLookup.selector, address(r), urls, callData, r.resolveWithProof.selector, callData)
        );
        r.resolve("\x0cprice-oracle\x06hazard\x03eth\x00", data);
    }

    function test_resolveWithProof_acceptsSignedRejectsForgedOrExpired() public {
        bytes memory extra = hex"1234";
        bytes memory result = abi.encode("1450");
        uint64 expires = uint64(block.timestamp + 30);
        bytes32 digest = keccak256(abi.encodePacked(hex"1900", address(r), expires, keccak256(extra), keccak256(result)));
        (uint8 v, bytes32 s1, bytes32 s2) = vm.sign(gatewayKey, digest);
        assertEq(r.resolveWithProof(abi.encode(result, expires, abi.encodePacked(s1, s2, v)), extra), result);

        (v, s1, s2) = vm.sign(0xBAD, digest);
        vm.expectRevert(HazardEnsResolver.InvalidGatewaySignature.selector);
        r.resolveWithProof(abi.encode(result, expires, abi.encodePacked(s1, s2, v)), extra);

        vm.warp(block.timestamp + 31);
        (v, s1, s2) = vm.sign(gatewayKey, digest);
        vm.expectRevert(HazardEnsResolver.GatewayResponseExpired.selector);
        r.resolveWithProof(abi.encode(result, expires, abi.encodePacked(s1, s2, v)), extra);
    }
}
