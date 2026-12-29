import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  DiamondConfig,
  OperationOptions,
  OperationPlan,
} from "../scripts/libraries/types.js";
import { task } from "hardhat/config";

/** Shared CLI contract for any project's diamond task. */
export function diamondTask(
  name: string,
  description: string,
  config: DiamondConfig,
) {
  return task(name, description)
    .addOption({
      name: "finalize",
      description:
        "Verify an executed governance transaction hash and finalize the prepared deployment record",
      defaultValue: "",
    })
    .addFlag({ name: "deploy", description: "Deploy a new diamond" })
    .addFlag({
      name: "prepare",
      description:
        "Deploy facets and export governance calldata without changing diamond routing",
    })
    .addFlag({ name: "upgrade", description: "Upgrade the recorded diamond" })
    .addFlag({
      name: "plan",
      description: "Show the plan without sending transactions",
    })
    .addFlag({
      name: "yes",
      description: "Explicitly approve transactions without prompting",
    })
    .setInlineAction(async (args, hre) => {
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
      const { hashSchema } = await import("../scripts/libraries/records.js");
      const hash = args.finalize ? hashSchema.parse(args.finalize) : undefined;
      const {
        deployDiamond,
        upgradeDiamond,
        deployOrUpgrade,
        displayChanges,
        finalizePreparedUpgrade,
        getDeploymentPath,
      } = await import("../scripts/libraries/index.js");
      await hre.tasks.getTask("build").run();
      const connection = await hre.network.create();
      try {
        const { viem, networkName } = connection;
        const file = getDeploymentPath(networkName, config.name).replace(
          /\.json$/,
          ".proposal.json",
        );
        if (hash) {
          const proposal: unknown = JSON.parse(await readFile(file, "utf8"));
          const archive = path.join(path.dirname(file), "proposals");
          await mkdir(archive, { recursive: true });
          await finalizePreparedUpgrade(
            viem,
            networkName,
            config.name,
            proposal,
            hash,
          );
          await rename(file, path.join(archive, `${config.name}.${hash}.json`));
          console.log(
            "Governance upgrade verified. Record finalized and proposal archived.",
          );
          return;
        }
        if (args.prepare && existsSync(file))
          throw new Error(
            `Pending proposal at ${file}. Finalize it or move it aside before preparing another.`,
          );
        const confirm = args.yes
          ? async (plan: OperationPlan) => {
              displayChanges(plan);
              return true;
            }
          : undefined;
        if (args.prepare) {
          const result = await upgradeDiamond(viem, networkName, config, {
            mode: "prepare",
            confirm,
            onPrepared: async (proposal) => {
              await writeFile(file, JSON.stringify(proposal, null, 2) + "\n", {
                flag: "wx",
              });
              console.log(`Prepared governance proposal: ${file}`);
            },
          });
          if (!result) console.log("Operation cancelled.");
          return;
        }
        const options: OperationOptions = args.plan
          ? { mode: "plan" }
          : { mode: "execute", confirm };
        const operation = args.deploy
          ? deployDiamond
          : args.upgrade
            ? upgradeDiamond
            : deployOrUpgrade;
        const result = await operation(viem, networkName, config, options);
        if (args.plan)
          console.log(
            "Plan complete. No transactions sent or deployment records written.",
          );
        else if (!result) console.log("Operation cancelled.");
        else console.log(`${config.name} ready at ${result.diamondAddress}`);
      } finally {
        await connection.close();
      }
    })
    .build();
}
