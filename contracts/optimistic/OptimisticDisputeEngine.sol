// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

contract OptimisticDisputeEngine is ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Proposal {
        address proposer;
        bytes32 stateRoot;
        uint256 timestamp;
        bool finalized;
        bool disputed;
    }

    error ZeroAddress();
    error ZeroAmount();
    error ZeroChallengePeriod();
    error ZeroStateRoot();
    error ProposalNotFound();
    error AlreadyFinalized();
    error AlreadyDisputed();
    error ChallengePeriodExpired();
    error ChallengePeriodActive();
    error InvalidProof();

    IERC20 public immutable collateralToken;
    uint256 public immutable collateralAmount;
    uint256 public immutable challengePeriod;

    mapping(uint256 => Proposal) public proposals;
    uint256 public nextProposalId;

    event ProposalSubmitted(
        uint256 indexed proposalId,
        address indexed proposer,
        bytes32 stateRoot,
        uint256 timestamp
    );
    event ProposalDisputed(
        uint256 indexed proposalId,
        address indexed challenger,
        uint256 slashedAmount
    );
    event ProposalFinalized(
        uint256 indexed proposalId,
        bytes32 indexed stateRoot,
        address indexed proposer,
        uint256 returnedAmount
    );

    constructor(
        address _collateralToken,
        uint256 _collateralAmount,
        uint256 _challengePeriod
    ) {
        if (_collateralToken == address(0)) revert ZeroAddress();
        if (_collateralAmount == 0) revert ZeroAmount();
        if (_challengePeriod == 0) revert ZeroChallengePeriod();

        collateralToken = IERC20(_collateralToken);
        collateralAmount = _collateralAmount;
        challengePeriod = _challengePeriod;
    }

    function proposeState(bytes32 stateRoot) external nonReentrant returns (uint256 proposalId) {
        if (stateRoot == bytes32(0)) revert ZeroStateRoot();

        uint256 submittedAt = block.timestamp;
        proposalId = nextProposalId++;

        proposals[proposalId] = Proposal({
            proposer: msg.sender,
            stateRoot: stateRoot,
            timestamp: submittedAt,
            finalized: false,
            disputed: false
        });

        collateralToken.safeTransferFrom(msg.sender, address(this), collateralAmount);

        emit ProposalSubmitted(proposalId, msg.sender, stateRoot, submittedAt);
    }

    function disputeState(uint256 proposalId, bytes calldata proof) external nonReentrant {
        Proposal storage proposal = proposals[proposalId];
        if (proposal.proposer == address(0)) revert ProposalNotFound();
        if (proposal.finalized) revert AlreadyFinalized();
        if (proposal.disputed) revert AlreadyDisputed();
        if (block.timestamp > proposal.timestamp + challengePeriod) revert ChallengePeriodExpired();
        if (proof.length == 0) revert InvalidProof();

        proposal.disputed = true;

        collateralToken.safeTransfer(msg.sender, collateralAmount);

        emit ProposalDisputed(proposalId, msg.sender, collateralAmount);
    }

    function finalizeState(uint256 proposalId) external nonReentrant {
        Proposal storage proposal = proposals[proposalId];
        if (proposal.proposer == address(0)) revert ProposalNotFound();
        if (proposal.finalized) revert AlreadyFinalized();
        if (proposal.disputed) revert AlreadyDisputed();
        if (block.timestamp <= proposal.timestamp + challengePeriod) revert ChallengePeriodActive();

        proposal.finalized = true;

        collateralToken.safeTransfer(proposal.proposer, collateralAmount);

        emit ProposalFinalized(proposalId, proposal.stateRoot, proposal.proposer, collateralAmount);
    }
}