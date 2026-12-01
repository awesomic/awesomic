export function composePrompt(args: {
  basePrompt: string;
  brandNotes?: string | null;
  objective?: string | null;
}): string {
  const base = args.basePrompt.trim();
  const brand = args.brandNotes?.trim();
  const objective = args.objective?.trim();

  const guidance: string[] = [];
  if (brand) guidance.push(`Brand guidance: ${brand}`);
  if (objective) guidance.push(`Objective: ${objective}`);

  return guidance.length > 0 ? `${base}\n\n${guidance.join("\n")}` : base;
}
