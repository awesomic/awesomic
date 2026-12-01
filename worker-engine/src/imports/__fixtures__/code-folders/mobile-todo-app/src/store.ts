import { create } from "zustand";

export const categories = ["now", "next", "later"] as const;
export type Category = (typeof categories)[number];

export interface Task {
  id: string;
  title: string;
  done: boolean;
  category: Category;
}

interface TaskState {
  tasks: Task[];
  addTask: (title: string, category: Category) => void;
  toggleTask: (id: string) => void;
}

export const useTaskStore = create<TaskState>((set) => ({
  tasks: [],
  addTask: (title, category) =>
    set((s) => ({
      tasks: [...s.tasks, { id: crypto.randomUUID(), title, done: false, category }],
    })),
  toggleTask: (id) =>
    set((s) => ({
      tasks: s.tasks.map((t) => (t.id === id ? { ...t, done: !t.done } : t)),
    })),
}));
