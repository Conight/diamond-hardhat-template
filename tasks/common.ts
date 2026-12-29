import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  deployDiamond,
  upgradeDiamond,
  deployOrUpgrade,
  displayChanges,
  finalizePreparedUpgrade,
  getDeploymentPath,
  type DiamondConfig,
  type OperationOptions,
  type PreparedUpgrade,
} from "../scripts/libraries/index.js";
import type { HardhatRuntimeEnvironment } from "hardhat/types/hre";
import type { TaskArguments } from "hardhat/types/tasks";

/** Generic deploy/upgrade task action, shared by all diamond projects. */
export function createDiamondTask(
  getConfig: (networkName: string) => DiamondConfig,
) {
  return async function diamondTask(
    args: TaskArguments,
    hre: HardhatRuntimeEnvironment,
  ): Promise<void> {
    if (
      args.finalize &&
      (args.deploy || args.upgrade || args.plan || args.prepare || args.yes)
    )
      throw new Error(
        "Finalize only verifies an executed transaction; do not combine it with transaction flags",
      );
    if (args.deploy && args.upgrade)
      throw new Error("Cannot specify both --deploy and --upgrade");
    if (args.prepare && (args.plan || args.deploy))
      throw new Error(
        "Prepare requires an upgrade and cannot be combined with plan",
      );
    if (args.plan && args.yes)
      throw new Error("Cannot specify both --plan and --yes");
    await hre.tasks.getTask("compile").run();
    const connection = await hre.network.create();
    try {
      const { viem, networkName } = connection;
      const config = getConfig(networkName);
      const file = getDeploymentPath(networkName, config.name).replace(
        /\.json$/,
        ".proposal.json",
      );
      if (args.finalize) {
        if (!/^0x[0-9a-fA-F]{64}$/.test(String(args.finalize)))
          throw new Error("Invalid transaction hash");
        const proposal = JSON.parse(
          await readFile(file, "utf8"),
        ) as PreparedUpgrade;
        const archive = path.join(path.dirname(file), "proposals");
        await mkdir(archive, { recursive: true });
        await finalizePreparedUpgrade(
          viem,
          networkName,
          config.name,
          proposal,
          String(args.finalize) as `0x${string}`,
        );
        await rename(
          file,
          path.join(archive, `${config.name}.${args.finalize}.json`),
        );
        console.log(
          "Governance upgrade verified. Record finalized and proposal archived.",
        );
        return;
      }
      if (args.prepare && existsSync(file))
        throw new Error(
          `Pending proposal at ${file}. Finalize it or move it aside before preparing another.`,
        );
      const options: OperationOptions = {
        dryRun: Boolean(args.plan),
        prepareOnly: Boolean(args.prepare),
        onPrepared: async (proposal) => {
          await writeFile(file, JSON.stringify(proposal, null, 2) + "\n", {
            flag: "wx",
          });
          console.log(`Prepared governance proposal: ${file}`);
        },
        confirm: args.yes
          ? async (plan) => {
              displayChanges(plan);
              return true;
            }
          : undefined,
      };
      const operation = args.deploy
        ? deployDiamond
        : args.upgrade || args.prepare
          ? upgradeDiamond
          : deployOrUpgrade;
      const result = await operation(viem, networkName, config, options);
      if (args.plan)
        console.log(
          "Plan complete. No transactions sent or deployment records written.",
        );
      else if (!result) console.log("Operation cancelled.");
      else if (!args.prepare)
        console.log(`${config.name} ready at ${result.diamondAddress}`);
    } finally {
      await connection.close();
    }
  };
}
