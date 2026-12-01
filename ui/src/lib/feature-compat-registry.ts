import { ProjectToolsSheet } from "@/components/agent-tools/ProjectToolsSheet";
import { FolderLayer } from "@/components/canvas/FolderLayer";
import { PreviewFullscreenOverlay } from "@/components/canvas/PreviewFullscreenOverlay";
import { PreviewViewportSwitch } from "@/components/canvas/PreviewHeader";
import { LegacyArtifactPreview } from "@/components/canvas/preview-renderers/LegacyArtifactPreview";
import { AgentRunStatsButton } from "@/components/chat/AgentRunStatsButton";
import { ImageAnnotationDialog } from "@/components/chat/ImageAnnotationDialog";
import { UserMessageContent } from "@/components/chat/UserMessageContent";
import { FileInspector } from "@/components/files/FileInspector";
import { ProjectRow } from "@/components/project/ProjectRow";
import { ProjectSettingsPanel } from "@/components/project/ProjectSettingsPanel";
import { ContextUsageButton } from "@/components/prompt/ContextUsageButton";
import { ImageAttachmentControl } from "@/components/prompt/ImageAttachmentControl";
import { ImageModelLogo } from "@/components/settings/ImageModelLogo";
import { UserMenu } from "@/components/shell/UserMenu";
import { AgentModelSelector } from "@/components/task-settings/AgentModelSelector";

// Compatibility surfaces retained while the Mira shell replaces their primary
// placements. Keeping value references here makes knip flag real removals
// without deleting feature code that is still part of the staged rollout.
export const FEATURE_COMPAT_COMPONENTS = [
  ProjectToolsSheet,
  FolderLayer,
  PreviewFullscreenOverlay,
  PreviewViewportSwitch,
  LegacyArtifactPreview,
  AgentRunStatsButton,
  ImageAnnotationDialog,
  UserMessageContent,
  FileInspector,
  ProjectSettingsPanel,
  ProjectRow,
  ContextUsageButton,
  ImageAttachmentControl,
  ImageModelLogo,
  UserMenu,
  AgentModelSelector,
] as const;
