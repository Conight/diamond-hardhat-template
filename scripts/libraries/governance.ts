import type { ArtifactMap } from "hardhat/types/artifacts";
import {
  encodeFunctionData,
  keccak256,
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
} from "./records.js";

type UpgradeAbi = ArtifactMap["DiamondUpgradeFacet"]["abi"];

export interface UpgradeActions {
  added: Address[];
  replaced: FacetReplacement[];
  removed: Address[];
  delegate: Address;
  calldata: Hex;
}

export function upgradeCall(
  abi: UpgradeAbi,
  actions: UpgradeActions,
  tag: Hex = zeroHash,
) {
  const { added, replaced, removed, delegate, calldata } = actions;
  return {
    abi,
    functionName: "upgradeDiamond",
    args: [added, replaced, removed, delegate, calldata, tag, "0x"],
  } as const;
}

// Commit both records (including the storage baseline) and the canonical call
// to the metadata tag. The approval and execution may be separate transactions.
export function preparedCall(
  abi: UpgradeAbi,
  expected: DiamondDeployment,
  proposed: DiamondDeployment,
  actions: UpgradeActions,
) {
  const unsigned = encodeFunctionData(upgradeCall(abi, actions));
  const tag = keccak256(toHex(JSON.stringify([expected, proposed, unsigned])));
  return upgradeCall(abi, actions, tag);
}

// A multisig receipt's outer call is to the owner contract. Reconstruct the
// inner upgrade from the events emitted at the Diamond, including the migration.
export function verifyExecution(
  abi: UpgradeAbi,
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
    abi,
    logs: receipt.logs.filter(
      (log) => log.address.toLowerCase() === proposal.target.toLowerCase(),
    ),
  });
  let tag: Hex | undefined;
  for (const event of events) {
    switch (event.eventName) {
      case "FacetAdded":
        actions.added.push(event.args._facet);
        break;
      case "FacetReplaced":
        actions.replaced.push({
          oldFacet: event.args._oldFacet,
          newFacet: event.args._newFacet,
        });
        break;
      case "FacetRemoved":
        actions.removed.push(event.args._facet);
        break;
      case "DiamondDelegateCall":
        if (actions.delegate !== zeroAddress)
          throw new Error("Multiple migration events");
        actions.delegate = event.args._delegate;
        actions.calldata = event.args._delegateCalldata;
        break;
      case "DiamondMetadata":
        if (tag !== undefined || event.args._data !== "0x")
          throw new Error("Unexpected upgrade metadata");
        tag = event.args._tag;
        break;
    }
  }
  const call = preparedCall(abi, proposal.expected, proposal.proposed, actions);
  if (tag !== call.args[5] || proposal.data !== encodeFunctionData(call)) {
    throw new Error(
      "Receipt does not match the prepared upgrade and deployment records",
    );
  }
  return actions;
}
