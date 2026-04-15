import { createHash } from "node:crypto";

import { MAINNET_MAGIC_BYTES } from "./constants.js";

function reverseHexBytes(buffer: Buffer): string {
  return Buffer.from(buffer).reverse().toString("hex");
}

export function deriveBlockHashHex(rawBlock: Buffer): string {
  if (rawBlock.length < 80) {
    throw new Error("getblock_scrape_block_too_small");
  }

  const header = rawBlock.subarray(0, 80);
  const first = createHash("sha256").update(header).digest();
  const second = createHash("sha256").update(first).digest();
  return reverseHexBytes(second);
}

export function derivePreviousBlockHashHex(rawBlock: Buffer): string {
  if (rawBlock.length < 36) {
    throw new Error("getblock_scrape_block_too_small");
  }

  return reverseHexBytes(rawBlock.subarray(4, 36));
}

export function createBlkRecord(rawBlock: Buffer): Buffer {
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32LE(rawBlock.length, 0);
  return Buffer.concat([MAINNET_MAGIC_BYTES, length, rawBlock]);
}
