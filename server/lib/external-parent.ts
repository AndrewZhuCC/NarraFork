/** External workers can report to their originating app, not to arbitrary NF users. */
export function isExternalParentSend(input: Record<string, unknown>): boolean {
	const selectors = [
		input.id,
		input.name,
		...(Array.isArray(input.ids) ? input.ids : []),
		...(Array.isArray(input.names) ? input.names : []),
	].filter((value) => value !== undefined && value !== "");
	return (
		selectors.length > 0 &&
		selectors.every((value) => value === "parent" || value === "main") &&
		typeof input.message === "string" &&
		input.message.trim().length > 0 &&
		Buffer.byteLength(input.message, "utf8") <= 256 * 1024 &&
		!input.user &&
		!input.doInterrupt &&
		!input.resume &&
		!input.model
	);
}

export const EXTERNAL_PARENT_PROMPT =
	'An external agent is delegating work to you. Report important progress or ask it for clarification with Send({ id: "parent", message: "..." }). Your final reply also returns to it. When blocked on its answer, send the question, end this turn, and continue after its next message.';
