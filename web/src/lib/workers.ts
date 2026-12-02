export interface WorkerHardwareInfo {
  recommended: number;
  maxAllowed: number;
  cpuCores: number;
  deviceMemoryGb: number | null;
  cappedBy: "cpu" | "memory" | "ceiling";
}

const DEFAULT_CEILING = 6;
const MAX_ALLOWED = 12;

/**
 * Computes a safe default Web Worker count combining `navigator.hardwareConcurrency`
 * and Chromium's `navigator.deviceMemory` (when available) so high-core / low-RAM
 * devices don't OOM from parallel `WebAssembly.Memory` heaps.
 */
export function detectWorkerHardware(input?: {
  hardwareConcurrency?: number | null;
  deviceMemory?: number | null;
  hasLargePrior?: boolean;
}): WorkerHardwareInfo {
  const rawCores =
    input?.hardwareConcurrency !== undefined
      ? input.hardwareConcurrency
      : typeof navigator !== "undefined"
        ? navigator.hardwareConcurrency
        : 4;
  const cpuCores = typeof rawCores === "number" && Number.isFinite(rawCores) && rawCores >= 1
    ? Math.floor(rawCores)
    : 4;

  const rawMem =
    input?.deviceMemory !== undefined
      ? input.deviceMemory
      : typeof navigator !== "undefined"
        ? ((navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? null)
        : null;
  const deviceMemoryGb =
    typeof rawMem === "number" && Number.isFinite(rawMem) && rawMem > 0 ? rawMem : null;

  const cpuCap = Math.max(1, cpuCores - 1);
  const ceiling = input?.hasLargePrior ? 4 : DEFAULT_CEILING;

  let memCap = Number.POSITIVE_INFINITY;
  if (deviceMemoryGb !== null) {
    if (deviceMemoryGb <= 2) {
      memCap = 1;
    } else if (deviceMemoryGb <= 4) {
      memCap = 2;
    } else if (deviceMemoryGb < 8) {
      memCap = input?.hasLargePrior ? 3 : 4;
    } else {
      memCap = ceiling;
    }
  }

  const recommended = Math.max(1, Math.min(cpuCap, memCap, ceiling));
  const cappedBy: WorkerHardwareInfo["cappedBy"] =
    memCap < cpuCap && memCap < ceiling
      ? "memory"
      : ceiling < cpuCap
        ? "ceiling"
        : "cpu";

  return {
    recommended,
    maxAllowed: MAX_ALLOWED,
    cpuCores,
    deviceMemoryGb,
    cappedBy,
  };
}
