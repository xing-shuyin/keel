/**
 * Resolve a per-model soft-cap override.
 *
 * Exact keys always win. For legacy hand-written settings, accept a unique
 * case-insensitive match so `stepplan/step-5` keeps working when the provider
 * reports `StepPlan/step-5`. Ambiguous matches deliberately fall back to the
 * global cap rather than guessing between two providers.
 */
export function resolveSoftCapOverride(
	byModel: Record<string, number> | undefined,
	modelId: string | null | undefined,
): number | undefined {
	const key = modelId?.trim();
	if (!key || !byModel) return undefined;
	const exact = byModel[key];
	if (exact !== undefined && exact > 0) return exact;

	const folded = key.toLowerCase();
	const matches = Object.entries(byModel).filter(
		([candidate, cap]) => cap > 0 && candidate.trim().toLowerCase() === folded,
	);
	return matches.length === 1 ? matches[0][1] : undefined;
}
