/**
 * Transport helpers for sending usage records to the Cloudflare Worker.
 *
 * Uses `Content-Type: text/plain;charset=UTF-8` (a CORS-simple request, so no
 * preflight OPTIONS round-trip), `credentials: "omit"` (no cookies), and
 * `referrerPolicy: "no-referrer"`.
 */
import type { UsageRecord } from "./payload";
import { PAYLOAD_VERSION } from "./vocabulary";

export type BeaconSender = (url: string, body: string) => boolean;
export type FetchSender = (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number }>;

export type DeliveryOutcome = "sent" | "retry" | "drop";

export function encodePayload(records: readonly UsageRecord[]): string {
  if (records.length === 1) {
    return JSON.stringify(records[0]);
  }
  return JSON.stringify({ v: PAYLOAD_VERSION, batch: records });
}

/** Sends records via fetch so we can confirm HTTP 2xx delivery before dequeuing. */
export async function sendViaFetch(options: {
  readonly url: string;
  readonly records: readonly UsageRecord[];
  readonly fetchFn: FetchSender | undefined;
}): Promise<DeliveryOutcome> {
  const { url, records, fetchFn } = options;
  if (records.length === 0) return "sent";
  if (!fetchFn) return "retry";
  try {
    const res = await fetchFn(url, {
      method: "POST",
      body: encodePayload(records),
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      keepalive: true,
      credentials: "omit",
      referrerPolicy: "no-referrer",
      mode: "cors",
      cache: "no-store",
    });
    if (res.ok) return "sent";
    // 400/413/405 are permanent client/payload mismatches — don't loop forever.
    if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
      return "drop";
    }
    return "retry";
  } catch {
    return "retry";
  }
}

/** Best-effort synchronous unload send via sendBeacon (returns true if queued by browser). */
export function sendViaBeacon(options: {
  readonly url: string;
  readonly records: readonly UsageRecord[];
  readonly sendBeacon: BeaconSender | undefined;
}): boolean {
  const { url, records, sendBeacon } = options;
  if (records.length === 0 || !sendBeacon) return false;
  try {
    return sendBeacon(url, encodePayload(records)) === true;
  } catch {
    return false;
  }
}
