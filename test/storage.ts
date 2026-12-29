import assert from "node:assert/strict";
import { it } from "node:test";
import {
  assertStorageCompatible,
  storageSnapshot,
  retainRetiredStorage,
} from "../scripts/libraries/storage.js";
it("permits root appends while rejecting reordered fields, nested element changes and namespace changes", async () => {
  const before = await storageSnapshot([
    "DiamondUpgradeFacet",
    "CustomNFTFacet",
  ]);
  const key = Object.keys(before.structs).find(
    (k) => before.structs[k].appendable,
  )!;
  assert.ok(key);
  const appended = structuredClone(before);
  appended.structs[key].fields.push("newValue:uint256");
  assertStorageCompatible(before, appended);
  const changed = structuredClone(before);
  changed.structs[key].fields[0] = "newValue:uint256";
  assert.throws(
    () => assertStorageCompatible(before, changed),
    /Unsafe storage/,
  );
  const nested = Object.keys(before.structs).find(
    (k) => !before.structs[k].appendable,
  )!;
  assert.ok(nested);
  const resized = structuredClone(before);
  resized.structs[nested].fields.push("extra:uint256");
  assert.throws(
    () => assertStorageCompatible(before, resized),
    /Unsafe storage/,
  );
  const slot = Object.keys(before.bindings)[0],
    moved = structuredClone(before);
  moved.bindings[slot] = "changed";
  assert.throws(() => assertStorageCompatible(before, moved), /slot binding/);
});

it("limits a baseline to the requested facets and their imported sources", async () => {
  const snapshot = await storageSnapshot(["DiamondUpgradeFacet"]);
  assert.ok(Object.keys(snapshot.structs).length > 0);
  assert.ok(
    Object.keys(snapshot.structs).every(
      (key) => !key.includes("customNFT") && !key.includes("contracts/test"),
    ),
  );
  const withNft = await storageSnapshot([
    "DiamondUpgradeFacet",
    "CustomNFTFacet",
  ]);
  assert.ok(
    Object.keys(withNft.structs).length > Object.keys(snapshot.structs).length,
  );
});

it("remembers retired namespaces and rejects incompatible reintroduction", () => {
  const before = {
    structs: { retired: { appendable: true, fields: ["balance:uint256"] } },
    bindings: { retired: "slot-1" },
  };
  const retired = retainRetiredStorage(before, { structs: {}, bindings: {} });
  assertStorageCompatible(before, retired);
  assert.deepEqual(retired, before);
  const reused = retainRetiredStorage(retired, {
    structs: { retired: { appendable: true, fields: ["balance:address"] } },
    bindings: {},
  });
  assert.throws(
    () => assertStorageCompatible(retired, reused),
    /Unsafe storage/,
  );
});
