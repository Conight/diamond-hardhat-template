import { task } from "hardhat/config";
import type { NewTaskActionFunction } from "hardhat/types/tasks";

/** Shared CLI contract for any project's diamond task. */
export function diamondTask(
  name: string,
  description: string,
  action: () => Promise<{ default: NewTaskActionFunction }>,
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
    .setAction(action)
    .build();
}
