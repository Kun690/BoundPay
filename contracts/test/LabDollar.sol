// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// Local EVM fixture implementing only the Circle calls exercised by this project.
contract LabDollar is ERC20, EIP712 {
    mapping(address => mapping(bytes32 => bool)) public authorizationState;
    event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce);
    constructor() ERC20("Lab USDC", "LUSDC") EIP712("Lab USDC", "2") { _mint(msg.sender, 1000000000); }
    function decimals() public pure override returns (uint8) { return 6; }
    // Finance test fixture: a payout processor includes several transfers in one transaction.
    function batchTransfer(address to, uint256[] calldata amounts) external {
        for (uint256 i; i < amounts.length; ++i) _transfer(msg.sender, to, amounts[i]);
    }
    function DOMAIN_SEPARATOR() external view returns (bytes32) { return _domainSeparatorV4(); }
    function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter,
        uint256 validBefore, bytes32 nonce, bytes calldata signature) external {
        require(block.timestamp > validAfter && block.timestamp < validBefore && !authorizationState[from][nonce], "invalid authorization");
        bytes32 typeHash = keccak256("TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)");
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(typeHash,from,to,value,validAfter,validBefore,nonce)));
        require(SignatureChecker.isValidSignatureNow(from,digest,signature), "wallet declined");
        authorizationState[from][nonce] = true;
        emit AuthorizationUsed(from,nonce);
        _transfer(from,to,value);
    }
}
