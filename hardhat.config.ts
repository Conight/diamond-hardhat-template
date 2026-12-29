import hardhatToolboxViemPlugin from "@nomicfoundation/hardhat-toolbox-viem";
import { defineConfig, task } from "hardhat/config";
import { customNFTConfig } from "./config/customNFT.js";
import { diamondTask } from "./tasks/diamond.js";

const selectors = task("selectors", "Generate new selectors file")
  .setAction(() => import("./tasks/selectors.js"))
  .build();

// Diamond tasks
const customNFT = diamondTask(
  "customNFT",
  "Deploy & upgrade customNFT",
  customNFTConfig,
);

const compiler = {
  version: "0.9.0",
  settings: {
    evmVersion: "prague",
    optimizer: { enabled: true, runs: 999999 },
    viaIR: true,
  },
};

export default defineConfig({
  plugins: [hardhatToolboxViemPlugin],
  solidity: { profiles: { default: compiler, production: compiler } },
  networks: {
    localhost: {
      type: "http",
      url: process.env.LOCALHOST_RPC_URL ?? "http://127.0.0.1:8545",
    },
    hardhatMainnet: {
      type: "edr-simulated",
      chainType: "l1",
    },
    hardhatOp: {
      type: "edr-simulated",
      chainType: "op",
    },
  },
  tasks: [selectors, customNFT],
});
