import { ChevronDown, CircleDollarSign, LockKeyhole, UserRoundCheck } from "lucide-react";
import { type ReactElement, useEffect, useId, useState } from "react";
import { toast } from "sonner";
import {
  acknowledgeProviderSubscriptionRisk,
  type ProviderSubscriptionAccount,
} from "../../api/provider-subscriptions";
import { HOSTING_COPY } from "../../lib/credits-name";
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  Separator,
} from "../ui";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible";
import { PROVIDER_SUBSCRIPTION_RISK_DISCLOSURE, PROVIDER_SUBSCRIPTION_RISK_SUMMARY } from "./provider-subscription-ui";

const RISK_DISCLOSURE_FOCUS_PROPS = { tabIndex: 0 } as const;
const RISK_SUMMARY_ICONS = [UserRoundCheck, CircleDollarSign, LockKeyhole] as const;

export function RiskAcknowledgement({
  acknowledged,
  disabled,
  onAcknowledgedChange,
}: {
  acknowledged: boolean;
  disabled?: boolean;
  onAcknowledgedChange: (checked: boolean) => void;
}): ReactElement {
  const acknowledgementId = useId();
  return (
    <div className="flex items-start gap-3">
      <Checkbox
        id={acknowledgementId}
        checked={acknowledged}
        disabled={disabled}
        onCheckedChange={(checked) => onAcknowledgedChange(checked === true)}
      />
      {/* `.cn-label` pins leading-none at (0,2,0); a wrapping consent line needs `!`. */}
      <Label htmlFor={acknowledgementId} className="leading-5!">
        {disabled ? "Connection details confirmed." : HOSTING_COPY.subscriptionRiskConsent}
      </Label>
    </div>
  );
}

export function RiskDisclosure(): ReactElement {
  return (
    <div className="space-y-3">
      <ul aria-label="Account connection summary" className="space-y-2">
        {PROVIDER_SUBSCRIPTION_RISK_SUMMARY.map((line, index) => {
          const Icon = RISK_SUMMARY_ICONS[index] ?? LockKeyhole;
          return (
            <li key={line} className="flex items-start gap-2 text-sm leading-5 text-foreground">
              <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <span>{line}</span>
            </li>
          );
        })}
      </ul>
      <Separator />
      <Collapsible>
        <CollapsibleTrigger asChild>
          {/* `.cn-button-size-sm` pins the inline padding at (0,2,0); the rag needs `!`. */}
          <Button type="button" variant="ghost" size="sm" className="group w-full justify-between px-0!">
            Connection details
            <ChevronDown
              aria-hidden="true"
              className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
            />
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <section
            {...RISK_DISCLOSURE_FOCUS_PROPS}
            aria-label="Account connection details"
            className="mt-3 max-h-64 space-y-3 overflow-y-auto border-t border-border pt-3 text-sm leading-5 text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {PROVIDER_SUBSCRIPTION_RISK_DISCLOSURE.map((paragraph) => (
              <p key={paragraph}>{paragraph}</p>
            ))}
          </section>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

export function RiskReviewDialog({
  account,
  open,
  onOpenChange,
  onReviewed,
}: {
  account: ProviderSubscriptionAccount | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onReviewed: () => Promise<void>;
}): ReactElement {
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) setAcknowledged(false);
  }, [open]);

  const review = async () => {
    if (!account) return;
    setBusy(true);
    try {
      await acknowledgeProviderSubscriptionRisk(account.id);
      await onReviewed();
      onOpenChange(false);
    } catch {
      toast.error("Couldn't save your acknowledgement");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="max-h-screen overflow-y-auto sm:max-w-xl" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>Review connection details</DialogTitle>
          <DialogDescription>
            We updated how Awesomic connects this account. Confirm the details to keep using your subscription.
          </DialogDescription>
        </DialogHeader>
        <RiskDisclosure />
        <RiskAcknowledgement acknowledged={acknowledged} disabled={busy} onAcknowledgedChange={setAcknowledged} />
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" disabled={!acknowledged || busy} onClick={review}>
            Confirm and continue
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
