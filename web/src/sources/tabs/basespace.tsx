import { Cloud } from "lucide-react";
import { BaseSpaceBrowser } from "../../components/BaseSpaceBrowser";
import type { FastqSourceTab, FastqSourceTabProps } from "../sourceTab";

function BaseSpaceSourceTab({ onStage, stagedCount }: FastqSourceTabProps) {
  return (
    <BaseSpaceBrowser
      onStageFiles={(files, suggestedRunName) => onStage({ files, suggestedRunName, sourceLabel: "BaseSpace" })}
      stagedCount={stagedCount}
    />
  );
}

const tab: FastqSourceTab = {
  id: "basespace",
  label: "BaseSpace",
  icon: Cloud,
  order: 20,
  available: () => true,
  autoSelect: () => typeof window !== "undefined" && window.location.hash.startsWith("#bs_oauth="),
  component: BaseSpaceSourceTab,
};

export default tab;
