// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IAuthorizationToken is IERC20 {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function authorizationState(address from, bytes32 nonce) external view returns (bool);
}

/// One treasury-owned investigation. Each independently priced deliverable can settle once.
contract TaskWallet is IERC1271 {
    using SafeERC20 for IERC20;
    struct Terms {
        address agent;
        address merchant;
        address token;
        uint256 sourceChain;
        bytes32 subjectTx;
        bytes32 service; // hash of the merchant's canonical origin
        uint64 expires;
        uint64 hardLimit;
        uint64 perCall;
        uint64 initial;
        uint64 afterSummary; // extra allowance unlocked by a confirmed summary payment
        uint8 allowedProducts; // bit 0: summary, bit 1: audit
    }
    Terms public terms;
    address public immutable owner;
    bytes32 public immutable intent;
    uint64 public reviewLimit;
    bool public revoked;
    bytes32[2] public nonces;
    uint64[2] public fees;
    bytes32 constant TRANSFER = keccak256("TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)");
    event Authorized(bytes32 indexed intent, address indexed principal, address indexed agent, bytes32 subjectTx);
    event BudgetReviewed(uint64 previous, uint64 current);
    event Revoked(bytes32 indexed intent);
    error InvalidTerms();
    error Unauthorized();

    constructor(Terms memory t, uint64[2] memory prices) {
        if (t.agent == address(0) || t.merchant == address(0) || t.token.code.length == 0 ||
            t.sourceChain == 0 || t.subjectTx == 0 || t.service == 0 || t.expires <= block.timestamp ||
            t.initial > t.hardLimit || t.hardLimit == 0 || t.perCall == 0 ||
            t.allowedProducts == 0 || t.allowedProducts > 3 || prices[0] == 0 || prices[1] == 0) revert InvalidTerms();
        owner = msg.sender;
        terms = t;
        fees = prices;
        reviewLimit = t.hardLimit;
        intent = keccak256(abi.encode(block.chainid, address(this), msg.sender, t, prices));
        for (uint8 i; i < 2; ++i) nonces[i] = keccak256(abi.encode(intent, i));
        emit Authorized(intent, msg.sender, t.agent, t.subjectTx);
    }
    modifier onlyOwner() { if (msg.sender != owner) revert Unauthorized(); _; }

    function review(uint64 limit) external onlyOwner {
        if (limit > terms.hardLimit || revoked) revert InvalidTerms();
        emit BudgetReviewed(reviewLimit, limit);
        reviewLimit = limit;
    }
    function revoke() external onlyOwner {
        revoked = true;
        emit Revoked(intent);
    }
    function withdraw(uint256 amount) external onlyOwner {
        IERC20(terms.token).safeTransfer(owner, amount);
    }
    function paid(uint8 product) public view returns (bool) {
        return IAuthorizationToken(terms.token).authorizationState(address(this), nonces[product]);
    }
    function budget() public view returns (uint256 limit, uint256 spent, uint256 available) {
        bool summary = paid(0);
        spent = (summary ? uint256(fees[0]) : 0) + (paid(1) ? uint256(fees[1]) : 0);
        uint256 unlocked = uint256(terms.initial) + (_unlockAfterSummary(summary) ? terms.afterSummary : 0);
        limit = unlocked < reviewLimit ? unlocked : reviewLimit;
        available = !revoked && block.timestamp < terms.expires && limit > spent ? limit - spent : 0;
    }
    function _unlockAfterSummary(bool summaryPaid) internal view virtual returns (bool) {
        return summaryPaid;
    }
    function paymentDigest(uint8 product, uint256 until) public view returns (bytes32) {
        bytes32 data = keccak256(abi.encode(TRANSFER, address(this), terms.merchant,
            uint256(fees[product]), uint256(0), until, nonces[product]));
        return keccak256(abi.encodePacked(hex"1901", IAuthorizationToken(terms.token).DOMAIN_SEPARATOR(), data));
    }
    // Circle calls ERC-1271 during transferWithAuthorization, before consuming the nonce.
    function isValidSignature(bytes32 digest, bytes calldata proof) public view virtual returns (bytes4) {
        if (proof.length != 98) return 0xffffffff;
        uint8 product = uint8(proof[0]);
        uint256 until = uint256(bytes32(proof[1:33]));
        if (product > 1 || (terms.allowedProducts & (uint8(1) << product)) == 0 ||
            until <= block.timestamp || until > terms.expires) return 0xffffffff;
        (, , uint256 available) = budget();
        if (paid(product) || fees[product] > available || fees[product] > terms.perCall ||
            digest != paymentDigest(product, until)) return 0xffffffff;
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, proof[33:]);
        return err == ECDSA.RecoverError.NoError && signer == terms.agent ? IERC1271.isValidSignature.selector : bytes4(0xffffffff);
    }
}
