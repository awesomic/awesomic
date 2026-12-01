import { TaskColumn } from "./TaskColumn";
import { categories, useTaskStore } from "./store";

export default function App() {
  const tasks = useTaskStore((s) => s.tasks);
  return (
    <main className="app">
      <h1 className="text-2xl font-bold text-primary mb-4">What's next?</h1>
      <div className="flex flex-col gap-4">
        {categories.map((c) => (
          <TaskColumn key={c} category={c} tasks={tasks.filter((t) => t.category === c)} />
        ))}
      </div>
    </main>
  );
}
