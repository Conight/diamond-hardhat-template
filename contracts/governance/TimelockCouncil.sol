// SPDX-License-Identifier: MIT
pragma solidity ^0.9.0;

/// @notice Small onchain multisig council with a mandatory execution delay.
/// Membership/threshold/delay changes themselves require a delayed council operation.
contract TimelockCouncil {
    mapping(address => bool) public member;
    address[] public members;
    uint256 public threshold;
    uint256 public delay;
    uint256 public epoch;
    struct Operation {
        uint256 approvals;
        uint256 readyAt;
        bool closed;
    }
    mapping(bytes32 => Operation) public operations;
    mapping(bytes32 => mapping(address => bool)) public approved;
    event Approved(bytes32 indexed id, address indexed member, address target, uint256 value, bytes data, bytes32 salt);
    event Queued(bytes32 indexed id, uint256 readyAt);
    event Cancelled(bytes32 indexed id);
    event Executed(bytes32 indexed id);
    event CouncilConfigured(uint256 epoch, address[] members, uint256 threshold, uint256 delay);
    constructor(address[] memory signers, uint256 required, uint256 wait) {
        _configure(signers, required, wait);
    }
    receive() external payable {}
    function operationId(
        address target,
        uint256 value,
        bytes calldata data,
        bytes32 salt
    ) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), epoch, target, value, keccak256(data), salt));
    }
    function approve(address target, uint256 value, bytes calldata data, bytes32 salt) external returns (bytes32 id) {
        require(member[msg.sender] && target != address(0), "Not council member or invalid target");
        id = operationId(target, value, data, salt);
        Operation storage op = operations[id];
        require(!op.closed && !approved[id][msg.sender], "Closed or already approved");
        approved[id][msg.sender] = true;
        op.approvals++;
        emit Approved(id, msg.sender, target, value, data, salt);
        if (op.approvals == threshold) {
            op.readyAt = block.timestamp + delay;
            emit Queued(id, op.readyAt);
        }
    }
    function cancel(bytes32 id) external {
        require(member[msg.sender] && operations[id].approvals != 0 && !operations[id].closed, "Cannot cancel");
        operations[id].closed = true;
        emit Cancelled(id);
    }
    function execute(address target, uint256 value, bytes calldata data, bytes32 salt) external returns (bytes memory) {
        bytes32 id = operationId(target, value, data, salt);
        Operation storage op = operations[id];
        require(!op.closed && op.readyAt > 0 && block.timestamp >= op.readyAt, "Not ready");
        op.closed = true;
        (bool ok, bytes memory result) = target.call{value: value}(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(result, 32), mload(result))
            }
        }
        emit Executed(id);
        return result;
    }
    function configure(address[] calldata signers, uint256 required, uint256 wait) external {
        require(msg.sender == address(this), "Council operation required");
        _configure(signers, required, wait);
    }
    function _configure(address[] memory signers, uint256 required, uint256 wait) internal {
        require(
            signers.length >= 2 &&
                signers.length <= 9 &&
                required >= 2 &&
                required <= signers.length &&
                wait >= 1 hours &&
                wait <= 30 days,
            "Invalid council"
        );
        for (uint256 i; i < members.length; i++) delete member[members[i]];
        delete members;
        for (uint256 i; i < signers.length; i++) {
            require(signers[i] != address(0) && signers[i] != address(this) && !member[signers[i]], "Invalid signer");
            member[signers[i]] = true;
            members.push(signers[i]);
        }
        threshold = required;
        delay = wait;
        epoch++;
        emit CouncilConfigured(epoch, signers, required, wait);
    }
    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return 0x150b7a02;
    }
}
