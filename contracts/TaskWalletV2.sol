// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {TaskWallet} from "./TaskWallet.sol";

contract TaskWalletV2 is TaskWallet {
    uint256 public constant walletVersion = 2;
    bytes32 private constant DOMAIN_TYPE = keccak256(
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
    );
    bytes32 private constant RECEIPT_TYPE = keccak256("TaskReceipt(bytes32 task,bytes32 transaction,bytes32 content)");
    bytes32 public acceptedTransaction;
    bytes32 public acceptedContent;

    event SummaryAccepted(bytes32 indexed task, bytes32 indexed payment, bytes32 content);
    error InvalidSummaryReceipt();

    constructor(Terms memory t, uint64[2] memory prices) TaskWallet(t, prices) {}

    function acceptSummary(bytes32 task, bytes32 payment, bytes32 content, bytes calldata merchantSignature)
        external onlyOwner
    {
        if (task != nonces[0] || payment == 0 || content == 0) revert InvalidSummaryReceipt();
        bytes32 domain = keccak256(abi.encode(
            DOMAIN_TYPE, keccak256("BoundPay Delivery"), keccak256("1"), block.chainid, address(this)
        ));
        bytes32 receipt = keccak256(abi.encode(RECEIPT_TYPE, task, payment, content));
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(
            keccak256(abi.encodePacked(hex"1901", domain, receipt)), merchantSignature
        );
        if (err != ECDSA.RecoverError.NoError || signer != terms.merchant) revert InvalidSummaryReceipt();
        if (acceptedTransaction != 0) {
            if (payment != acceptedTransaction || content != acceptedContent) revert InvalidSummaryReceipt();
            return;
        }
        if (revoked || block.timestamp >= terms.expires || !paid(0)) revert InvalidSummaryReceipt();
        acceptedTransaction = payment;
        acceptedContent = content;
        emit SummaryAccepted(task, payment, content);
    }

    function _unlockAfterSummary(bool summaryPaid) internal view override returns (bool) {
        return summaryPaid && acceptedTransaction != 0;
    }

    function isValidSignature(bytes32 digest, bytes calldata proof) public view override returns (bytes4) {
        if (terms.allowedProducts == 3 && acceptedTransaction == 0 && proof.length == 98 && proof[0] == 0x01) {
            return 0xffffffff;
        }
        return super.isValidSignature(digest, proof);
    }
}
