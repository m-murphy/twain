import { useEffect } from "react";
import { Globe } from "lucide-react";
import { EnaBrowser } from "../../components/EnaBrowser";
import { enaBrowserStore } from "../../lib/ena/browserStore";
import { parseEnaDeepLink, type EnaDeepLink } from "../../lib/ena/deepLink";
import { parseAppLocation } from "../../lib/urlState";
import type { FastqSourceTab, FastqSourceTabProps } from "../sourceTab";

/** The ENA deep link in the current hash (`#/new?source=ena&acc=…`), if any. */
function deepLinkInLocation(): EnaDeepLink | null {
  if (typeof window === "undefined") return null;
  const { route } = parseAppLocation(window.location.hash, window.history.state).state;
  return route.kind === "new-run" ? parseEnaDeepLink(route.params) : null;
}

function EnaSourceTab({ onStage, stagedCount }: FastqSourceTabProps) {
  useEffect(() => {
    const open = () => {
      const link = deepLinkInLocation();
      if (link) void enaBrowserStore.openDeepLink(link);
    };
    open();
    window.addEventListener("hashchange", open);
    return () => window.removeEventListener("hashchange", open);
  }, []);
  return <EnaBrowser onStage={onStage} stagedCount={stagedCount} />;
}

const tab: FastqSourceTab = {
  id: "ena",
  label: "Public archive (ENA / SRA)",
  icon: Globe,
  order: 50,
  available: () => true,
  autoSelect: () => deepLinkInLocation() !== null,
  component: EnaSourceTab,
};

export default tab;
