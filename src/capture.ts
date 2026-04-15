import { createHash } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import {
  DEFAULT_ARTIFACT_FILENAME,
  DEFAULT_CHUNK_SIZE_BYTES,
  DEFAULT_MANIFEST_FILENAME,
  GETBLOCK_BASE_HEIGHT,
  GETBLOCK_FIRST_HEIGHT,
} from "./constants.js";
import { createBlkRecord, deriveBlockHashHex, derivePreviousBlockHashHex } from "./blkfile.js";
import type {
  BitcoinCliReader,
  GetblockArchiveIndexEntry,
  GetblockArchiveManifest,
} from "./types.js";

interface CaptureOptions {
  toHeight: number;
  reset?: boolean;
  outputDirectory?: string;
  chunkSizeBytes?: number;
  reader: BitcoinCliReader;
  onCommittedBlock?: (event: {
    height: number;
    blockHash: string;
    artifactPath: string;
    manifestPath: string;
  }) => Promise<void> | void;
}

interface ChunkAccumulator {
  readonly chunkSizeBytes: number;
  readonly wholeHash: ReturnType<typeof createHash>;
  currentChunkHash: ReturnType<typeof createHash>;
  currentChunkBytes: number;
  currentChunkParts: Buffer[];
  readonly chunkSha256s: string[];
}

interface VerifiedExistingArtifact {
  manifest: GetblockArchiveManifest;
  fileHandle: Awaited<ReturnType<typeof open>>;
  accumulator: ChunkAccumulator;
  fileSize: number;
}

function isHeightUnavailableError(error: unknown, height: number): boolean {
  return error instanceof Error && error.message === `getblock_scrape_height_unavailable_${height}`;
}

function createChunkAccumulator(chunkSizeBytes: number): ChunkAccumulator {
  return {
    chunkSizeBytes,
    wholeHash: createHash("sha256"),
    currentChunkHash: createHash("sha256"),
    currentChunkBytes: 0,
    currentChunkParts: [],
    chunkSha256s: [],
  };
}

function feedChunkAccumulator(accumulator: ChunkAccumulator, chunk: Buffer): void {
  let offset = 0;

  accumulator.wholeHash.update(chunk);

  while (offset < chunk.length) {
    const remaining = accumulator.chunkSizeBytes - accumulator.currentChunkBytes;
    const length = Math.min(remaining, chunk.length - offset);
    const segment = chunk.subarray(offset, offset + length);

    accumulator.currentChunkHash.update(segment);
    accumulator.currentChunkParts.push(Buffer.from(segment));
    accumulator.currentChunkBytes += segment.length;
    offset += length;

    if (accumulator.currentChunkBytes === accumulator.chunkSizeBytes) {
      accumulator.chunkSha256s.push(accumulator.currentChunkHash.digest("hex"));
      accumulator.currentChunkHash = createHash("sha256");
      accumulator.currentChunkBytes = 0;
      accumulator.currentChunkParts = [];
    }
  }
}

function finalizeChunkAccumulator(accumulator: ChunkAccumulator): {
  artifactSha256: string;
  chunkSha256s: string[];
} {
  if (accumulator.currentChunkBytes > 0) {
    accumulator.chunkSha256s.push(accumulator.currentChunkHash.digest("hex"));
    accumulator.currentChunkHash = createHash("sha256");
    accumulator.currentChunkBytes = 0;
    accumulator.currentChunkParts = [];
  }

  return {
    artifactSha256: accumulator.wholeHash.digest("hex"),
    chunkSha256s: [...accumulator.chunkSha256s],
  };
}

function snapshotChunkAccumulator(accumulator: ChunkAccumulator): {
  artifactSha256: string;
  chunkSha256s: string[];
} {
  const chunkSha256s = [...accumulator.chunkSha256s];

  if (accumulator.currentChunkBytes > 0) {
    chunkSha256s.push(accumulator.currentChunkHash.copy().digest("hex"));
  }

  return {
    artifactSha256: accumulator.wholeHash.copy().digest("hex"),
    chunkSha256s,
  };
}

function assertManifestShape(parsed: unknown): GetblockArchiveManifest {
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("getblock_scrape_manifest_invalid");
  }

  const manifest = parsed as Partial<GetblockArchiveManifest>;

  if (
    manifest.chain !== "main"
    || manifest.baseSnapshotHeight !== GETBLOCK_BASE_HEIGHT
    || manifest.artifactFilename !== DEFAULT_ARTIFACT_FILENAME
    || typeof manifest.endHeight !== "number"
    || typeof manifest.artifactSizeBytes !== "number"
    || typeof manifest.artifactSha256 !== "string"
    || typeof manifest.chunkSizeBytes !== "number"
    || !Array.isArray(manifest.chunkSha256s)
    || !Array.isArray(manifest.blocks)
  ) {
    throw new Error("getblock_scrape_manifest_invalid");
  }

  return manifest as GetblockArchiveManifest;
}

async function readManifest(path: string): Promise<GetblockArchiveManifest | null> {
  try {
    return assertManifestShape(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function writeJsonAtomic(path: string, payload: unknown): Promise<void> {
  const tempPath = `${path}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(tempPath, JSON.stringify(payload, null, 2));
  await rename(tempPath, path);
}

function createEmptyManifest(chunkSizeBytes: number): GetblockArchiveManifest {
  return {
    formatVersion: 1,
    chain: "main",
    baseSnapshotHeight: GETBLOCK_BASE_HEIGHT,
    firstBlockHeight: GETBLOCK_FIRST_HEIGHT,
    endHeight: GETBLOCK_BASE_HEIGHT,
    blockCount: 0,
    artifactFilename: DEFAULT_ARTIFACT_FILENAME,
    artifactSizeBytes: 0,
    artifactSha256: "",
    chunkSizeBytes,
    chunkSha256s: [],
    blocks: [],
  };
}

function ensureContiguousManifest(manifest: GetblockArchiveManifest): void {
  let expectedHeight = GETBLOCK_FIRST_HEIGHT;
  let expectedOffset = 0;
  let previousBlockHash: string | null = null;

  for (const block of manifest.blocks) {
    if (block.height !== expectedHeight) {
      throw new Error("getblock_scrape_manifest_gap");
    }

    if (block.recordOffset !== expectedOffset) {
      throw new Error("getblock_scrape_manifest_offset_mismatch");
    }

    if (previousBlockHash !== null && block.previousBlockHash !== previousBlockHash) {
      throw new Error("getblock_scrape_manifest_prevhash_mismatch");
    }

    expectedHeight += 1;
    expectedOffset += block.recordLength;
    previousBlockHash = block.blockHash;
  }

  const expectedEndHeight = manifest.blocks.length === 0
    ? GETBLOCK_BASE_HEIGHT
    : manifest.blocks[manifest.blocks.length - 1]!.height;
  if (manifest.endHeight !== expectedEndHeight) {
    throw new Error("getblock_scrape_manifest_end_height_mismatch");
  }
}

async function verifyExistingArtifact(
  artifactPath: string,
  manifestPath: string,
): Promise<VerifiedExistingArtifact | null> {
  const manifest = await readManifest(manifestPath);

  if (manifest === null) {
    return null;
  }

  ensureContiguousManifest(manifest);
  const info = await stat(artifactPath);

  if (info.size < manifest.artifactSizeBytes) {
    throw new Error("getblock_scrape_manifest_size_mismatch");
  }

  const fileHandle = await open(artifactPath, "r+");
  const accumulator = createChunkAccumulator(manifest.chunkSizeBytes);
  const headerBuffer = Buffer.allocUnsafe(8);
  let position = 0;
  let blockIndex = 0;

  try {
    while (position < manifest.artifactSizeBytes) {
      const expected = manifest.blocks[blockIndex];

      if (expected === undefined) {
        throw new Error("getblock_scrape_manifest_block_count_mismatch");
      }

      const { bytesRead: headerBytesRead } = await fileHandle.read(headerBuffer, 0, 8, position);

      if (headerBytesRead !== 8) {
        throw new Error("getblock_scrape_artifact_truncated");
      }

      const recordLength = headerBuffer.readUInt32LE(4) + 8;
      const recordBuffer = Buffer.allocUnsafe(recordLength);
      headerBuffer.copy(recordBuffer, 0);

      const { bytesRead } = await fileHandle.read(recordBuffer, 8, recordLength - 8, position + 8);

      if (bytesRead !== recordLength - 8) {
        throw new Error("getblock_scrape_artifact_truncated");
      }

      const rawBlock = recordBuffer.subarray(8);
      const blockHash = deriveBlockHashHex(rawBlock);
      const previousBlockHash = derivePreviousBlockHashHex(rawBlock);

      if (
        expected.recordOffset !== position
        || expected.recordLength !== recordLength
        || expected.rawBlockSizeBytes !== rawBlock.length
        || expected.blockHash !== blockHash
        || expected.previousBlockHash !== previousBlockHash
      ) {
        throw new Error("getblock_scrape_manifest_record_mismatch");
      }

      feedChunkAccumulator(accumulator, recordBuffer);
      position += recordLength;
      blockIndex += 1;
    }

    const finalized = finalizeChunkAccumulator(accumulator);

    if (
      finalized.artifactSha256 !== manifest.artifactSha256
      || finalized.chunkSha256s.length !== manifest.chunkSha256s.length
      || finalized.chunkSha256s.some((hash, index) => hash !== manifest.chunkSha256s[index])
      || blockIndex !== manifest.blocks.length
    ) {
      throw new Error("getblock_scrape_manifest_hash_mismatch");
    }
  } catch (error) {
    await fileHandle.close();
    throw error;
  }

  if (info.size > manifest.artifactSizeBytes) {
    await fileHandle.truncate(manifest.artifactSizeBytes);
    await fileHandle.sync();
  }

  await fileHandle.close();

  const resumeAccumulator = createChunkAccumulator(manifest.chunkSizeBytes);
  const resumeFileHandle = await open(artifactPath, "r+");
  const scanBuffer = Buffer.allocUnsafe(1024 * 1024);
  let scanPosition = 0;

  while (scanPosition < manifest.artifactSizeBytes) {
    const length = Math.min(scanBuffer.length, manifest.artifactSizeBytes - scanPosition);
    const { bytesRead } = await resumeFileHandle.read(scanBuffer, 0, length, scanPosition);

    if (bytesRead === 0) {
      await resumeFileHandle.close();
      throw new Error("getblock_scrape_artifact_truncated");
    }

    feedChunkAccumulator(resumeAccumulator, scanBuffer.subarray(0, bytesRead));
    scanPosition += bytesRead;
  }

  return {
    manifest,
    fileHandle: resumeFileHandle,
    accumulator: resumeAccumulator,
    fileSize: manifest.artifactSizeBytes,
  };
}

async function persistCommittedManifest(
  manifestPath: string,
  manifest: GetblockArchiveManifest,
  artifactSizeBytes: number,
  accumulator: ChunkAccumulator,
): Promise<GetblockArchiveManifest> {
  const finalized = snapshotChunkAccumulator(accumulator);
  const committedManifest: GetblockArchiveManifest = {
    ...manifest,
    artifactSizeBytes,
    artifactSha256: finalized.artifactSha256,
    chunkSha256s: finalized.chunkSha256s,
  };
  await writeJsonAtomic(manifestPath, committedManifest);
  return committedManifest;
}

export async function captureGetblockArchive(options: CaptureOptions): Promise<{
  manifest: GetblockArchiveManifest;
  outputDirectory: string;
  artifactPath: string;
  manifestPath: string;
  appendedBlocks: number;
}> {
  const outputDirectory = resolve(options.outputDirectory ?? process.cwd());
  const artifactPath = join(outputDirectory, DEFAULT_ARTIFACT_FILENAME);
  const manifestPath = join(outputDirectory, DEFAULT_MANIFEST_FILENAME);
  const chunkSizeBytes = options.chunkSizeBytes ?? DEFAULT_CHUNK_SIZE_BYTES;

  if (options.toHeight < GETBLOCK_FIRST_HEIGHT) {
    throw new Error(`getblock_scrape_height_before_start_${options.toHeight}`);
  }

  await mkdir(outputDirectory, { recursive: true });

  if (options.reset) {
    await rm(artifactPath, { force: true }).catch(() => undefined);
    await rm(manifestPath, { force: true }).catch(() => undefined);
  }

  const existing = options.reset ? null : await verifyExistingArtifact(artifactPath, manifestPath).catch((error) => {
    if (error instanceof Error && error.message === "getblock_scrape_manifest_invalid") {
      return null;
    }
    throw error;
  });

  let manifest = existing?.manifest ?? createEmptyManifest(chunkSizeBytes);
  let fileHandle = existing?.fileHandle ?? await open(artifactPath, "w");
  let accumulator = existing?.accumulator ?? createChunkAccumulator(manifest.chunkSizeBytes);
  let currentOffset = existing?.fileSize ?? 0;
  const startHeight = existing === null ? GETBLOCK_FIRST_HEIGHT : manifest.endHeight + 1;

  if (options.toHeight < startHeight) {
    await fileHandle.close();
    return {
      manifest,
      outputDirectory,
      artifactPath,
      manifestPath,
      appendedBlocks: 0,
    };
  }

  let previousBlockHash = manifest.blocks.length === 0
    ? null
    : manifest.blocks[manifest.blocks.length - 1]!.blockHash;
  let appendedBlocks = 0;

  try {
    for (let height = startHeight; height <= options.toHeight; height += 1) {
      let expectedHash: string;

      try {
        expectedHash = await options.reader.getBlockHash(height);
      } catch (error) {
        if (isHeightUnavailableError(error, height)) {
          break;
        }

        throw error;
      }

      const rawBlockHex = await options.reader.getBlockHex(expectedHash);
      const rawBlock = Buffer.from(rawBlockHex, "hex");
      const blockHash = deriveBlockHashHex(rawBlock);

      if (blockHash !== expectedHash) {
        throw new Error(`getblock_scrape_hash_mismatch_${height}`);
      }

      const previousHash = derivePreviousBlockHashHex(rawBlock);

      if (previousBlockHash !== null && previousHash !== previousBlockHash) {
        throw new Error(`getblock_scrape_chain_gap_${height}`);
      }

      const record = createBlkRecord(rawBlock);
      await fileHandle.write(record, 0, record.length, currentOffset);
      feedChunkAccumulator(accumulator, record);

      const blockEntry: GetblockArchiveIndexEntry = {
        height,
        blockHash,
        previousBlockHash: previousHash,
        recordOffset: currentOffset,
        recordLength: record.length,
        rawBlockSizeBytes: rawBlock.length,
      };
      manifest.blocks.push(blockEntry);
      manifest.endHeight = height;
      manifest.blockCount = manifest.blocks.length;
      currentOffset += record.length;
      previousBlockHash = blockHash;
      appendedBlocks += 1;

      await fileHandle.sync();
      manifest = await persistCommittedManifest(manifestPath, manifest, currentOffset, accumulator);
      await options.onCommittedBlock?.({
        height,
        blockHash,
        artifactPath,
        manifestPath,
      });
    }
  } finally {
    await fileHandle.close();
  }

  return {
    manifest,
    outputDirectory,
    artifactPath,
    manifestPath,
    appendedBlocks,
  };
}
