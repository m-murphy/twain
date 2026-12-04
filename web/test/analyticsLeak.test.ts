import { describe, expect, it, vi } from "vitest";
import {
  UsageAnalytics,
  buildRunRecord,
  buildSessionRecord,
  buildVisitRecord,
  classifyExportProfile,
  classifyInputSources,
  classifyPanel,
  classifyPlatform,
  summarizeCompletedRun,
  type UsageEnvironment,
} from "../src/analytics";
import type { RunRecord } from "../src/types";

const SECRETS = [
  "PF-UG-2026-0412",
  "S12_L001_R1_001.fastq.gz",
  "ATCGGCTAGCTAGCTAACGT",
  "SecretLabPanel_v9",
  "Clinic-Kampala-Plate3",
  "Bearer_super_secret_token",
  "SensitiveErrorDetail_XYZ",
] as const;

describe("analytics leak guard", () => {
  it("never leaks sample names, filenames, sequences, custom panel names, or free text", async () => {
    const sentBodies: string[] = [];
    const storageMap = new Map<string, string>();
    const env: UsageEnvironment = {
      destinationUrl: "https://twain-usage.example.workers.dev",
      appVersion: `0.1.0-${SECRETS[0]}`,
      engineVersion: `0.2.0+${SECRETS[1]}`,
      storage: {
        getItem: (k) => storageMap.get(k) ?? null,
        setItem: (k, v) => {
          storageMap.set(k, v);
        },
        removeItem: (k) => {
          storageMap.delete(k);
        },
      },
      getPrivacySignals: () => ({}),
      isOnline: () => true,
      isStandalone: () => false,
      now: () => 10_000,
      sendBeacon: (_url, body) => {
        sentBodies.push(body);
        return true;
      },
      fetchFn: async (_url, init) => {
        sentBodies.push(String(init.body ?? ""));
        return { ok: true, status: 204 };
      },
    };

    const client = new UsageAnalytics(env);
    client.init();

    // Push adversarial strings through every recording method
    for (const secret of SECRETS) {
      client.recordView(secret);
      client.recordExport(secret, secret);
      client.recordAction(secret);
      client.recordError(secret);
    }

    // Also push a realistic RunRecord full of identifying metadata and extra properties
    const fakeRun = {
      id: SECRETS[4],
      name: SECRETS[4],
      createdAt: 1,
      updatedAt: 2,
      status: "completed" as const,
      panel: {
        id: `custom:${SECRETS[3]}`,
        label: SECRETS[3],
        pools: [SECRETS[3]],
        targetCount: 42,
        isCustom: true,
      },
      prior: {
        id: SECRETS[5],
        name: SECRETS[1],
        contentHash: "deadbeef",
        rowCount: 100,
      },
      options: {
        chemistry: "auto" as const,
        log10p: 5,
        dbWeight: 1,
        kappa: 0.03,
        minReads: 3,
        minShare: 0.005,
        minParent: 50,
        contamination: true,
        plateMatch: false,
        annotate: true,
        keepEvidence: true,
        workers: 4,
        negativePatterns: [SECRETS[0]],
      },
      sampleNames: [SECRETS[0], SECRETS[2]],
      sampleMeta: {
        [SECRETS[0]]: { sample: SECRETS[0], plate: SECRETS[4], well: "A1" },
      },
      hasEvidenceCache: true,
      evidenceBytes: 1024,
      demuxSummaries: [
        {
          sample: SECRETS[0],
          input_pairs: 5000,
          dropped_no_fwd_primer: 0,
          dropped_no_rev_primer: 0,
          dropped_mismatched_primers: 0,
          dropped_ambiguous_primer: 0,
          dropped_primer_dimer: 0,
          demuxed_pairs: 5000,
          trimmed_readthrough: 0,
          dropped_short: 0,
          dropped_phix: 0,
          filtered_pairs: 5000,
          loci_with_reads: 40,
          haplotypes: 100,
          pairs_in: 5000,
          pairs_merged: 4800,
          pairs_joined: 0,
          pairs_dropped_short: 0,
          pairs_dropped_overlap: 200,
          pairs_dropped_n: 0,
          pairs_dropped_ee: 0,
          evidence_bytes: 512,
          nextseq_used: true,
          chemistry_source: "auto",
          instrument_id: SECRETS[5],
          platform: SECRETS[6],
          flowcell_id: SECRETS[4],
          sequencing_run: SECRETS[4],
          multiple_runs_in_file: false,
        },
      ],
      callSummaries: [
        {
          sample: SECRETS[0],
          pairs: 4800,
          loci_called: 40,
          total_calls: 65,
          minor_calls: 5,
          prior_genomes: null,
          genomes: 100,
          damage: 0,
          detection_share: 0.01,
        },
      ],
      contamSummary: null,
      qc: {
        passRate: 100,
        passedSamples: 2,
        nonNegSamples: 2,
        clinicalPassed: 2,
        clinicalTotal: 2,
        medianDepth: 120,
        medianLociCovered: 40,
        crosstalkRate: 0,
        negTotal: 0,
        negClean: 0,
        posTotal: 0,
        posOk: 0,
        flaggedCalls: 0,
        flagBreakdown: {},
        verdict: "pass" as const,
        detectedPlatforms: [SECRETS[6]],
        funnel: {
          input: 5000,
          kept: 4800,
          noPrimer: 0,
          primerDimers: 0,
          primerMismatch: 0,
          shortOrPhix: 0,
          lowQuality: 0,
          unmerged: 200,
        },
        samples: [],
        loci: [],
      },
      outputs: [],
      timingsMs: { demux: 100, calibrate: 10, call: 20, contam: 5, annotate: 15, total: 150 },
      peakWasmMemoryBytes: 1024,
      recallCount: 0,
      inputSources: [
        {
          sample: SECRETS[0],
          provider: "local" as const,
          mates: [{ mate: 1 as const, name: SECRETS[1], bytes: 123, bytesVerified: true, md5Verified: false }],
          attributes: { leak: SECRETS[5] },
        },
      ],
      extraSecretProperty: SECRETS[2],
    } as unknown as RunRecord;

    client.recordCompletedRun(fakeRun, "new-run");
    client.flushSession({ preferBeacon: true });

    await vi.waitFor(() => {
      expect(sentBodies.length).toBeGreaterThanOrEqual(3);
    });

    // Also test direct builders with poisoned inputs
    const directRecords = [
      buildVisitRecord({ app: SECRETS[0], engine: SECRETS[1], displayMode: SECRETS[2], online: true }),
      buildRunRecord({
        app: SECRETS[0],
        engine: SECRETS[1],
        runKind: SECRETS[2],
        outcome: SECRETS[3],
        source: SECRETS[4],
        panel: SECRETS[5],
        platform: SECRETS[6],
        samples: 10,
      }),
      buildSessionRecord({
        app: SECRETS[0],
        engine: SECRETS[1],
        views: SECRETS,
        exports: SECRETS,
        exportDestinations: SECRETS,
        actions: SECRETS,
        errors: SECRETS,
        durationSec: 12,
        exportCount: 1,
      }),
      summarizeCompletedRun(fakeRun, "new-run", "0.1.0", "0.2.0"),
      classifyPanel({ id: SECRETS[3], pools: [SECRETS[3]], isCustom: true }),
      classifyPlatform(SECRETS[6]),
      classifyInputSources(SECRETS),
      classifyExportProfile(SECRETS[5], false),
    ];

    const everything = JSON.stringify({
      sentBodies,
      log: client.getTransparencyLog(),
      preview: client.previewCurrentSession(),
      storage: [...storageMap.entries()],
      directRecords,
    });

    for (const secret of SECRETS) {
      expect(everything, `secret "${secret}" must never appear in telemetry output`).not.toContain(secret);
    }
  });
});
