// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

import {
    IBallotGovernor,
    IMinVotersGovernor,
    IOutcomeVotingScheme,
    IVotingScheme,
    NO_WINNER
} from "../interfaces/IVotingScheme.sol";
import {NoirBallotChain} from "./NoirBallotChain.sol";

/// @notice Barretenberg UltraHonk (ZK, keccak transcript) verifier of `circuits/voting/tally`.
interface ITallyVerifier {
    function verify(bytes calldata proof, bytes32[] calldata publicInputs)
        external
        view
        returns (bool);
}

/// @title NoirVotingScheme
/// @notice `IOutcomeVotingScheme` with ballots encrypted to a decryptor key and a tally proven in
///         Noir (design C of docs/design/noir-voting-scheme.md). PROTOTYPE: not audited.
///
///         A ballot is `abi.encode(uint256 ex, uint256 ey, uint256 c)`: the voter's ephemeral
///         Grumpkin key `E = e*G` and `c = choice + keystream`, where the keystream is a Poseidon2
///         hash of the ECDH secret `e*PK`, the poll id and the voter. Nobody but the holder of the
///         poll's decryptor key learns a choice. The scheme only checks that `E` is a curve point
///         and that every value is a canonical field element, then appends
///         `(voter, weight, ex, ey, c)` to the poll's Poseidon2 hash chain, with the voter being
///         `msg.sender` and the weight the governor's.
///
///         After close, the key holder proves with the tally circuit that it decrypted exactly
///         the chain's ballots, in order, with the secret key of the poll's public key and summed
///         each valid choice's weight. The proof reveals either the per-option counts (tally
///         polls) or only the winner (outcome polls); anyone may submit it. Ballots with an
///         invalid choice (out of range, copied from another voter or poll, encrypted to another
///         key) count as nothing, like an out-of-range Zama ballot.
/// @dev Batches. One proof covers up to `BATCH_SIZE` ballots. The chain value after every full
///      batch is stored as a checkpoint while ballots are cast, so a batch must end exactly at its
///      checkpoint and a bogus intermediate batch cannot strand a tally. Between batches the
///      counts are kept as a salted commitment (`state`); the final batch reveals.
///      Keys. The owner registers decryptor public keys; each governor has a key id (0: the
///      default key) and a poll pins the key id when it opens, so a key change applies to polls
///      opened afterwards. How a key is held (one keeper, or t-of-n) is invisible here: the
///      verifier only sees proofs for the public key.
///      Liveness. Without a proof the poll stays not final; the governors' own fallbacks apply
///      (EpochGovernor: default cause after `tallyGrace`; takeover and period proposals expire;
///      rotation rounds keep the current cause).
contract NoirVotingScheme is IOutcomeVotingScheme, Ownable2Step {
    /// @inheritdoc IVotingScheme
    uint8 public constant MAX_OPTIONS = 32;

    /// @notice Ballots per tally proof (the circuit's `B`).
    uint32 public constant BATCH_SIZE = 32;

    /// @notice Largest weight a single ballot may carry (as in `ZamaVotingScheme`).
    uint64 public constant MAX_WEIGHT = uint64((1 << 40) - 1);

    /// @dev BN254 scalar field (Grumpkin base field).
    uint256 internal constant R =
        0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001;

    uint256 internal constant NUM_PUBLIC_INPUTS = 47;

    error WeightTooLarge(uint64 weight);
    error InvalidKey();
    error UnknownKey(uint32 keyId);
    error BatchMismatch();

    event MinCountedWeightSet(address indexed governor, uint64 weight);
    event KeyAdded(uint32 indexed keyId, uint256 x, uint256 y, bytes32 custody);
    event GovernorKeySet(address indexed governor, uint32 keyId);
    event DefaultKeySet(uint32 keyId);
    /// @notice The ciphertext of ballot `index` (the keeper rebuilds the chain from these logs).
    event BallotCiphertext(
        address indexed governor,
        address indexed token,
        uint256 indexed scope,
        uint256 index,
        uint256 ex,
        uint256 ey,
        uint256 c
    );
    event TallyBatchSubmitted(
        address indexed governor, address indexed token, uint256 indexed scope, uint32 processed
    );

    struct Key {
        uint256 x;
        uint256 y;
    }

    /// @dev One batch's position and result, for `_publicInputs`.
    struct Batch {
        uint32 count;
        bool finalize;
        uint8 winner;
        uint256 chainOut;
        uint256 stateOut;
    }

    struct Poll {
        // slot 0
        uint8 optionCount;
        bool opened;
        bool closed;
        bool isFinal;
        bool outcomeOnly;
        uint8 winner;
        uint32 keyId;
        uint32 ballotCount;
        uint32 counted;
        uint32 processed;
        uint32 minBallots;
        uint64 minCounted;
        // slot 1
        uint64 minWeight;
        // slot 2..4
        /// @dev Head of the ballot hash chain; 0 until the first ballot (the seed is the poll id).
        uint256 chain;
        /// @dev Chain value after `processed` ballots; 0 until the first batch.
        uint256 cursor;
        /// @dev Commitment to the running counts after `processed` ballots (0: none).
        uint256 state;
        uint64[] counts;
        /// @dev Chain value after ballot `BATCH_SIZE * (k + 1)`.
        mapping(uint256 k => uint256) checkpoints;
        mapping(address voter => bool) voted;
    }

    ITallyVerifier public immutable tallyVerifier;
    /// @notice Poseidon2 chain step shared with the circuits.
    NoirBallotChain public immutable ballotChain;

    /// @inheritdoc IVotingScheme
    mapping(address governor => bool) public isGovernor;

    /// @notice Smallest ballot weight that counts toward an outcome poll's minimum number of
    ///         ballots (0: no counting), copied by each poll when it opens.
    mapping(address governor => uint64) public minCountedWeightOf;

    /// @notice Decryptor public keys (id 1..keyCount).
    mapping(uint32 keyId => Key) public keys;
    uint32 public keyCount;
    uint32 public defaultKeyId;
    /// @notice Key id of the governor's new polls (0: `defaultKeyId`).
    mapping(address governor => uint32) public keyIdOf;

    mapping(address governor => mapping(address token => mapping(uint256 scope => Poll))) private
        _polls;

    constructor(address initialOwner, ITallyVerifier verifier, NoirBallotChain chain)
        Ownable(initialOwner)
    {
        tallyVerifier = verifier;
        ballotChain = chain;
    }

    // ---- owner

    function setGovernor(address governor, bool allowed) external onlyOwner {
        isGovernor[governor] = allowed;
        emit GovernorSet(governor, allowed);
    }

    function setMinCountedWeight(address governor, uint64 weight) external onlyOwner {
        minCountedWeightOf[governor] = weight;
        emit MinCountedWeightSet(governor, weight);
    }

    /// @notice Registers a decryptor public key. `custody` is informational (e.g. a hash of the
    ///         key ceremony transcript: holders, threshold, DKG commitments).
    function addKey(uint256 x, uint256 y, bytes32 custody) external onlyOwner returns (uint32 id) {
        if (!_onCurve(x, y)) revert InvalidKey();
        id = ++keyCount;
        keys[id] = Key(x, y);
        emit KeyAdded(id, x, y, custody);
    }

    function setDefaultKey(uint32 keyId) external onlyOwner {
        if (keyId == 0 || keyId > keyCount) revert UnknownKey(keyId);
        defaultKeyId = keyId;
        emit DefaultKeySet(keyId);
    }

    function setGovernorKey(address governor, uint32 keyId) external onlyOwner {
        if (keyId > keyCount) revert UnknownKey(keyId);
        keyIdOf[governor] = keyId;
        emit GovernorKeySet(governor, keyId);
    }

    // ---- governor

    /// @inheritdoc IVotingScheme
    /// @dev One storage slot: the option count, the counted weight and the pinned key id.
    function open(address token, uint256 scope, uint8 optionCount) external {
        if (!isGovernor[msg.sender]) revert NotGovernor(msg.sender);
        Poll storage poll = _polls[msg.sender][token][scope];
        if (poll.opened) revert PollAlreadyOpen(msg.sender, token, scope);
        if (optionCount < 2 || optionCount > MAX_OPTIONS) revert InvalidOptionCount(optionCount);
        uint32 keyId = keyIdOf[msg.sender];
        if (keyId == 0) keyId = defaultKeyId;
        if (keyId == 0) revert UnknownKey(0);

        poll.opened = true;
        poll.optionCount = optionCount;
        poll.keyId = keyId;
        poll.minCounted = minCountedWeightOf[msg.sender];
        emit PollOpened(msg.sender, token, scope, optionCount);
    }

    /// @inheritdoc IVotingScheme
    function requestTally(address token, uint256 scope) external {
        Poll storage poll = _closing(token, scope);
        emit TallyRequested(msg.sender, token, scope);
        if (poll.ballotCount == 0) {
            poll.isFinal = true;
            emit TallySubmitted(msg.sender, token, scope, new uint64[](poll.optionCount));
        }
    }

    /// @inheritdoc IOutcomeVotingScheme
    function requestOutcome(address token, uint256 scope, uint64 minWeight) external {
        _requestOutcome(token, scope, minWeight, _minVotersOf(msg.sender));
    }

    /// @inheritdoc IOutcomeVotingScheme
    function requestOutcome(address token, uint256 scope, uint64 minWeight, uint32 minBallots)
        external
    {
        _requestOutcome(token, scope, minWeight, minBallots);
    }

    /// @dev Same rules as `ZamaVotingScheme`: with too few ballots in plaintext the poll is final
    ///      at once with `NO_WINNER`; the hidden quorum (counted in-range ballots) is checked by
    ///      the circuit only where Zama checks it under FHE (counting on and `minBallots > 1`).
    function _requestOutcome(address token, uint256 scope, uint64 minWeight, uint32 minBallots)
        private
    {
        Poll storage poll = _closing(token, scope);
        poll.outcomeOnly = true;
        emit OutcomeRequested(msg.sender, token, scope, minWeight);
        bool counting = poll.minCounted != 0;
        if (poll.ballotCount == 0 || (counting ? poll.counted : poll.ballotCount) < minBallots) {
            poll.winner = NO_WINNER;
            poll.isFinal = true;
            emit OutcomeSubmitted(msg.sender, token, scope, NO_WINNER);
            return;
        }
        poll.minWeight = minWeight;
        poll.minBallots = counting && minBallots > 1 ? minBallots : 0;
    }

    function _closing(address token, uint256 scope) private returns (Poll storage poll) {
        if (!isGovernor[msg.sender]) revert NotGovernor(msg.sender);
        poll = _polls[msg.sender][token][scope];
        if (!poll.opened) revert PollNotOpen(msg.sender, token, scope);
        if (poll.closed) revert PollClosed(msg.sender, token, scope);
        poll.closed = true;
    }

    // ---- voter

    /// @inheritdoc IVotingScheme
    /// @dev `ballot` is exactly `abi.encode(uint256 ex, uint256 ey, uint256 c)` with
    ///      `ex, ey, c < r` and `(ex, ey)` on Grumpkin (`y^2 = x^3 - 17`), so the tally circuit
    ///      can process every recorded ballot. The governor may re-enter `open` during
    ///      `authorizeBallot`, so the poll is read after it.
    function castBallot(address governor, address token, uint256 scope, bytes calldata ballot)
        external
        returns (bytes32 ballotRef)
    {
        if (!isGovernor[governor]) revert NotGovernor(governor);
        if (ballot.length != 96) revert InvalidBallot();
        uint256 ex = uint256(bytes32(ballot[0:32]));
        uint256 ey = uint256(bytes32(ballot[32:64]));
        uint256 c = uint256(bytes32(ballot[64:96]));
        if (c >= R || !_onCurve(ex, ey)) revert InvalidBallot();
        ballotRef = keccak256(abi.encode(governor, token, scope, msg.sender, ex, ey, c));

        uint64 weight =
            IBallotGovernor(governor).authorizeBallot(token, scope, msg.sender, ballotRef);

        Poll storage poll = _polls[governor][token][scope];
        if (!poll.opened) revert PollNotOpen(governor, token, scope);
        if (poll.closed) revert PollClosed(governor, token, scope);
        if (weight == 0) revert ZeroWeight();
        if (weight > MAX_WEIGHT) revert WeightTooLarge(weight);
        if (poll.voted[msg.sender]) revert AlreadyVoted(msg.sender);
        poll.voted[msg.sender] = true;

        uint32 index = poll.ballotCount;
        uint256 prev = index == 0 ? pollId(governor, token, scope) : poll.chain;
        uint256 next = _chainStep(prev, msg.sender, weight, ex, ey, c);
        poll.chain = next;
        unchecked {
            poll.ballotCount = index + 1;
            if (poll.minCounted != 0 && weight >= poll.minCounted) ++poll.counted;
        }
        if ((index + 1) % BATCH_SIZE == 0) poll.checkpoints[(index + 1) / BATCH_SIZE - 1] = next;

        emit BallotCast(governor, token, scope, msg.sender, weight, ballotRef);
        emit BallotCiphertext(governor, token, scope, index, ex, ey, c);
    }

    // ---- key holder's tally (permissionless submission)

    /// @notice Submits a full intermediate batch (`BATCH_SIZE` ballots) of a closed poll with more
    ///         ballots left. `stateOut` is the circuit's commitment to the running counts.
    function submitBatch(
        address governor,
        address token,
        uint256 scope,
        uint256 stateOut,
        bytes calldata proof
    ) external {
        Poll storage poll = _tallying(governor, token, scope);
        uint32 processed = poll.processed;
        if (poll.ballotCount - processed <= BATCH_SIZE) revert BatchMismatch();
        uint256 chainOut = poll.checkpoints[processed / BATCH_SIZE];
        bytes32[] memory pi = _publicInputs(
            poll,
            pollId(governor, token, scope),
            Batch(BATCH_SIZE, false, NO_WINNER, chainOut, stateOut),
            new uint64[](0)
        );
        if (!tallyVerifier.verify(proof, pi)) revert InvalidTallyProof();
        poll.processed = processed + BATCH_SIZE;
        poll.cursor = chainOut;
        poll.state = stateOut;
        emit TallyBatchSubmitted(governor, token, scope, processed + BATCH_SIZE);
    }

    /// @inheritdoc IVotingScheme
    /// @dev `cleartexts` is `abi.encode(uint64[] counts)` with one count per option; `proof` is the
    ///      final batch's tally proof (the remaining `ballotCount - processed` ballots).
    function submitTally(
        address governor,
        address token,
        uint256 scope,
        bytes calldata cleartexts,
        bytes calldata proof
    ) external {
        Poll storage poll = _tallying(governor, token, scope);
        if (poll.outcomeOnly) revert OutcomeOnlyPoll(governor, token, scope);
        uint64[] memory counts = abi.decode(cleartexts, (uint64[]));
        if (counts.length != poll.optionCount) revert InvalidTallyProof();
        _verifyFinal(poll, governor, token, scope, counts, NO_WINNER, proof);
        poll.counts = counts;
        poll.isFinal = true;
        emit TallySubmitted(governor, token, scope, counts);
    }

    /// @inheritdoc IOutcomeVotingScheme
    /// @dev `cleartexts` is one 32-byte word, the winner (`NO_WINNER` when none qualifies).
    function submitOutcome(
        address governor,
        address token,
        uint256 scope,
        bytes calldata cleartexts,
        bytes calldata proof
    ) external {
        Poll storage poll = _tallying(governor, token, scope);
        if (!poll.outcomeOnly) revert NotOutcomePoll(governor, token, scope);
        if (cleartexts.length != 32) revert InvalidTallyProof();
        uint256 word = uint256(bytes32(cleartexts));
        if (word != NO_WINNER && word >= poll.optionCount) revert InvalidTallyProof();
        // forge-lint: disable-next-line(unsafe-typecast)
        uint8 winner = uint8(word);
        _verifyFinal(poll, governor, token, scope, new uint64[](0), winner, proof);
        poll.winner = winner;
        poll.isFinal = true;
        emit OutcomeSubmitted(governor, token, scope, winner);
    }

    function _tallying(address governor, address token, uint256 scope)
        private
        view
        returns (Poll storage poll)
    {
        poll = _polls[governor][token][scope];
        if (!poll.closed) revert PollNotClosed(governor, token, scope);
        if (poll.isFinal) revert TallyAlreadyFinal(governor, token, scope);
    }

    function _verifyFinal(
        Poll storage poll,
        address governor,
        address token,
        uint256 scope,
        uint64[] memory counts,
        uint8 winner,
        bytes calldata proof
    ) private view {
        Batch memory b = Batch(poll.ballotCount - poll.processed, true, winner, poll.chain, 0);
        bytes32[] memory pi = _publicInputs(poll, pollId(governor, token, scope), b, counts);
        if (!tallyVerifier.verify(proof, pi)) revert InvalidTallyProof();
    }

    /// @dev The tally circuit's public inputs, in its parameter order then its return values:
    ///      poll_id, pk_x, pk_y, option_count, outcome, min_counted, min_weight, min_ballots,
    ///      chain_in, count, state_in, finalize | chain_out, state_out, counts_out[32], winner.
    function _publicInputs(Poll storage poll, uint256 id, Batch memory b, uint64[] memory counts)
        private
        view
        returns (bytes32[] memory pi)
    {
        pi = new bytes32[](NUM_PUBLIC_INPUTS);
        Key storage key = keys[poll.keyId];
        pi[0] = bytes32(id);
        pi[1] = bytes32(key.x);
        pi[2] = bytes32(key.y);
        pi[3] = bytes32(uint256(poll.optionCount));
        pi[4] = bytes32(uint256(poll.outcomeOnly ? 1 : 0));
        pi[5] = bytes32(uint256(poll.minCounted));
        pi[6] = bytes32(uint256(poll.minWeight));
        pi[7] = bytes32(uint256(poll.minBallots));
        pi[8] = bytes32(poll.processed == 0 ? id : poll.cursor);
        pi[9] = bytes32(uint256(b.count));
        pi[10] = bytes32(poll.state);
        pi[11] = bytes32(uint256(b.finalize ? 1 : 0));
        pi[12] = bytes32(b.chainOut);
        pi[13] = bytes32(b.stateOut);
        for (uint256 i; i < counts.length; ++i) {
            pi[14 + i] = bytes32(uint256(counts[i]));
        }
        pi[46] = bytes32(uint256(b.winner));
    }

    // ---- views

    /// @notice Field-element id of a poll; also the seed of its hash chain and part of every
    ///         ballot's keystream.
    function pollId(address governor, address token, uint256 scope) public view returns (uint256) {
        return uint256(keccak256(abi.encode(block.chainid, address(this), governor, token, scope)))
            % R;
    }

    /// @notice What the key holder needs to prove the next batch of a poll.
    function tallyCursor(address governor, address token, uint256 scope)
        external
        view
        returns (
            uint32 keyId,
            uint32 ballots,
            uint32 processed,
            uint256 chainIn,
            uint256 stateIn,
            uint256 chainHead
        )
    {
        Poll storage poll = _polls[governor][token][scope];
        uint256 id = pollId(governor, token, scope);
        return (
            poll.keyId,
            poll.ballotCount,
            poll.processed,
            poll.processed == 0 ? id : poll.cursor,
            poll.state,
            poll.ballotCount == 0 ? id : poll.chain
        );
    }

    /// @inheritdoc IOutcomeVotingScheme
    function outcomeOf(address governor, address token, uint256 scope)
        external
        view
        returns (bool isFinal, uint8 winner)
    {
        Poll storage poll = _polls[governor][token][scope];
        if (!poll.outcomeOnly) return (false, NO_WINNER);
        return (poll.isFinal, poll.isFinal ? poll.winner : NO_WINNER);
    }

    /// @inheritdoc IVotingScheme
    function tallyOf(address governor, address token, uint256 scope)
        external
        view
        returns (bool isFinal, uint64[] memory counts)
    {
        Poll storage poll = _polls[governor][token][scope];
        if (poll.outcomeOnly) return (false, poll.counts);
        if (poll.isFinal && poll.counts.length == 0) return (true, new uint64[](poll.optionCount));
        return (poll.isFinal, poll.counts);
    }

    /// @inheritdoc IVotingScheme
    function hasVoted(address governor, address token, uint256 scope, address voter)
        external
        view
        returns (bool)
    {
        return _polls[governor][token][scope].voted[voter];
    }

    /// @inheritdoc IVotingScheme
    function ballotCount(address governor, address token, uint256 scope)
        external
        view
        returns (uint256)
    {
        return _polls[governor][token][scope].ballotCount;
    }

    /// @inheritdoc IVotingScheme
    function isOpen(address governor, address token, uint256 scope) external view returns (bool) {
        Poll storage poll = _polls[governor][token][scope];
        return poll.opened && !poll.closed;
    }

    /// @inheritdoc IVotingScheme
    function isClosed(address governor, address token, uint256 scope) external view returns (bool) {
        return _polls[governor][token][scope].closed;
    }

    /// @inheritdoc IVotingScheme
    function optionCountOf(address governor, address token, uint256 scope)
        external
        view
        returns (uint8)
    {
        return _polls[governor][token][scope].optionCount;
    }

    // ---- internal

    /// @dev `circuits/voting/lib` `chain_step`.
    function _chainStep(uint256 prev, address voter, uint64 weight, uint256 ex, uint256 ey, uint256 c)
        internal
        view
        returns (uint256)
    {
        return ballotChain.step(prev, voter, weight, ex, ey, c);
    }

    /// @dev Canonical coordinates of a Grumpkin point (`y^2 = x^3 - 17 mod r`). The point at
    ///      infinity has no affine coordinates, and (0, 0) is not on the curve.
    function _onCurve(uint256 x, uint256 y) internal pure returns (bool) {
        if (x >= R || y >= R) return false;
        return mulmod(y, y, R) == addmod(mulmod(mulmod(x, x, R), x, R), R - 17, R);
    }

    function _minVotersOf(address governor) private view returns (uint32) {
        (bool ok, bytes memory ret) =
            governor.staticcall(abi.encodeCall(IMinVotersGovernor.minVoters, ()));
        if (!ok || ret.length < 32) return 1;
        uint256 v = abi.decode(ret, (uint256));
        // forge-lint: disable-next-line(unsafe-typecast)
        return v > type(uint32).max ? type(uint32).max : uint32(v);
    }
}
