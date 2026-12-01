import { Copy } from "lucide-react";
import { type ReactElement, useId } from "react";
import { copyWithToast } from "@/components/shared/copy-toast";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupText,
} from "../ui";
import { ProviderSubscriptionSteps } from "./ProviderSubscriptionSteps";
import { CLAUDE_ACCEPTED_TIERS, CLAUDE_SETUP_COMMAND, isValidClaudeSetupToken } from "./provider-subscription-ui";

export function ClaudeConnectFields({
  label,
  setupToken,
  onLabelChange,
  onSetupTokenChange,
}: {
  label: string;
  setupToken: string;
  onLabelChange: (value: string) => void;
  onSetupTokenChange: (value: string) => void;
}): ReactElement {
  const labelId = useId();
  const tokenId = useId();
  const tokenHintId = useId();
  const tokenErrorId = useId();
  const valid = setupToken.length === 0 || isValidClaudeSetupToken(setupToken);
  return (
    <div className="space-y-4">
      <ProviderSubscriptionSteps
        ariaLabel="How to connect Claude"
        steps={[
          {
            title: "Create a setup token",
            description: (
              <div className="space-y-2">
                <p>Run this command on any computer with Claude Code.</p>
                <InputGroup>
                  <InputGroupAddon>
                    <InputGroupText>
                      <code className="text-sm">{CLAUDE_SETUP_COMMAND}</code>
                    </InputGroupText>
                  </InputGroupAddon>
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton
                      type="button"
                      size="icon-xs"
                      aria-label="Copy Claude setup command"
                      onClick={() => void copyWithToast(CLAUDE_SETUP_COMMAND, "Setup command copied")}
                    >
                      <Copy />
                    </InputGroupButton>
                  </InputGroupAddon>
                </InputGroup>
              </div>
            ),
          },
          {
            title: "Paste the token",
            description: "Paste the token into the Setup token field below.",
          },
          {
            title: "Connect Claude",
            description: "Select Connect Claude to finish.",
          },
        ]}
      />
      <Field data-invalid={!valid || undefined}>
        <FieldLabel htmlFor={tokenId}>Setup token</FieldLabel>
        <Input
          id={tokenId}
          type="password"
          value={setupToken}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={!valid}
          aria-describedby={valid ? tokenHintId : `${tokenHintId} ${tokenErrorId}`}
          aria-errormessage={!valid ? tokenErrorId : undefined}
          onChange={(event) => onSetupTokenChange(event.target.value)}
        />
        <FieldDescription id={tokenHintId}>
          Requires {CLAUDE_ACCEPTED_TIERS} and the latest Claude Code. Awesomic sends the token once and never echoes
          it.
        </FieldDescription>
        {!valid && <FieldError id={tokenErrorId}>This does not match a Claude setup token.</FieldError>}
      </Field>
      <Field>
        <FieldLabel htmlFor={labelId}>
          Account label <span className="font-normal text-muted-foreground">(optional)</span>
        </FieldLabel>
        <Input
          id={labelId}
          value={label}
          maxLength={80}
          placeholder="Work or Personal"
          onChange={(event) => onLabelChange(event.target.value)}
        />
        <FieldDescription>Helps you recognize this account later.</FieldDescription>
      </Field>
    </div>
  );
}
