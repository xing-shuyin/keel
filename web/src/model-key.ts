/** Model list entries may use either a bare id (`step-5`) or a canonical id (`StepPlan/step-5`). */
export function bareModelId(id: string, provider?: string): string {
	const prefix = provider ? `${provider}/` : "";
	if (prefix && id.startsWith(prefix)) return id.slice(prefix.length);
	if (!provider && id.includes("/")) return id.slice(id.indexOf("/") + 1);
	return id;
}

/** Build the exact `provider/id` key used by sessions and soft-cap overrides. */
export function canonicalModelKey(provider: string, id: string): string {
	// The catalog already returns canonical ids for namespaced models. Only
	// prefix truly bare ids; stripping the first segment would corrupt IDs such
	// as `vendor/model`.
	return id.includes("/") ? id : `${provider}/${id}`;
}
