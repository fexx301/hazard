// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {HookMiner} from "@uniswap/v4-periphery/test/shared/HookMiner.sol";

import {HazardHook} from "../src/sepolia/HazardHook.sol";
import {HazardTestUSD} from "../src/sepolia/Tokens.sol";

/// Deploys hzUSD and the CREATE2-mined HazardHook on Sepolia, then initialises the hzUSD/BREACH v4 pool.
/// Run: forge script script/DeploySepolia.s.sol --rpc-url sepolia --broadcast --private-key $DEPLOYER_PRIVATE_KEY
contract DeploySepolia is Script {
    address constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    IPoolManager constant POOL_MANAGER = IPoolManager(0xE03A1074c86CFeDd5C142C4F04F1a1536e203543);
    address constant CCIP_ROUTER = 0x0BF3dE8c5D3e8A2B34D2BEeB17ABfCeBaf363A59;
    address constant SEPOLIA_BNM = 0xFd57b4ddBf88a4e07fF4e34C487b99af2Fe82a05;
    uint64 constant HEDERA_SELECTOR = 222782988166878823;

    function run() external {
        vm.startBroadcast();
        // reuse an existing hzUSD when given (Sepolia's repriced gas made forge's simulated limits too low)
        address existing = vm.envOr("HZUSD", address(0));
        HazardTestUSD usd = existing == address(0) ? new HazardTestUSD() : HazardTestUSD(existing);

        uint160 flags = uint160(Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG);
        bytes memory args = abi.encode(POOL_MANAGER, IERC20(address(usd)), CCIP_ROUTER, HEDERA_SELECTOR, SEPOLIA_BNM, msg.sender);
        (address predicted, bytes32 salt) = HookMiner.find(CREATE2_DEPLOYER, flags, type(HazardHook).creationCode, args);

        HazardHook hook = new HazardHook{salt: salt}(POOL_MANAGER, IERC20(address(usd)), CCIP_ROUTER, HEDERA_SELECTOR, SEPOLIA_BNM, msg.sender);
        require(address(hook) == predicted, "hook address mismatch");
        console2.logBytes32(salt);
        hook.initializePool();
        vm.stopBroadcast();

        console2.log("hzUSD", address(usd));
        console2.log("HazardHook", address(hook));
        console2.log("BREACH", address(hook.breach()));
        console2.log("HazardCoverRouter", address(hook.coverRouter()));
    }
}
