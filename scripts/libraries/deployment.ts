/** ERC-8153 deployment records. */
import hre from "hardhat";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { deploymentSchema, type DiamondDeployment } from "./records.js";

export function getDeploymentPath(
  networkName: string,
  diamondName: string,
): string {
  return path.join(
    hre.config.paths.root,
    "deployment",
    networkName,
    `${diamondName}.json`,
  );
}
export async function deploymentExists(
  networkName: string,
  diamondName: string,
): Promise<boolean> {
  try {
    await fs.access(getDeploymentPath(networkName, diamondName));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
export async function loadDeployment(
  networkName: string,
  diamondName: string,
): Promise<DiamondDeployment> {
  const file = getDeploymentPath(networkName, diamondName);
  return deploymentSchema.parse(JSON.parse(await fs.readFile(file, "utf8")));
}
export async function saveDeployment(
  networkName: string,
  diamondName: string,
  deployment: DiamondDeployment,
): Promise<void> {
  const record = deploymentSchema.parse(deployment);
  const target = getDeploymentPath(networkName, diamondName);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(record, null, 2) + "\n");
  await fs.rename(temporary, target);
  console.log(`Deployment saved: ${target}`);
}
