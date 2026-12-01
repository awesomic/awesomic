import type { Category, Task } from "./store";

interface Props {
  category: Category;
  tasks: Task[];
}

export function TaskColumn({ category, tasks }: Props) {
  return (
    <section className="bg-surface p-4 rounded-md">
      <h2 className="text-base font-semibold text-primary mb-2">{category}</h2>
      <ul className="flex flex-col gap-2">
        {tasks.map((t) => (
          <li key={t.id} className="task-card">
            <span className={t.done ? "line-through text-gray-400" : ""}>{t.title}</span>
          </li>
        ))}
      </ul>
      <button className="mt-2 text-accent text-sm">Add a task</button>
    </section>
  );
}
