import { create } from "zustand";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

/** Two-tier: `query` filters the rail live; `submittedQuery` (Enter) filters card grids. X clears both. */
interface DashboardSearchState {
  query: string;
  submittedQuery: string;
  setQuery: (value: string) => void;
  submitQuery: () => void;
  clearQuery: () => void;
}

export const useDashboardSearchStore = create<DashboardSearchState>((set, get) => ({
  query: "",
  submittedQuery: "",
  setQuery: (value) => set({ query: value }),
  submitQuery: () => set({ submittedQuery: get().query.trim() }),
  clearQuery: () => set({ query: "", submittedQuery: "" }),
}));

registerAuthenticatedStateReset("dashboard-search-store", () => {
  useDashboardSearchStore.getState().clearQuery();
});
