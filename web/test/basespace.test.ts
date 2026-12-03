import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadBaseSpaceSession,
  removeBaseSpaceRunToken,
  resolveCustomBaseSpaceDomain,
  saveBaseSpaceSession,
  type BaseSpaceSession,
} from "../src/lib/basespace";
import { matchRemoteFastqFiles } from "../src/lib/fastqMatch";
import { isRemoteFastq, type RemoteFastqFile } from "../src/types";

describe("BaseSpace domain resolution", () => {
  it("normalizes Enterprise and regional BaseSpace hostnames", () => {
    expect(resolveCustomBaseSpaceDomain("myorg.basespace.illumina.com")).toEqual({
      webBase: "https://myorg.basespace.illumina.com",
      apiBase: "https://api.myorg.basespace.illumina.com",
    });
    expect(resolveCustomBaseSpaceDomain("https://api.euc1.sh.basespace.illumina.com/")).toEqual({
      webBase: "https://euc1.sh.basespace.illumina.com",
      apiBase: "https://api.euc1.sh.basespace.illumina.com",
    });
  });

  it("rejects non-BaseSpace domains", () => {
    expect(resolveCustomBaseSpaceDomain("evil.example.com")).toBeNull();
    expect(resolveCustomBaseSpaceDomain("basespace.illumina.com.evil.com")).toBeNull();
    expect(resolveCustomBaseSpaceDomain("")).toBeNull();
  });
});

describe("Remote BaseSpace FASTQ pairing", () => {
  it("pairs remote R1/R2 files and detects controls", () => {
    const mk = (fileId: string, name: string, size: number): RemoteFastqFile => ({
      kind: "basespace",
      fileId,
      name,
      size,
      apiBase: "https://api.basespace.illumina.com",
      projectId: "p1",
    });

    const files = [
      mk("1", "SIMPLSEQ-10_S10_L001_R1_001.fastq.gz", 1000),
      mk("2", "SIMPLSEQ-10_S10_L001_R2_001.fastq.gz", 1100),
      mk("3", "SIMPLSEQ-NEG-CTRL_S4_L001_R1_001.fastq.gz", 500),
      mk("4", "SIMPLSEQ-NEG-CTRL_S4_L001_R2_001.fastq.gz", 500),
      mk("5", "Orphan_S9_L001_R1_001.fastq.gz", 200),
    ];

    const res = matchRemoteFastqFiles(files);
    expect(res.pairs).toHaveLength(2);
    expect(res.orphans).toEqual(["Orphan_S9_L001_R1_001.fastq.gz"]);
    expect(res.negCount).toBe(1);
    expect(res.totalBytes).toBe(3100);
    expect(isRemoteFastq(res.pairs[0]!.r1)).toBe(true);
    expect(isRemoteFastq(new File([], "x.fastq.gz"))).toBe(false);
  });
});

describe("BaseSpace session run tokens", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const signedIn: BaseSpaceSession = {
    regionId: "us",
    webBase: "https://basespace.illumina.com",
    apiBase: "https://api.basespace.illumina.com",
    browseToken: "browse-1",
    user: { id: "u1", name: "Analyst", email: "", isWorkgroup: false },
    projectTokens: {},
    runTokens: {},
  };

  it("keeps a run grant made elsewhere when a stale copy of the session is saved", () => {
    saveBaseSpaceSession(signedIn);
    const browserCopy = loadBaseSpaceSession()!;
    saveBaseSpaceSession({ ...loadBaseSpaceSession()!, runTokens: { "777": "tok-run" } });
    saveBaseSpaceSession({ ...browserCopy, projectTokens: { p1: "tok-p1" } });
    expect(loadBaseSpaceSession()).toMatchObject({ projectTokens: { p1: "tok-p1" }, runTokens: { "777": "tok-run" } });
  });

  it("drops a removed run token, even when a copy loaded before the removal is saved later", () => {
    saveBaseSpaceSession({ ...signedIn, runTokens: { "777": "tok-run", "888": "tok-other" } });
    const browserCopy = loadBaseSpaceSession()!;
    removeBaseSpaceRunToken("777");
    expect(loadBaseSpaceSession()!.runTokens).toEqual({ "888": "tok-other" });
    saveBaseSpaceSession({ ...browserCopy, projectTokens: { p1: "tok-p1" } });
    expect(loadBaseSpaceSession()!.runTokens).toEqual({ "888": "tok-other" });
  });

  it("stores a fresh grant for a run whose earlier token was removed", () => {
    saveBaseSpaceSession({ ...signedIn, runTokens: { "777": "tok-old" } });
    removeBaseSpaceRunToken("777");
    saveBaseSpaceSession({ ...loadBaseSpaceSession()!, runTokens: { "777": "tok-new" } });
    expect(loadBaseSpaceSession()!.runTokens).toEqual({ "777": "tok-new" });
  });
});
