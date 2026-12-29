import {
  encodeFunctionData,
  keccak256,
  parseAbi,
  parseEventLogs,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type TransactionReceipt,
} from "viem";
import type {
  DiamondDeployment,
  FacetReplacement,
  PreparedUpgrade,
} from "./types.js";

export const upgradeAbi = parseAbi([
  "function upgradeDiamond(address[],(address oldFacet,address newFacet)[],address[],address,bytes,bytes32,bytes)",
  "event FacetAdded(address indexed facet)",
  "event FacetReplaced(address indexed oldFacet,address indexed newFacet)",
  "event FacetRemoved(address indexed facet)",
  "event DiamondDelegateCall(address indexed delegate,bytes data)",
  "event DiamondMetadata(bytes32 indexed tag,bytes data)",
]);

export interface UpgradeActions {
  added: Address[];
  replaced: FacetReplacement[];
  removed: Address[];
  delegate: Address;
  calldata: Hex;
}

// Commit both records (including the storage baseline) and the canonical call
// to the metadata tag. The approval and execution may be separate transactions.
export function preparedCall(
  expected: DiamondDeployment,
  proposed: DiamondDeployment,
  actions: UpgradeActions,
) {
  const { added, replaced, removed, delegate, calldata } = actions;
  const args = [added, replaced, removed, delegate, calldata] as const;
  const unsigned = encodeFunctionData({
    abi: upgradeAbi,
    functionName: "upgradeDiamond",
    args: [...args, zeroHash, "0x"],
  });
  const tag = keccak256(toHex(JSON.stringify([expected, proposed, unsigned])));
  return {
    abi: upgradeAbi,
    functionName: "upgradeDiamond",
    args: [...args, tag, "0x"],
  } as const;
}

// A multisig receipt's outer call is to the owner contract. Reconstruct the
// inner upgrade from the events emitted at the Diamond, including the migration.
export function verifyExecution(
  proposal: PreparedUpgrade,
  receipt: TransactionReceipt,
): UpgradeActions {
  if (receipt.status !== "success")
    throw new Error("Governance transaction failed");
  const actions: UpgradeActions = {
    added: [],
    replaced: [],
    removed: [],
    delegate: zeroAddress,
    calldata: "0x",
  };
  const events = parseEventLogs({
    abi: upgradeAbi,
    logs: receipt.logs.filter(
      (log) => log.address.toLowerCase() === proposal.target.toLowerCase(),
    ),
  });
  let tag: Hex | undefined;
  for (const event of events) {
    switch (event.eventName) {
      case "FacetAdded":
        actions.added.push(event.args.facet);
        break;
      case "FacetReplaced":
        actions.replaced.push(event.args);
        break;
      case "FacetRemoved":
        actions.removed.push(event.args.facet);
        break;
      case "DiamondDelegateCall":
        if (actions.delegate !== zeroAddress)
          throw new Error("Multiple migration events");
        actions.delegate = event.args.delegate;
        actions.calldata = event.args.data;
        break;
      case "DiamondMetadata":
        if (tag !== undefined || event.args.data !== "0x")
          throw new Error("Unexpected upgrade metadata");
        tag = event.args.tag;
        break;
    }
  }
  const call = preparedCall(proposal.expected, proposal.proposed, actions);
  if (tag !== call.args[5] || proposal.data !== encodeFunctionData(call)) {
    throw new Error(
      "Receipt does not match the prepared upgrade and deployment records",
    );
  }
  return actions;
}
