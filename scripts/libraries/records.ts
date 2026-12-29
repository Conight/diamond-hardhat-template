/** Shared wire format for the orchestrator, governance and Wagmi. */
import { isAddress, toFunctionSelector, type Address, type Hex } from "viem";
import { z } from "zod";

const address = z.custom<Address>(
  (value) => typeof value === "string" && isAddress(value),
  "Invalid Ethereum address",
);
const hex = (pattern: RegExp) =>
  z.custom<Hex>(
    (value) => typeof value === "string" && pattern.test(value),
    "Invalid hexadecimal value",
  );
export const hashSchema = hex(/^0x[0-9a-fA-F]{64}$/);
const selector = hex(/^0x[0-9a-f]{8}$/);
const blockNumber = z.string().regex(/^(0|[1-9]\d*)$/);
const chainId = z.int().positive();
const name = z.string().min(1);

const facet = z.strictObject({
  address,
  selectors: z.array(selector).min(1).readonly(),
  blockNumber,
  blockHash: hashSchema,
  transactionHash: hashSchema,
  transactionIndex: z.int().nonnegative(),
  bytecodeHash: hashSchema,
  from: address,
});
const routedFunction = z.strictObject({
  selector,
  signature: name,
  contract: name,
});
const replacement = z.strictObject({ oldFacet: address, newFacet: address });
const upgrade = z.strictObject({
  timestamp: z.iso.datetime(),
  blockNumber,
  transactionHash: hashSchema,
  added: z.array(address),
  replaced: z.array(replacement),
  removed: z.array(address),
  migrationExecuted: z.boolean(),
});

export const storageSchema = z
  .strictObject({
    structs: z.record(
      name,
      z.strictObject({
        appendable: z.boolean(),
        fields: z.array(name).min(1),
      }),
    ),
    bindings: z.record(name, name),
  })
  .refine(
    ({ structs, bindings }) =>
      Object.keys(structs).length > 0 && Object.keys(bindings).length > 0,
    "Empty storage baseline",
  );

export const deploymentSchema = z
  .strictObject({
    standard: z.literal("ERC-8153"),
    chainId,
    diamond: address,
    owner: address,
    blockNumber,
    blockHash: hashSchema,
    storage: storageSchema,
    facets: z.record(name, facet),
    functions: z.array(routedFunction).min(1),
    upgradeHistory: z.array(upgrade),
  })
  .refine(({ facets, functions }) => {
    const addresses = new Set<string>();
    const routes = new Map<Hex, string>();
    for (const [contract, facet] of Object.entries(facets)) {
      const key = facet.address.toLowerCase();
      if (addresses.has(key)) return false;
      addresses.add(key);
      for (const selector of facet.selectors) {
        if (routes.has(selector)) return false;
        routes.set(selector, contract);
      }
    }
    for (const { selector, contract, signature } of functions) {
      if (
        routes.get(selector) !== contract ||
        toFunctionSelector(signature) !== selector
      )
        return false;
      routes.delete(selector);
    }
    return routes.size === 0;
  }, "Deployment facets and exported functions must describe the same unique routes");

export const proposalSchema = z.strictObject({
  target: address,
  data: hex(/^0x(?:[a-fA-F0-9]{2}){4,}$/),
  chainId,
  expected: deploymentSchema,
  proposed: deploymentSchema,
});

export type StorageSnapshot = z.infer<typeof storageSchema>;
export type DiamondDeployment = z.infer<typeof deploymentSchema>;
export type DeploymentFacet = z.infer<typeof facet>;
export type DeploymentFunction = z.infer<typeof routedFunction>;
export type FacetReplacement = z.infer<typeof replacement>;
export type UpgradeRecord = z.infer<typeof upgrade>;
export type PreparedUpgrade = z.infer<typeof proposalSchema>;
