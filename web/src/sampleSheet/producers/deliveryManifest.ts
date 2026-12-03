import { cloudStagingHandoff, type CloudStagingHandoff } from "../../lib/cloud/stagingHandoff";
import type { SampleSheetProducer } from "../types";

/** Source tab id of the Cloud storage tab (see `src/sources/tabs/cloud.tsx`). */
const CLOUD_TAB_ID = "cloud";
const KIND = "delivery-manifest";

/**
 * Proposes the sample-sheet layers a delivery manifest carried (its metadata columns and the
 * sample sheet it links to) when the Cloud storage tab stages its pairs.
 */
export function createDeliveryManifestProducer(handoff: CloudStagingHandoff = cloudStagingHandoff): SampleSheetProducer {
  return {
    kind: KIND,
    label: "Delivery manifest",
    order: 50,
    available: () => true,
    onStaged(ctx) {
      const layers = handoff.take(KIND, ctx.stagedSampleIds);
      if (ctx.matchSource !== CLOUD_TAB_ID || ctx.signal.aborted) return;
      for (const layer of layers) ctx.proposeLayer(layer);
    },
  };
}

export default createDeliveryManifestProducer();
