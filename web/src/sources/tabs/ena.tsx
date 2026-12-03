import { Globe } from "lucide-react";
import { EnaBrowser } from "../../components/EnaBrowser";
import type { FastqSourceTab, FastqSourceTabProps } from "../sourceTab";

function EnaSourceTab({ onStage, stagedCount }: FastqSourceTabProps) {
  return <EnaBrowser onStage={onStage} stagedCount={stagedCount} />;
}

const tab: FastqSourceTab = {
  id: "ena",
  label: "Public archive (ENA / SRA)",
  icon: Globe,
  order: 30,
  available: () => true,
  component: EnaSourceTab,
};

export default tab;
