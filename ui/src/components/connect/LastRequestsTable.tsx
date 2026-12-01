import { Link } from "react-router-dom";
import type { AppActivity } from "@/api/apps";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui";
export function LastRequestsTable({ items }: { items: AppActivity[] }) {
  if (items.length === 0) {
    return <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">No requests yet.</p>;
  }
  return (
    <div className="rounded-lg border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Time</TableHead>
            <TableHead>Chat</TableHead>
            <TableHead>Tool</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Duration</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((item) => (
            <TableRow key={`${item.at}-${item.toolSlug}-${item.taskId ?? item.sessionId ?? ""}`}>
              <TableCell>{new Date(item.at).toLocaleString()}</TableCell>
              <TableCell>
                {item.taskId ? (
                  <Link
                    className="text-primary underline-offset-4 hover:underline"
                    to={`/tasks/${encodeURIComponent(item.taskId)}`}
                  >
                    Open chat
                  </Link>
                ) : (
                  <span className="text-muted-foreground">Chat unavailable</span>
                )}
              </TableCell>
              <TableCell>{item.toolSlug}</TableCell>
              <TableCell>
                {item.status === "ok" ? "Succeeded" : `Failed${item.errorCode ? ` · ${item.errorCode}` : ""}`}
              </TableCell>
              <TableCell>{item.durationMs === null ? "—" : `${item.durationMs} ms`}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
