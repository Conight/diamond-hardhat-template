export {
  deployDiamond,
  upgradeDiamond,
  deployOrUpgrade,
  finalizePreparedUpgrade,
} from "./diamond.js";
export type {
  DiamondConfig,
  Selector,
  MigrationConfig,
  OperationOptions,
  UpgradeOptions,
} from "./types.js";
export type {
  DiamondDeployment,
  DeploymentFunction,
  DeploymentFacet,
  UpgradeRecord,
  FacetReplacement,
  PreparedUpgrade,
  StorageSnapshot,
} from "./records.js";
export { computeDiamondDiff } from "./diffing.js";
export {
  deploymentExists,
  getDeploymentPath,
  loadDeployment,
  saveDeployment,
} from "./deployment.js";
export { inspectFacetArtifact, unpackSelectors } from "./selectors.js";
export { confirmChanges, displayChanges } from "./prompts.js";
