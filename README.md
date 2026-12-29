# Diamond Hardhat Template

A Hardhat 3 and Viem template for **ERC-8153 Facet-Based Diamonds**, built on [Perfect-Abstractions/Compose](https://github.com/Perfect-Abstractions/Compose).

The vendored Solidity library is copied from upstream commit [`01a15d89d8d6b122a8330f9fd0dce093d55ff344`](https://github.com/Perfect-Abstractions/Compose/tree/01a15d89d8d6b122a8330f9fd0dce093d55ff344/src) (2026-12-29, package version **0.0.7**), synchronized on 2026-12-30. All 121 upstream Solidity files are copied verbatim, including the ERC-4626 vault facets, modules, and example. The snapshot includes changes not yet published in the npm package. Provenance is recorded in [`contracts/lib/upstream.json`](contracts/lib/upstream.json). Compose is still an early-stage library; this template does not constitute a security audit.

Credit for the core contracts and architecture belongs to **Perfect Abstractions, the Compose contributors, and [Nick Mudge](https://github.com/mudgen)**, creator of the Diamond standards. This repository supplies the Hardhat integration, custom NFT example, deployment tooling, and tests.

## Requirements

- Node.js **26.15.1+** (LTS; `.node-version` pins the tested version)
- pnpm **12.31.0**
- Solidity 0.9.0 is downloaded by Hardhat. Both compiler profiles use the optimizer, viaIR, and the Prague EVM target, matching the upstream EVM requirement.

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm typecheck
pnpm lint
```

Run `pnpm build` before type checking a fresh checkout. Hardhat generates the typed contract ABIs used by the orchestrator and tests. Use `pnpm exec hardhat build --build-profile production` for the production profile.

## Local deployment

Start a persistent development chain in one terminal:

```bash
pnpm hardhat node
```

Deploy from another terminal:

```bash
pnpm hardhat customNFT --deploy --network localhost
```

The task executes each facet's `exportSelectors()` through a read-only `eth_call`, checks the plan, and asks for confirmation **before sending transactions**. It then deploys the facets and diamond, runs the configured migration, and saves `deployment/localhost/CustomNFTDiamond.json`.

`LOCALHOST_RPC_URL` can override the local endpoint. For other chains, configure the network and wallet in `hardhat.config.ts`. The example in `config/customNFT.ts` defines the same facets and migration for every network and has no default recipient address.

Use a persistent network for deployments you intend to upgrade. The in-process `hardhatMainnet` and `hardhatOp` networks are fresh on each command. If you restart a local node, remove its obsolete deployment record before deploying again.

Preview either operation with `--plan`. Planning requires only a public RPC client. It checks selectors, the constructor interface, routing, bytecode differences, and pending migrations without sending transactions or writing deployment records. It does not simulate application behavior or the full migration against the proposed facet set. Use `--yes` for an explicitly approved noninteractive execution. `--plan` and `--yes` are mutually exclusive.

```bash
pnpm hardhat customNFT --deploy --plan --network localhost
pnpm hardhat customNFT --upgrade --plan --network localhost
```

Register a project with `diamondTask(name, description, config)` from `tasks/diamond.ts`. Hardhat infers the argument types from the task flags. Scripts can pass `{ mode: "plan" }` or `{ mode: "execute", confirm }` to either operation. The upgrade API also accepts `{ mode: "prepare", onPrepared, confirm }`. Omitting `confirm` enables the interactive prompt for transactions.

## Facet-based upgrades

```bash
pnpm hardhat customNFT --upgrade --network localhost
```

The task reads `facets()` from the diamond and checks it against the saved record. It compares deployed bytecode with the local artifacts and plans whole-facet additions, replacements, and removals. Unchanged facets are reused.

The on-chain interface is:

```solidity
struct FacetReplacement {
  address oldFacet;
  address newFacet;
}

function upgradeDiamond(
  address[] calldata addFacets,
  FacetReplacement[] calldata replaceFacets,
  address[] calldata removeFacets,
  address delegate,
  bytes calldata delegateCalldata,
  bytes32 tag,
  bytes calldata metadata
) external;
```

Replacing a facet automatically adds its new selectors, reroutes retained selectors, and removes selectors no longer exported. The diamond emits `FacetAdded`, `FacetReplaced`, and `FacetRemoved` events.

For a renamed facet, declare its predecessor explicitly:

```ts
return {
  ...customNFTConfig,
  facets: customNFTConfig.facets.map((name) =>
    name === "CustomNFTFacet" ? "CustomNFTFacetV2" : name,
  ),
  replacements: { CustomNFTFacetV2: "CustomNFTFacet" },
};
```

The mapping can remain after the replacement. Splitting or merging facets with overlapping selectors requires deliberately staged upgrades: upstream applies additions, then replacements, then removals, and rejects taking selectors from an unrelated facet.

Without either flag, `pnpm hardhat customNFT --network localhost` deploys when no record exists and upgrades otherwise. `--deploy` refuses to overwrite an existing record.

## Writing facets

Every configured facet must implement a pure discovery function returning **packed bytes**, not `bytes4[]`:

```solidity
function exportSelectors() external pure returns (bytes memory) {
  return bytes.concat(this.mint.selector, this.totalSupply.selector);
}
```

Only export functions that should be callable through the diamond. Never export `exportSelectors()` itself. Selectors must be unique within each facet and across the configured diamond. Facets must have deployable, linked bytecode and require no constructor arguments.

The NFT example includes the inspect and upgrade facets, separate Owner Data/Transfer/Renounce facets, ERC165, ERC721 metadata/data/transfer/approval/burn facets, and custom minting. NFT burning uses `burn(uint256)` and `burnBatch(uint256[])`. `totalSupply()` in the custom example counts tokens ever minted and does not decrease after a burn.

## Migrations

`CustomNFTMigrationFacet` demonstrates the migration interface:

- `migrationId()`: a unique `bytes32` ID for this version.
- `isMigrationCompleted(bytes32)`: reads the diamond's completion mapping.
- `migrate()` verifies the diamond owner and records completion after initialization.

Give each migration a unique ID and put its initialization logic in `migrate`. Supply `migration.args` as a positional array matching the ABI. The example uses `args: []`. The `MigrationV2Facet` test fixture takes one struct and uses `args: [{ mintTo: recipient }]`.

The orchestrator reads the **new facet's ID**, checks it against diamond storage, and delegates directly to the selected migration facet. It supports migration-only upgrades and skips completed migrations. Facet changes and migration execute atomically in the same upgrade transaction.

Initial deployment and its migration are separate transactions. The diamond address is saved before migration execution, so a failed initial migration can be retried with `--upgrade`. The migration facet is mounted automatically, and its public `migrate` entry point is owner-protected.

## Storage checks

A fresh deployment saves a storage baseline from the compiler AST in its deployment record. The orchestrator checks it before confirmation or facet deployment, including for `--plan` and `--prepare`. A missing, empty or malformed baseline stops the operation before RPC access. The checker reads each selected artifact’s `buildInfoId` and `inputSourceName` to locate the exact compiler output.

The check covers the selected facets and their transitive Solidity imports. Root structs ending in `Storage` can append fields. Existing fields, nested structs, enums and recognized slot bindings must stay compatible. For the Compose pattern of assigning a constant to a local variable and then setting a returned pointer's `.slot`, the checker also compares layouts by slot across renamed facets. It recognizes literal 32-byte slots and hashes of string literals. Removing a facet retains its baseline because its state remains in the Diamond.

This check is conservative. Review arbitrary assembly, indirect storage aliases, user-defined value types and ordinary state variables separately. The baseline does not prove that a migration preserves application invariants.

## Governed upgrades

When a multisig or timelock owns the Diamond, a deployment wallet can prepare an upgrade without holding the owner's signing authority.

```sh
pnpm exec hardhat customNFT --upgrade --plan --network localhost
pnpm exec hardhat customNFT --upgrade --prepare --network localhost
```

1. Review the plan. Preparation deploys changed facets, simulates the final call as the current owner and writes `deployment/localhost/CustomNFTDiamond.proposal.json`. The current routing and deployment record stay unchanged.
2. Review the proposal's chain ID, target, calldata and expected changes. Submit its `target` and `data` through the owner contract with zero value. Keep the proposal file intact. Each execution transaction should contain just one upgrade for this Diamond.
3. After execution, use the transaction hash of the **execution**, not an approval or queue transaction.

```sh
pnpm exec hardhat customNFT --finalize 0xEXECUTED_TRANSACTION_HASH --network localhost
```

Finalization checks the chain, target and previous deployment record. It reconstructs the facet changes and migration from the Diamond's events, checks the metadata tag against the calldata and both records, and verifies live routing before saving. The CLI then archives the proposal under the network's `proposals/` directory. Wagmi ignores pending and archived proposals. An existing pending proposal blocks another preparation. If it is abandoned, cancel any outstanding governance operation and move the file aside before preparing again.

The library exports `PreparedUpgrade` and `finalizePreparedUpgrade` for scripted workflows. The optional [TimelockCouncil](contracts/governance/TimelockCouncil.sol) accepts 2–9 distinct members, requires at least two approvals, and supports a delay of one hour to 30 days. Members approve the same target, value, calldata and salt. The delay starts at the threshold. Any member can veto a pending operation. Anyone can execute it once ready. Reconfiguration goes through the same delayed process and invalidates earlier operations. The example council has local integration tests and has not been independently audited.

## Selectors and frontend ABI

```bash
# Optional diagnostic index; deployment does not depend on this file.
pnpm selectors

# Generate abi.ts after a successful deployment.
pnpm generate
```

The selector index is rebuilt from actual facet exports using a simulated local chain. Interfaces and test fixtures are excluded. It is not used as an input to on-chain upgrades.

Wagmi uses each deployment record's chain ID, current facet list, and exported selectors. It excludes discovery functions and unexported helpers, includes the new events, and preserves tuple overloads. Multiple chains contribute to the generated combined ABI; callers should use functions supported by their target deployment.

The orchestrator and Wagmi share the [deployment schema](scripts/libraries/records.ts). Every record requires `standard: "ERC-8153"`, the chain ID, diamond and owner addresses, block details, active facets, exported functions, a storage baseline, and upgrade history. Function signatures must match their routed selectors. The same rules apply to both records in a governance proposal. Upgrade timestamps come from the execution block.

## Project layout

- `contracts/lib/`: unchanged upstream Compose sources and provenance.
- `contracts/governance/`: optional project-owned multisig timelock.
- `contracts/customNFT/`: the custom diamond, mint facet, and example migration.
- `contracts/test/`, `test/`: EVM integration fixtures and tests.
- `config/`: facet and migration configuration.
- `scripts/libraries/`: selector discovery, facet diffing, transaction execution, records, and ABI assembly.
- `tasks/`: Hardhat deploy/upgrade and selector-index tasks.
- `deployment/`: generated per-network deployment records.

`pnpm prettier` formats project-owned code; vendored Compose files retain upstream formatting. `pnpm test` covers deployment, NFT operations, facet replacement/addition/removal, state preservation, authorization, selector conflicts, migration versions, rollback, storage checks, governed upgrades, and ABI generation.

## License

MIT. Preserve upstream notices and attribution when redistributing the library.
