import { HardDrive } from "lucide-react";
import { DriveFastqPicker } from "../../components/google/DriveFastqPicker";
import { GoogleConnect } from "../../components/google/GoogleConnect";
import { isGoogleConfigured } from "../../lib/google/config";
import type { FastqSourceTab, FastqSourceTabProps } from "../sourceTab";

function GoogleDriveSourceTab(props: FastqSourceTabProps) {
  return (
    <GoogleConnect
      title="Connect Google Drive"
      description={
        <>
          Pick paired <code>.fastq.gz</code> files in the Google file picker and stream them straight from Google Drive
          into local WebAssembly. twain can only see the files you pick.
        </>
      }
    >
      {() => <DriveFastqPicker {...props} />}
    </GoogleConnect>
  );
}

const tab: FastqSourceTab = {
  id: "gdrive",
  label: "Google Drive",
  icon: HardDrive,
  order: 30,
  // Pure env config: evaluated once at load. Offline is handled inside the component.
  available: isGoogleConfigured,
  component: GoogleDriveSourceTab,
};

export default tab;
