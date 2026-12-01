import { useState } from "react";
import type { ComposerExploreAttachment } from "../../stores/composer-attachment-store";
import { ComposerConnectDialogHost } from "../connect/ComposerConnectDialogHost";
import { type ComposerApp, ComposerAppChip } from "./AppChip";
import { ComposerSkillChip, type SkillTextPreview } from "./ComposerSkillChip";
import { ExploreAttachmentAtom } from "./ImageAttachmentControl";
import { ExploreAttachmentPreviewDialog } from "./PromptAttachmentPreviewDialog";
import { UnconnectedChipRow } from "./UnconnectedChipRow";
import type { SelectedPromptSkill } from "./use-composer-skills";
import { requestExploreConnection, unconnectedExploreAttachments } from "./use-explore-attachments";

export function ComposerChipRow({
  skills = [],
  apps = [],
  explore = [],
  disabled = false,
  openSkillId = null,
  skillTextPreviews = {},
  onOpenSkillChange = () => {},
  onLoadSkillPreview = () => {},
  onRemoveSkill = () => {},
  onRemoveApp = () => {},
  onRemoveExplore,
}: {
  skills?: readonly SelectedPromptSkill[];
  apps?: readonly ComposerApp[];
  explore?: readonly ComposerExploreAttachment[];
  disabled?: boolean;
  openSkillId?: string | null;
  skillTextPreviews?: Record<string, SkillTextPreview>;
  onOpenSkillChange?: (id: string | null) => void;
  onLoadSkillPreview?: (skill: SelectedPromptSkill["skill"]) => void;
  onRemoveSkill?: (id: string) => void;
  onRemoveApp?: (id: string) => void;
  onRemoveExplore: (attachment: ComposerExploreAttachment) => void;
}) {
  const [preview, setPreview] = useState<ComposerExploreAttachment | null>(null);
  return (
    <>
      {skills.map((item) => (
        <ComposerSkillChip
          key={item.skill.id}
          skill={item.skill}
          preview={skillTextPreviews[item.skill.id]}
          open={openSkillId === item.skill.id}
          onOpenChange={(open) => onOpenSkillChange(open ? item.skill.id : null)}
          onRemove={() => onRemoveSkill(item.skill.id)}
          onLoadPreview={() => onLoadSkillPreview(item.skill)}
        />
      ))}
      {apps.map((app) => (
        <ComposerAppChip key={app.installationId} app={app} onRemove={() => onRemoveApp(app.installationId)} />
      ))}
      {explore.map((attachment) => (
        <ExploreAttachmentAtom
          key={`${attachment.kind}:${attachment.ref}`}
          attachment={attachment}
          disabled={disabled}
          onRemove={() => onRemoveExplore(attachment)}
          onPreview={() => setPreview(attachment)}
        />
      ))}
      {unconnectedExploreAttachments(explore).map((attachment) => (
        <UnconnectedChipRow
          key={`connect:${attachment.kind}:${attachment.ref}`}
          attachment={attachment}
          onConnect={requestExploreConnection}
        />
      ))}
      <ExploreAttachmentPreviewDialog target={preview} onClose={() => setPreview(null)} />
      <ComposerConnectDialogHost />
    </>
  );
}
