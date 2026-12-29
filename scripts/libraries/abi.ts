import { toFunctionSelector, type Abi, type AbiItem } from "viem";
import { formatAbiItem } from "viem/utils";
import type { Selector } from "./types.js";

/** Canonical signatures preserve tuple overloads across facets and chains. */
export function mergeAbis(abis: readonly Abi[]): Abi {
  const entries = new Map<string, AbiItem>();
  function add(item: AbiItem) {
    const key =
      item.type === "function" || item.type === "event" || item.type === "error"
        ? `${item.type}:${formatAbiItem(item)}`
        : item.type;
    entries.set(key, item);
  }
  for (const abi of abis) abi.forEach(add);
  return [...entries.values()];
}

/** Only include facet functions actually routed by this deployment. */
export function buildDiamondAbi(
  diamondAbi: Abi,
  facets: readonly { abi: Abi; selectors: readonly Selector[] }[],
): Abi {
  const routed: AbiItem[] = [];
  for (const { abi, selectors } of facets) {
    for (const selector of selectors) {
      if (
        !abi.some(
          (item) =>
            item.type === "function" && toFunctionSelector(item) === selector,
        )
      ) {
        throw new Error(
          `Deployed selector ${selector} is missing from the current ABI; compile the matching facet version`,
        );
      }
    }
    for (const item of abi) {
      if (item.type === "function") {
        if (selectors.includes(toFunctionSelector(item))) routed.push(item);
      } else if (item.type === "event" || item.type === "error")
        routed.push(item);
    }
  }
  return mergeAbis([diamondAbi, routed]);
}
