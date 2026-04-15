export interface GetblockArchiveIndexEntry {
  height: number;
  blockHash: string;
  previousBlockHash: string;
  recordOffset: number;
  recordLength: number;
  rawBlockSizeBytes: number;
}

export interface GetblockArchiveManifest {
  formatVersion: number;
  chain: "main";
  baseSnapshotHeight: number;
  firstBlockHeight: number;
  endHeight: number;
  blockCount: number;
  artifactFilename: string;
  artifactSizeBytes: number;
  artifactSha256: string;
  chunkSizeBytes: number;
  chunkSha256s: string[];
  blocks: GetblockArchiveIndexEntry[];
}

export interface BitcoinCliReader {
  getBlockHash(height: number): Promise<string>;
  getBlockHex(blockHash: string): Promise<string>;
}
