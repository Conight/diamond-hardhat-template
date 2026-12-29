/** ERC-8153 deployment and upgrade types. */
import type { Abi, Address, Hex } from "viem";
import type { PreparedUpgrade } from "./records.js";
export type Selector = Hex;
export interface OnChainFacet {
  readonly facet: Address;
  readonly functionSelectors: readonly Selector[];
}
export interface FacetArtifact {
  readonly contractName: string;
  readonly abi: Abi;
  readonly bytecode: Hex;
  readonly deployedBytecode: Hex;
  readonly selectors: readonly Selector[];
}
export interface ExistingFacet {
  readonly contractName: string;
  readonly address: Address;
  readonly selectors: readonly Selector[];
}
export interface PlannedReplacement {
  readonly previous: ExistingFacet;
  readonly next: FacetArtifact;
}
export interface DiamondDiff {
  readonly adds: readonly FacetArtifact[];
  readonly replaces: readonly PlannedReplacement[];
  readonly removes: readonly ExistingFacet[];
  readonly unchanged: readonly ExistingFacet[];
  readonly hasChanges: boolean;
}
export interface MigrationConfig {
  readonly facetName: string;
  /** Positional arguments passed directly to the ABI encoder. */
  readonly args: readonly unknown[];
}
export interface DiamondConfig {
  readonly name: string;
  readonly facets: readonly string[];
  readonly migration?: MigrationConfig;
  /** Map a renamed/new contract name to the deployed name it replaces. */
  readonly replacements?: Readonly<Record<string, string>>;
}
export interface OperationPlan {
  readonly diff: DiamondDiff;
  readonly action: "deploy" | "upgrade" | "prepare";
  readonly migration?: string;
}
type Confirm = (plan: OperationPlan) => Promise<boolean>;
export type OperationOptions =
  { mode: "plan" } | { mode: "execute"; confirm?: Confirm };
export type UpgradeOptions =
  | OperationOptions
  | {
      mode: "prepare";
      confirm?: Confirm;
      onPrepared: (proposal: PreparedUpgrade) => Promise<void>;
    };
export interface SelectorInfo {
  readonly signature: string;
  readonly contracts: readonly string[];
}
export type SelectorMap = Record<string, SelectorInfo>;
