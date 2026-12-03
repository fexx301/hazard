// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice TEST COLLATERAL ONLY. Mock dollar used to fund Hazard cover markets on Sepolia, because $6,500 of
///         cover notional cannot come from faucet USDC. Anyone can mint; it has no value.
contract HazardTestUSD is ERC20 {
    uint256 public constant FAUCET_MAX = 100_000e6;

    constructor() ERC20("Hazard Test USD (test collateral)", "hzUSD") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function faucet(address to, uint256 amount) external {
        require(amount <= FAUCET_MAX, "hzUSD: faucet max");
        _mint(to, amount);
    }
}

/// @notice BREACH claim units. Minted and held only by HazardHook as the v4 pool's second currency; buyer
///         ownership lives in the hook's BreachLot records, which carry the acquisition timestamp.
contract BreachToken is ERC20 {
    address public immutable hook;

    error OnlyHook();

    constructor() ERC20("Hazard BREACH claim", "BREACH") {
        hook = msg.sender;
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        if (msg.sender != hook) revert OnlyHook();
        _mint(to, amount);
    }

    function burn(address from, uint256 amount) external {
        if (msg.sender != hook) revert OnlyHook();
        _burn(from, amount);
    }
}
