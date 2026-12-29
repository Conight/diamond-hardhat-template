import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { network } from "hardhat";
import { encodeFunctionData, keccak256, toHex, zeroHash, type Hex } from "viem";
import { customNFTConfig } from "../config/customNFT.js";
import {
  deployDiamond,
  upgradeDiamond,
  finalizePreparedUpgrade,
  getDeploymentPath,
  loadDeployment,
  type PreparedUpgrade,
} from "../scripts/libraries/index.js";

async function setup(t: TestContext) {
  const connection = await network.create("hardhatMainnet");
  t.after(() => connection.close());
  const { viem } = connection;
  const [deployer, a, b, c] = await viem.getWalletClients();
  const client = await viem.getPublicClient();
  const test = await viem.getTestClient();
  const council = await viem.deployContract("TimelockCouncil", [
    [a.account.address, b.account.address, c.account.address],
    2n,
    3600n,
  ]);
  const mine = async (tx: Promise<Hex>) => {
    const receipt = await client.waitForTransactionReceipt({ hash: await tx });
    assert.equal(receipt.status, "success");
    return receipt;
  };
  const wait = async () => {
    await test.increaseTime({ seconds: 3600 });
    await test.mine({ blocks: 1 });
  };
  return { viem, deployer, a, b, c, client, council, mine, wait };
}

it("prepares a non-owner upgrade and finalizes only its executed routing, migration and storage baseline", async (t) => {
  const { viem, deployer, a, b, client, council, mine, wait } = await setup(t);
  const name = "governance-" + randomUUID();
  const config = customNFTConfig;
  t.after(() =>
    rm(path.dirname(getDeploymentPath(name, config.name)), {
      recursive: true,
      force: true,
    }),
  );
  const confirm = async () => true;
  const initial = await deployDiamond(viem, name, config, {
    mode: "execute",
    confirm,
  });
  assert.ok(initial);
  const diamond = initial.diamondAddress;
  const read = () => loadDeployment(name, config.name);
  const token = await viem.getContractAt("CustomNFTFacet", diamond);
  await mine(token.write.mint([b.account.address]));
  const owner = await viem.getContractAt("OwnerTransferFacet", diamond);
  await mine(owner.write.transferOwnership([council.address]));
  const next = {
    ...config,
    facets: [
      ...config.facets.filter((n) => n !== "ERC721BurnFacet"),
      "SelectiveFacet",
    ],
    migration: {
      facetName: "MigrationV2Facet",
      args: [{ mintTo: a.account.address }],
    },
    replacements: { MigrationV2Facet: "CustomNFTMigrationFacet" },
  };
  await assert.rejects(
    upgradeDiamond(viem, name, next, { mode: "execute", confirm }),
    /not the diamond owner/,
  );
  const inspect = await viem.getContractAt("DiamondInspectFacet", diamond);
  const originalRoutes = await inspect.read.facets();
  const before = await client.getTransactionCount({
    address: deployer.account.address,
  });
  let proposal!: PreparedUpgrade;
  await upgradeDiamond(viem, name, next, {
    confirm,
    mode: "prepare",
    onPrepared: async (p) => {
      proposal = JSON.parse(JSON.stringify(p));
    },
  });
  assert.equal(
    await client.getTransactionCount({ address: deployer.account.address }),
    before + 2,
  );
  assert.deepEqual(await inspect.read.facets(), originalRoutes);
  assert.deepEqual(await read(), initial.deployment);
  for (const invalid of [
    { ...proposal, proposed: { ...proposal.proposed, storage: undefined } },
    { ...proposal, expected: { ...proposal.expected, functions: [] } },
    { ...proposal, data: "0x" },
    { ...proposal, unknownField: 1 },
  ]) {
    await assert.rejects(
      finalizePreparedUpgrade(viem, name, config.name, invalid, zeroHash),
      { name: "ZodError" },
    );
  }
  assert.deepEqual(await read(), initial.deployment);
  const call = [proposal.target, 0n, proposal.data, zeroHash] as const;
  const approval = await mine(
    council.write.approve(call, { account: a.account }),
  );
  await assert.rejects(council.write.execute(call), /Not ready/);
  await mine(council.write.approve(call, { account: b.account }));
  await assert.rejects(council.write.execute(call), /Not ready/);
  await wait();
  const receipt = await mine(council.write.execute(call));
  const finalize = (p: PreparedUpgrade, hash = receipt.transactionHash) =>
    finalizePreparedUpgrade(viem, name, config.name, p, hash);
  await assert.rejects(
    finalize(proposal, approval.transactionHash),
    /does not match the prepared/,
  );
  await assert.rejects(finalize({ ...proposal, chainId: 1 }), /wrong-chain/);
  await assert.rejects(
    finalize({ ...proposal, data: "0x1234abcd" }),
    /does not match the prepared/,
  );
  const edited = structuredClone(proposal);
  edited.proposed.storage.bindings.fake = "different";
  await assert.rejects(finalize(edited), /does not match the prepared/);
  assert.deepEqual(await read(), initial.deployment);
  const finalized = await finalize(proposal);
  const last = finalized.upgradeHistory.at(-1)!;
  assert.equal(last.transactionHash, receipt.transactionHash);
  const block = await client.getBlock({ blockHash: receipt.blockHash });
  assert.equal(
    last.timestamp,
    new Date(Number(block.timestamp) * 1000).toISOString(),
  );
  assert.equal(last.migrationExecuted, true);
  assert.deepEqual(
    [last.added.length, last.replaced.length, last.removed.length],
    [1, 1, 1],
  );
  assert.equal(finalized.owner.toLowerCase(), council.address.toLowerCase());
  assert.deepEqual(await read(), finalized);
  const nft = await viem.getContractAt("ERC721DataFacet", diamond);
  assert.equal((await nft.read.ownerOf([0n])).toLowerCase(), b.account.address);
  assert.equal(
    (await nft.read.ownerOf([999n])).toLowerCase(),
    a.account.address,
  );
  await assert.rejects(finalize(proposal), /Stale/);
  await assert.rejects(council.write.execute(call), /Not ready/);
});

it("requires distinct council votes, permits veto and invalidates queued operations on a delayed membership change", async (t) => {
  const { deployer, a, b, c, council, mine, wait } = await setup(t);
  const call = [deployer.account.address, 0n, "0x", zeroHash] as const;
  const id = await council.read.operationId(call);
  await assert.rejects(council.write.approve(call), /Not council member/);
  await mine(council.write.approve(call, { account: a.account }));
  await assert.rejects(
    council.write.approve(call, { account: a.account }),
    /already approved/,
  );
  await mine(council.write.approve(call, { account: b.account }));
  await mine(council.write.cancel([id], { account: c.account }));
  const queued = [
    call[0],
    call[1],
    call[2],
    keccak256(toHex("pending")),
  ] as const;
  const priorId = await council.read.operationId(queued);
  const config = [[a.account.address, b.account.address], 2n, 7200n] as const;
  await assert.rejects(
    council.write.configure(config, { account: a.account }),
    /Council operation required/,
  );
  const change = [
    council.address,
    0n,
    encodeFunctionData({
      abi: council.abi,
      functionName: "configure",
      args: config,
    }),
    zeroHash,
  ] as const;
  for (const op of [queued, change]) {
    await mine(council.write.approve(op, { account: a.account }));
    await mine(council.write.approve(op, { account: b.account }));
  }
  await assert.rejects(council.write.execute(change), /Not ready/);
  await wait();
  await assert.rejects(council.write.execute(call), /Not ready/);
  await mine(council.write.execute(change));
  assert.equal(await council.read.epoch(), 2n);
  assert.equal(await council.read.delay(), 7200n);
  assert.equal(await council.read.member([c.account.address]), false);
  assert.notEqual(await council.read.operationId(queued), priorId);
  await assert.rejects(council.write.execute(queued), /Not ready/);
});
