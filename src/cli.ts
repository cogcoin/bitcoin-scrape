#!/usr/bin/env node

import { createBitcoinCliReader } from "./bitcoin-cli.js";
import { captureGetblockArchive } from "./capture.js";

interface ParsedArgs {
  command: "capture";
  toHeight: number;
  reset: boolean;
  outputDirectory?: string;
  bitcoinCliPath?: string;
  bitcoinCliArgs: string[];
}

function parseArgs(argv: string[]): ParsedArgs {
  if (argv[0] !== "capture") {
    throw new Error("getblock_scrape_missing_command");
  }

  let toHeight: number | null = null;
  let reset = false;
  let outputDirectory: string | undefined;
  let bitcoinCliPath: string | undefined;
  const bitcoinCliArgs: string[] = [];

  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === "--reset") {
      reset = true;
      continue;
    }

    if (token === "--to-height") {
      const value = argv[index + 1];

      if (value === undefined) {
        throw new Error("getblock_scrape_missing_to_height");
      }

      toHeight = Number(value);
      index += 1;
      continue;
    }

    if (token === "--output-dir") {
      const value = argv[index + 1];

      if (value === undefined) {
        throw new Error("getblock_scrape_missing_output_dir");
      }

      outputDirectory = value;
      index += 1;
      continue;
    }

    if (token === "--bitcoin-cli") {
      const value = argv[index + 1];

      if (value === undefined) {
        throw new Error("getblock_scrape_missing_bitcoin_cli");
      }

      bitcoinCliPath = value;
      index += 1;
      continue;
    }

    if (token === "--bitcoin-cli-arg") {
      const value = argv[index + 1];

      if (value === undefined) {
        throw new Error("getblock_scrape_missing_bitcoin_cli_arg");
      }

      bitcoinCliArgs.push(value);
      index += 1;
      continue;
    }

    throw new Error(`getblock_scrape_unknown_argument_${token}`);
  }

  if (!Number.isInteger(toHeight) || (toHeight ?? 0) <= 0) {
    throw new Error("getblock_scrape_invalid_to_height");
  }

  return {
    command: "capture",
    toHeight: toHeight as number,
    reset,
    outputDirectory,
    bitcoinCliPath,
    bitcoinCliArgs,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const reader = createBitcoinCliReader({
    binaryPath: args.bitcoinCliPath,
    extraArgs: args.bitcoinCliArgs,
  });
  const result = await captureGetblockArchive({
    toHeight: args.toHeight,
    reset: args.reset,
    outputDirectory: args.outputDirectory,
    reader,
    onCommittedBlock(event) {
      process.stdout.write(`Added block ${event.height}: ${event.blockHash}\n`);
    },
  });

  process.stdout.write(`Artifact: ${result.artifactPath}\n`);
  process.stdout.write(`Manifest: ${result.manifestPath}\n`);
  process.stdout.write(`End height: ${result.manifest.endHeight}\n`);
  process.stdout.write(`Appended blocks: ${result.appendedBlocks}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
