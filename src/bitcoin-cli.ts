import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { BitcoinCliReader } from "./types.js";

const execFileAsync = promisify(execFile);

function extractExecStderr(error: unknown): string {
  if (typeof error !== "object" || error === null || !("stderr" in error)) {
    return "";
  }

  const stderr = (error as { stderr?: unknown }).stderr;
  return typeof stderr === "string" ? stderr : "";
}

function isUnavailableHeightError(error: unknown): boolean {
  const stderr = extractExecStderr(error);
  return stderr.includes("Block height out of range");
}

export function createBitcoinCliReader(options: {
  binaryPath?: string;
  extraArgs?: string[];
} = {}): BitcoinCliReader {
  const binaryPath = options.binaryPath ?? process.env.BITCOIN_CLI ?? "bitcoin-cli";
  const extraArgs = options.extraArgs ?? [];

  async function run(args: string[]): Promise<string> {
    const { stdout } = await execFileAsync(binaryPath, [...extraArgs, ...args], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout.trim();
  }

  return {
    async getBlockHash(height: number): Promise<string> {
      try {
        return await run(["getblockhash", String(height)]);
      } catch (error) {
        if (isUnavailableHeightError(error)) {
          throw new Error(`getblock_scrape_height_unavailable_${height}`);
        }

        throw error;
      }
    },
    async getBlockHex(blockHash: string): Promise<string> {
      return run(["getblock", blockHash, "0"]);
    },
  };
}
