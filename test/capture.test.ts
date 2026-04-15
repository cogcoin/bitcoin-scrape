import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { tmpdir } from "node:os";

import { captureGetblockArchive } from "../src/capture.js";
import { createBlkRecord, deriveBlockHashHex } from "../src/blkfile.js";
import type { BitcoinCliReader } from "../src/types.js";

function createPseudoBlock(previousBlockHash: string, nonce: number): Buffer {
  const header = Buffer.alloc(80, 0);
  header.writeInt32LE(1, 0);
  Buffer.from(previousBlockHash, "hex").reverse().copy(header, 4);
  header.writeUInt32LE(1_700_000_000 + nonce, 68);
  header.writeUInt32LE(0x207fffff, 72);
  header.writeUInt32LE(nonce, 76);
  return Buffer.concat([header, Buffer.from([0x00])]);
}

function createReader(blocksByHeight: Map<number, Buffer>): BitcoinCliReader {
  return {
    async getBlockHash(height: number): Promise<string> {
      const block = blocksByHeight.get(height);

      if (block === undefined) {
        throw new Error(`getblock_scrape_height_unavailable_${height}`);
      }

      return deriveBlockHashHex(block);
    },
    async getBlockHex(blockHash: string): Promise<string> {
      for (const block of blocksByHeight.values()) {
        if (deriveBlockHashHex(block) === blockHash) {
          return block.toString("hex");
        }
      }

      throw new Error(`missing_hash_${blockHash}`);
    },
  };
}

test("captureGetblockArchive appends safely to an existing validated artifact", async () => {
  const root = await mkdtemp(join(tmpdir(), "bitcoin-scrape-append-"));
  let previous = "00".repeat(32);
  const blocks = new Map<number, Buffer>();
  const committedHeights: number[] = [];

  for (let height = 910001; height <= 910004; height += 1) {
    const block = createPseudoBlock(previous, height);
    previous = deriveBlockHashHex(block);
    blocks.set(height, block);
  }

  const reader = createReader(blocks);
  const first = await captureGetblockArchive({
    toHeight: 910002,
    outputDirectory: root,
    reader,
    onCommittedBlock(event) {
      committedHeights.push(event.height);
    },
  });
  assert.equal(first.manifest.endHeight, 910002);
  assert.equal(first.appendedBlocks, 2);

  const second = await captureGetblockArchive({
    toHeight: 910004,
    outputDirectory: root,
    reader,
    onCommittedBlock(event) {
      committedHeights.push(event.height);
    },
  });
  assert.equal(second.manifest.endHeight, 910004);
  assert.equal(second.appendedBlocks, 2);
  assert.equal(second.manifest.blocks.length, 4);
  assert.deepEqual(committedHeights, [910001, 910002, 910003, 910004]);
});

test("captureGetblockArchive reset rebuilds from the family start", async () => {
  const root = await mkdtemp(join(tmpdir(), "bitcoin-scrape-reset-"));
  let previous = "00".repeat(32);
  const blocks = new Map<number, Buffer>();

  for (let height = 910001; height <= 910003; height += 1) {
    const block = createPseudoBlock(previous, height);
    previous = deriveBlockHashHex(block);
    blocks.set(height, block);
  }

  const reader = createReader(blocks);
  await captureGetblockArchive({
    toHeight: 910003,
    outputDirectory: root,
    reader,
  });

  const manifestBefore = JSON.parse(await readFile(join(root, "getblock-910000-latest.json"), "utf8")) as {
    endHeight: number;
  };
  assert.equal(manifestBefore.endHeight, 910003);

  const rebuilt = await captureGetblockArchive({
    toHeight: 910001,
    outputDirectory: root,
    reader,
    reset: true,
  });
  assert.equal(rebuilt.manifest.endHeight, 910001);
  assert.equal(rebuilt.manifest.blocks.length, 1);
});

test("captureGetblockArchive stops cleanly at the available tip when --to-height is ahead", async () => {
  const root = await mkdtemp(join(tmpdir(), "bitcoin-scrape-tip-stop-"));
  let previous = "00".repeat(32);
  const blocks = new Map<number, Buffer>();

  for (let height = 910001; height <= 910003; height += 1) {
    const block = createPseudoBlock(previous, height);
    previous = deriveBlockHashHex(block);
    blocks.set(height, block);
  }

  const reader = createReader(blocks);
  const result = await captureGetblockArchive({
    toHeight: 910005,
    outputDirectory: root,
    reader,
  });

  assert.equal(result.manifest.endHeight, 910003);
  assert.equal(result.appendedBlocks, 3);
  assert.equal(result.manifest.blocks.length, 3);
});

test("captureGetblockArchive recovers from an overlong artifact left by an interrupted append", async () => {
  const root = await mkdtemp(join(tmpdir(), "bitcoin-scrape-recover-"));
  let previous = "00".repeat(32);
  const blocks = new Map<number, Buffer>();

  for (let height = 910001; height <= 910004; height += 1) {
    const block = createPseudoBlock(previous, height);
    previous = deriveBlockHashHex(block);
    blocks.set(height, block);
  }

  const reader = createReader(blocks);
  const initial = await captureGetblockArchive({
    toHeight: 910002,
    outputDirectory: root,
    reader,
  });

  const artifactPath = join(root, "getblock-910000-latest.dat");
  const interruptedExtra = createBlkRecord(blocks.get(910003)!);
  const artifactBefore = await readFile(artifactPath);
  await writeFile(artifactPath, Buffer.concat([artifactBefore, interruptedExtra]));

  const recovered = await captureGetblockArchive({
    toHeight: 910004,
    outputDirectory: root,
    reader,
  });

  assert.equal(initial.manifest.endHeight, 910002);
  assert.equal(recovered.manifest.endHeight, 910004);
  assert.equal(recovered.appendedBlocks, 2);
  assert.equal(recovered.manifest.blocks.length, 4);
  const persistedArtifact = await readFile(artifactPath);
  assert.equal(persistedArtifact.length, recovered.manifest.artifactSizeBytes);
});
