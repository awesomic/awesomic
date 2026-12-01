import { useEffect, useState } from "react";
import { Link, Navigate, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { fetchMySubmissions } from "@/api/gallery";
import { SubmissionForm } from "@/components/gallery/submission-form";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui";
import { useTrendsSubmitEnabled } from "@/lib/trends-submit";
import { useGalleryStore } from "@/stores/gallery-store";

export function SubmitProjectPage() {
  const navigate = useNavigate();
  const canSubmit = useTrendsSubmitEnabled();
  const [categories, setCategories] = useState<string[]>([]);

  useEffect(() => {
    if (!canSubmit) return;
    void fetchMySubmissions()
      .then((result) => {
        setCategories(result.categories);
        if (result.categoryOptions) useGalleryStore.setState({ categoryOptions: result.categoryOptions });
      })
      .catch(() => undefined);
  }, [canSubmit]);

  // The server refuses submissions without the team flag; a stale link lands on the list instead.
  if (!canSubmit) return <Navigate to="/submissions" replace />;

  return (
    <main className="style-mira recents-mobile-gutters h-app-screen overflow-y-auto pt-[calc(var(--app-inset-top)+1rem)] pb-[calc(var(--app-inset-bottom)+7.25rem)] not-phone:px-10 not-phone:pt-3.5 not-phone:pb-[calc(2.5rem)]">
      <div>
        <Breadcrumb className="mb-3 min-w-0">
          <BreadcrumbList className="flex-nowrap">
            <BreadcrumbItem className="shrink-0">
              <BreadcrumbLink asChild>
                <Link to="/trends">Trends</Link>
              </BreadcrumbLink>
            </BreadcrumbItem>
            <BreadcrumbSeparator className="shrink-0" />
            <BreadcrumbItem className="shrink-0">
              <BreadcrumbLink asChild>
                <Link to="/submissions">My submissions</Link>
              </BreadcrumbLink>
            </BreadcrumbItem>
            <BreadcrumbSeparator className="shrink-0" />
            <BreadcrumbItem className="min-w-0">
              <BreadcrumbPage>Submit a project</BreadcrumbPage>
            </BreadcrumbItem>
          </BreadcrumbList>
        </Breadcrumb>
        <h2 className="font-heading text-base font-semibold leading-7 text-foreground">Submit a project</h2>
        <SubmissionForm
          className="mt-6"
          categories={categories}
          onDone={(created) => {
            toast.success("Submitted! Pending review.");
            navigate(`/trends/${created.id}`, { state: { ownItem: created } });
          }}
        />
      </div>
    </main>
  );
}
