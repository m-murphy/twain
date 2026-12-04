import type { CloudStorageMode } from "../cloudMode";
import { S3BucketPanel } from "../S3BucketPanel";

const mode: CloudStorageMode = {
  id: "s3",
  label: "S3-compatible bucket",
  order: 20,
  available: () => true,
  component: S3BucketPanel,
};

export default mode;
