/** ERC-8153 orchestration: plan, confirm, transact, verify, persist. */
import {
  type Hash,
  encodeFunctionData,
  toFunctionSelector,
  zeroAddress,
  type Address,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import { artifacts } from "hardhat";
import type { NetworkConnection } from "hardhat/types/network";
import { computeDiamondDiff, assertDeploymentMatchesChain } from "./diffing.js";
import {
  deploymentExists,
  loadDeployment,
  saveDeployment,
} from "./deployment.js";
import {
  buildDeploymentFunctions,
  deployDiamondContract,
  deployFacets,
  executeDiamondUpgrade,
  prepareMigration,
  readOnChainFacets,
  validateDiamondArtifact,
} from "./executor.js";
import {
  storageSnapshot,
  assertStorageCompatible,
  retainRetiredStorage,
} from "./storage.js";
import {
  preparedCall,
  verifyExecution,
  type UpgradeActions,
} from "./governance.js";
import { getAbiFunctions, inspectFacetArtifact } from "./selectors.js";
import { confirmChanges, displayChanges } from "./prompts.js";
import type {
  DiamondConfig,
  FacetArtifact,
  OperationOptions,
  UpgradeOptions,
  OperationPlan,
} from "./types.js";

import {
  deploymentSchema,
  proposalSchema,
  type DiamondDeployment,
} from "./records.js";
type ViemConnection = NetworkConnection<"generic">["viem"];
export interface DiamondOperationResult {
  readonly diamondAddress: Address;
  readonly deployment: DiamondDeployment;
}

async function inspectConfiguredFacets(
  client: PublicClient,
  config: DiamondConfig,
): Promise<FacetArtifact[]> {
  const names = [...config.facets];
  if (config.migration && !names.includes(config.migration.facetName))
    names.push(config.migration.facetName);
  const facets = await Promise.all(
    names.map((name) => inspectFacetArtifact(client, name)),
  );
  const selectors = new Set(facets.flatMap((f) => f.selectors));
  for (const name of [
    "DiamondInspectFacet",
    "OwnerDataFacet",
    "DiamondUpgradeFacet",
  ] as const) {
    const { abi } = await artifacts.readArtifact(name);
    for (const fn of getAbiFunctions(abi)) {
      if (
        fn.name !== "exportSelectors" &&
        !selectors.has(toFunctionSelector(fn))
      )
        throw new Error(`Configured diamond must expose ${fn.name}`);
    }
  }
  return facets;
}

export async function deployDiamond(
  viem: ViemConnection,
  networkName: string,
  config: DiamondConfig,
  options: OperationOptions = { mode: "execute" },
): Promise<DiamondOperationResult | undefined> {
  if (options.mode !== "plan" && options.mode !== "execute")
    throw new Error("Deployment requires plan or execute mode");
  if (await deploymentExists(networkName, config.name)) {
    throw new Error(
      `Deployment already exists for ${config.name} on ${networkName}; use upgrade or a new deployment name`,
    );
  }
  const client = await viem.getPublicClient();
  const artifact = await validateDiamondArtifact(config.name);
  const local = await inspectConfiguredFacets(client, config);
  const storage = await storageSnapshot(local.map((f) => f.contractName));
  const diff = await computeDiamondDiff(
    client,
    local,
    undefined,
    [],
    config.replacements,
  );
  const migration = await prepareMigration(client, config.migration, local);
  const plan: OperationPlan = {
    diff,
    action: "deploy",
    migration: migration.willExecute ? config.migration?.facetName : undefined,
  };
  if (options.mode === "plan") {
    displayChanges(plan);
    return;
  }
  const wallet = await deploymentWallet(viem);
  if (!(await (options.confirm ?? confirmChanges)(plan))) return;
  const facets = await deployFacets(client, wallet, local);
  const receipt = await deployDiamondContract(
    client,
    wallet,
    artifact,
    Object.values(facets).map((f) => f.address),
    wallet.account.address,
  );
  let deployment: DiamondDeployment = {
    storage,
    standard: "ERC-8153",
    chainId: await client.getChainId(),
    diamond: receipt.address,
    owner: wallet.account.address,
    blockNumber: receipt.blockNumber.toString(),
    blockHash: receipt.blockHash,
    functions: buildDeploymentFunctions(local),
    facets,
    upgradeHistory: [],
  };
  // Persist the deployment before the separate migration transaction, so a
  // failed migration can be retried with --upgrade without losing the address.
  await saveDeployment(networkName, config.name, deployment);
  assertDeploymentMatchesChain(
    deployment,
    await readOnChainFacets(client, receipt.address),
  );
  if (migration.willExecute && config.migration) {
    const actions = {
      added: [],
      replaced: [],
      removed: [],
      delegate: facets[config.migration.facetName].address,
      calldata: migration.calldata,
    };
    const result = await executeDiamondUpgrade(
      client,
      wallet,
      receipt.address,
      actions,
    );
    deployment = await recordUpgrade(
      client,
      networkName,
      config.name,
      deployment,
      actions,
      result,
    );
  }
  console.log(`Deployment complete: ${receipt.address}`);
  return { diamondAddress: receipt.address, deployment };
}

export async function upgradeDiamond(
  viem: ViemConnection,
  networkName: string,
  config: DiamondConfig,
  options: UpgradeOptions = { mode: "execute" },
): Promise<DiamondOperationResult | undefined> {
  if (options.mode === "prepare") {
    if (typeof options.onPrepared !== "function")
      throw new Error("Preparation requires an onPrepared callback");
  } else if (options.mode !== "plan" && options.mode !== "execute")
    throw new Error("Upgrade requires plan, execute or prepare mode");
  const existing = await loadDeployment(networkName, config.name);
  const client = await viem.getPublicClient();
  if (existing.chainId !== (await client.getChainId()))
    throw new Error("Deployment chain ID does not match connected network");
  const onChain = await readOnChainFacets(client, existing.diamond);
  const local = await inspectConfiguredFacets(client, config);
  const currentStorage = await storageSnapshot(
    local.map((f) => f.contractName),
  );
  const storage = retainRetiredStorage(existing.storage, currentStorage);
  assertStorageCompatible(existing.storage, storage);
  const diff = await computeDiamondDiff(
    client,
    local,
    existing,
    onChain,
    config.replacements,
  );
  const migration = await prepareMigration(
    client,
    config.migration,
    local,
    existing.diamond,
    onChain,
  );
  const plan: OperationPlan = {
    diff,
    action: options.mode === "prepare" ? "prepare" : "upgrade",
    migration: migration.willExecute ? config.migration?.facetName : undefined,
  };
  if (options.mode === "plan") {
    displayChanges(plan);
    return;
  }
  const wallet = await deploymentWallet(viem);
  const owner = await readOwner(client, existing.diamond);
  if (
    options.mode === "execute" &&
    owner.toLowerCase() !== wallet.account.address.toLowerCase()
  )
    throw new Error("Deployment wallet is not the diamond owner");
  if (!diff.hasChanges && !migration.willExecute) {
    console.log("No facet changes or pending migration.");
    return { diamondAddress: existing.diamond, deployment: existing };
  }
  if (!(await (options.confirm ?? confirmChanges)(plan))) return;
  const deployed = await deployFacets(client, wallet, [
    ...diff.adds,
    ...diff.replaces.map((r) => r.next),
  ]);
  const facets = { ...deployed };
  for (const unchanged of diff.unchanged)
    facets[unchanged.contractName] = existing.facets[unchanged.contractName];
  const added = diff.adds.map((f) => deployed[f.contractName].address);
  const replaced = diff.replaces.map(({ previous, next }) => ({
    oldFacet: previous.address,
    newFacet: deployed[next.contractName].address,
  }));
  const removed = diff.removes.map((f) => f.address);
  // Refuse stale plans if another operator changed routing while confirmation or facet deployments were pending.
  assertDeploymentMatchesChain(
    existing,
    await readOnChainFacets(client, existing.diamond),
  );
  const delegate =
    migration.willExecute && config.migration
      ? facets[config.migration.facetName].address
      : zeroAddress;
  const proposed = deploymentSchema.parse({
    ...existing,
    storage,
    facets,
    functions: buildDeploymentFunctions(local),
  });
  const actions = {
    added,
    replaced,
    removed,
    delegate,
    calldata: migration.calldata,
  };
  if (options.mode === "prepare") {
    const { abi } = await artifacts.readArtifact("DiamondUpgradeFacet");
    const call = preparedCall(abi, existing, proposed, actions);
    await client.simulateContract({
      account: owner,
      address: existing.diamond,
      ...call,
    });
    await options.onPrepared({
      target: existing.diamond,
      chainId: existing.chainId,
      data: encodeFunctionData(call),
      expected: existing,
      proposed,
    });
    console.log(
      "Upgrade calldata prepared and simulated. Routing and deployment record unchanged.",
    );
    return { diamondAddress: existing.diamond, deployment: existing };
  }
  const receipt = await executeDiamondUpgrade(
    client,
    wallet,
    existing.diamond,
    actions,
  );
  const deployment = await recordUpgrade(
    client,
    networkName,
    config.name,
    proposed,
    actions,
    receipt,
  );
  console.log(`Upgrade complete: ${receipt.transactionHash}`);
  return { diamondAddress: existing.diamond, deployment };
}

export async function deployOrUpgrade(
  viem: ViemConnection,
  networkName: string,
  config: DiamondConfig,
  options: OperationOptions = { mode: "execute" },
): Promise<DiamondOperationResult | undefined> {
  return (await deploymentExists(networkName, config.name))
    ? upgradeDiamond(viem, networkName, config, options)
    : deployDiamond(viem, networkName, config, options);
}

/** Finalize only after governance actually executed this exact, successful upgrade transaction. */
export async function finalizePreparedUpgrade(
  viem: ViemConnection,
  networkName: string,
  name: string,
  input: unknown,
  hash: Hash,
) {
  const proposal = proposalSchema.parse(input);
  const existing = await loadDeployment(networkName, name);
  const client = await viem.getPublicClient();
  if (
    JSON.stringify(existing) !== JSON.stringify(proposal.expected) ||
    proposal.chainId !== existing.chainId ||
    proposal.chainId !== (await client.getChainId()) ||
    proposal.proposed.chainId !== existing.chainId ||
    proposal.proposed.diamond !== existing.diamond ||
    proposal.target.toLowerCase() !== existing.diamond.toLowerCase()
  )
    throw new Error("Stale or wrong-chain proposal");
  const receipt = await client.getTransactionReceipt({ hash });
  const { abi } = await artifacts.readArtifact("DiamondUpgradeFacet");
  const actions = verifyExecution(abi, proposal, receipt);
  assertStorageCompatible(existing.storage, proposal.proposed.storage);
  return recordUpgrade(
    client,
    networkName,
    name,
    proposal.proposed,
    actions,
    receipt,
  );
}

async function deploymentWallet(viem: ViemConnection) {
  const [wallet] = await viem.getWalletClients();
  if (!wallet) throw new Error("No deployment wallet configured");
  return wallet;
}

async function readOwner(client: PublicClient, address: Address) {
  const { abi } = await artifacts.readArtifact("OwnerDataFacet");
  return client.readContract({ address, abi, functionName: "owner" });
}

async function recordUpgrade(
  client: PublicClient,
  networkName: string,
  name: string,
  proposed: DiamondDeployment,
  actions: UpgradeActions,
  receipt: TransactionReceipt,
) {
  const { added, replaced, removed, delegate } = actions;
  const [routes, owner, block] = await Promise.all([
    readOnChainFacets(client, proposed.diamond),
    readOwner(client, proposed.diamond),
    client.getBlock({ blockHash: receipt.blockHash }),
  ]);
  assertDeploymentMatchesChain(proposed, routes);
  const deployment: DiamondDeployment = {
    ...proposed,
    owner,
    upgradeHistory: [
      ...proposed.upgradeHistory,
      {
        timestamp: new Date(Number(block.timestamp) * 1000).toISOString(),
        blockNumber: receipt.blockNumber.toString(),
        transactionHash: receipt.transactionHash,
        added,
        replaced,
        removed,
        migrationExecuted: delegate !== zeroAddress,
      },
    ],
  };
  await saveDeployment(networkName, name, deployment);
  return deployment;
}
