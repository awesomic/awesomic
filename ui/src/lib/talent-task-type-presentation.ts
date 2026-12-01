// Not in the open-source edition. Private source: same path.
//
// Talent task types are not in this edition: there are no talent starters.

export function talentStartersFromCatalog(_taskTypes: readonly unknown[]): any[] {
  return [];
}

export function talentPlannerTypeOptions(_taskTypeId: string, _catalog: readonly unknown[], _count?: number): any[] {
  return [];
}

export function talentPlannerDescription(prompt: string, _type: unknown): string {
  return prompt.trim();
}

export function talentPlannerDescriptionFor(
  current: { prompt: string; description: string; descriptionTypeId: string | null },
  type: { id: string },
): string {
  return current.descriptionTypeId === type.id && current.description.length > 0
    ? current.description
    : talentPlannerDescription(current.prompt, type);
}

export function talentTaskTypeLabel(type: { title: string }): string {
  return type.title;
}
