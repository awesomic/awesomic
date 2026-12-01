import { TrashIcon } from "@/components/icons";
import { Button } from "@/components/ui";
import { useAuthStore } from "@/stores/auth-store";

interface AccountDeletionSectionProps {
  onReview: () => void;
}

export function AccountDeletionSection({ onReview }: AccountDeletionSectionProps) {
  const isImpersonating = useAuthStore((state) => state.isImpersonating);

  return (
    <section
      className="style-mira mt-5 rounded-lg border border-border bg-background p-3 phone:p-4"
      aria-label="Delete account"
    >
      <div className="flex items-end justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground phone:text-base">Delete account</p>
          <p className="mt-1 text-xs leading-5 text-muted-foreground phone:text-sm">
            Removes your personal Awesomic data. Shared team work stays with your teammates.
          </p>
        </div>
        <Button
          type="button"
          variant="destructive"
          aria-label="Delete account"
          disabled={isImpersonating}
          onClick={onReview}
        >
          <TrashIcon />
          Delete
        </Button>
      </div>
      {isImpersonating && (
        <p className="mt-2 text-xs text-muted-foreground">Stop impersonating before deleting an account.</p>
      )}
    </section>
  );
}
