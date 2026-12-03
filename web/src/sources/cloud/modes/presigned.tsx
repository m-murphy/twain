import type { CloudStorageMode } from "../cloudMode";
import { PresignedLinksPanel } from "../PresignedLinksPanel";

const mode: CloudStorageMode = {
  id: "presigned",
  label: "Presigned links",
  order: 10,
  available: () => true,
  component: PresignedLinksPanel,
};

export default mode;
