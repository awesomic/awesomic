import { Check, Clock, ListTodo } from "lucide-react";
import { memo, type ReactElement } from "react";
import type { TodoItem } from "../../api/agent-session";
import { displayPaths } from "../../lib/display-paths";
import { Badge, Card, CardContent, CardHeader, CardTitle } from "../ui";

interface TodoListCardProps {
  todos: readonly TodoItem[];
  elapsedLabel?: string | undefined;
}

export const TodoListCard = memo(function TodoListCard({ todos, elapsedLabel }: TodoListCardProps): ReactElement {
  const completed = todos.filter((t) => t.status === "completed").length;
  const total = todos.length;

  return (
    <Card size="sm" aria-label="Agent plan">
      <CardHeader className="border-b">
        <CardTitle className="flex items-center gap-2 text-sm">
          <ListTodo className="size-4 text-muted-foreground" />
          Plan
          <Badge variant="secondary" className="ml-auto shrink-0">
            {completed}/{total}
          </Badge>
          {elapsedLabel ? <span className="text-xs text-muted-foreground">{elapsedLabel}</span> : null}
        </CardTitle>
      </CardHeader>
      <CardContent>
        {total === 0 ? (
          <p className="text-xs text-muted-foreground italic">No steps planned yet.</p>
        ) : (
          <ol className="space-y-1.5 text-xs">
            {todos.map((todo, index) => (
              <TodoRow key={`${index}-${todo.content}`} todo={todo} />
            ))}
          </ol>
        )}
      </CardContent>
    </Card>
  );
});

function TodoRow({ todo }: { todo: TodoItem }): ReactElement {
  if (todo.status === "completed") {
    return (
      <li className="flex items-start gap-2">
        <Check className="mt-0.5 size-3.5 shrink-0 text-success" />
        <span className="min-w-0 flex-1 text-muted-foreground line-through">{displayPaths(todo.content)}</span>
      </li>
    );
  }

  if (todo.status === "in_progress") {
    return (
      <li className="flex items-start gap-2">
        <Clock className="mt-0.5 size-3.5 shrink-0 animate-pulse text-running" />
        <span className="min-w-0 flex-1 font-medium text-foreground">
          {displayPaths(todo.activeForm || todo.content)}
        </span>
      </li>
    );
  }

  return (
    <li className="flex items-start gap-2">
      <span className="mt-1 block size-3 shrink-0 rounded-full border border-muted-foreground/40" aria-hidden="true" />
      <span className="min-w-0 flex-1 text-muted-foreground">{displayPaths(todo.content)}</span>
    </li>
  );
}
