import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { FAST_MODE_OVERRIDE_VALUES } from "../../shared/fast-mode";
import { REASONING_EFFORT_VALUES } from "../../shared/reasoning-effort";
import {
	api,
	type Config,
	configDir,
	configure,
	eventSocket,
	login,
	readConfig,
	saveConfig,
	saveFile,
} from "./oauth-client";

const VERSION = "1.1.0";
const narratorId = z.string().regex(/^[0-9A-Za-z_-]{1,128}$/);
const permissionMode = z.enum(["readOnly", "dontAsk", "bypassPermissions"]);
const queueMode = z.enum(["turn", "tool", "interrupt"]);
const cursor = z.string().min(1).max(4096).optional();
const limit = z.number().int().min(1).max(50).optional();
const pageInput = { cursor, limit };

type Narrator = {
	id: string;
	status: "idle" | "working" | "waiting" | "archived";
	substatus: string[];
	errorMessage: string | null;
	cwd: string | null;
	permissionMode: string;
	model: string | null;
	reasoningEffort: string | null;
	fastModeOverride: string;
};
type Message = { id: string; role: string; seq: number; text: string; textTruncated?: boolean };
type Page = { items: Message[]; nextCursor: string | null; documentRevision: number };
type Receipt = {
	inputId?: string;
	messageId?: string | null;
	seq: number | null;
	queued?: boolean;
};
type Input = Receipt & { state: string };
type ParentMessage = {
	id: string;
	toolUseId: string;
	seq: number;
	message: string;
	createdAt: string;
};

const path = (id: string) => `/narrators/${id}`;
const link = (config: Config, id: string) => `${config.origin}/narrators/${id}`;
const result = (data: unknown) => ({
	content: [{ type: "text" as const, text: JSON.stringify(data) }],
});
const receiptFile = (id: string) => join(configDir, `input-${id}.json`);
const parentCursorFile = (id: string) => join(configDir, `parent-cursor-${id}.json`);

async function savedReceipt(id: string): Promise<Receipt | undefined> {
	try {
		return JSON.parse(await readFile(receiptFile(id), "utf8")) as Receipt;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}
async function savedParentCursor(id: string): Promise<string | undefined> {
	try {
		return JSON.parse(await readFile(parentCursorFile(id), "utf8")) as string;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}
function query(values: Record<string, string | number | undefined>) {
	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(values))
		if (value !== undefined) params.set(key, String(value));
	return params.size ? `?${params}` : "";
}

async function send(
	config: Config,
	id: string,
	message: string,
	mode: "turn" | "tool" | "interrupt" = "turn",
) {
	let receipt: Receipt;
	try {
		receipt = await api<Receipt>(config, `${path(id)}/messages`, {
			method: "POST",
			headers: { "Accept-Language": "zh-CN" },
			body: JSON.stringify({ message, queueMode: mode }),
		});
	} catch (error) {
		return {
			narratorId: id,
			url: link(config, id),
			state: "delivery_unknown",
			detail: error instanceof Error ? error.message : "Send failed",
			note: "Check this existing narrator before sending again. Do not create a replacement.",
		};
	}
	await saveFile(receiptFile(id), JSON.stringify(receipt));
	return { narratorId: id, url: link(config, id), state: "accepted", ...receipt };
}

async function resolveInput(
	config: Config,
	id: string,
	receipt: Receipt,
	signal: AbortSignal,
): Promise<Input> {
	if (receipt.seq !== null) return { ...receipt, state: "materialized" };
	if (!receipt.inputId) return { ...receipt, state: "missing" };
	return api<Input>(config, `${path(id)}/inputs/${encodeURIComponent(receipt.inputId)}`, {
		signal,
	});
}

async function parentMessages(
	config: Config,
	id: string,
	after: string | undefined,
	signal: AbortSignal,
) {
	return api<{ items: ParentMessage[]; nextCursor: string | null; hasMore: boolean }>(
		config,
		`${path(id)}/parent-messages${query({ cursor: after })}`,
		{ signal },
	);
}

async function receive(
	config: Config,
	id: string,
	receipt: Receipt | undefined,
	parentAfter: string | undefined,
	signal: AbortSignal,
) {
	const narrator = await api<Narrator>(config, path(id), { signal });
	let input = receipt ? await resolveInput(config, id, receipt, signal) : undefined;
	const state = {
		narratorId: id,
		url: link(config, id),
		inputId: input?.inputId,
		inputSeq: input?.seq,
	};
	if (input && input.state !== "materialized") {
		if (["failed", "cancelled", "missing"].includes(input.state))
			return { ...state, state: `input_${input.state}` };
		return { ...state, state: "queued" };
	}
	if (!input) {
		// Existing sessions remain inspectable after App restart even without a local receipt.
		const tail = await api<Page>(config, `${path(id)}/messages?order=desc&limit=50`, { signal });
		const lastUser = tail.items.find((item) => item.role === "user");
		input = { state: "materialized", seq: lastUser?.seq ?? 0 };
	}
	let parent = await parentMessages(config, id, parentAfter, signal);
	for (let page = 0; page < 8; page++) {
		const notices = parent.items.filter((item) => item.seq > (input.seq ?? 0));
		if (parent.nextCursor) await saveFile(parentCursorFile(id), JSON.stringify(parent.nextCursor));
		if (notices.length)
			return {
				...state,
				state: "parent_message",
				messages: notices,
				stillRunning: narrator.status === "working",
				parentCursor: parent.nextCursor,
			};
		if (!parent.hasMore || !parent.nextCursor) break;
		parent = await parentMessages(config, id, parent.nextCursor, signal);
	}
	const messages: Message[] = [];
	let nextCursor: string | undefined;
	let hasMore = false;
	let superseded = false;
	for (let page = 0; page < 4; page++) {
		const response = await api<Page>(
			config,
			`${path(id)}/messages${query({ order: "asc", afterSeq: input.seq ?? 0, cursor: nextCursor, limit: 50 })}`,
			{ signal },
		);
		const nextInput = response.items.findIndex((item) => item.role === "user");
		messages.push(
			...(nextInput < 0 ? response.items : response.items.slice(0, nextInput)).filter(
				(item) => item.role === "assistant",
			),
		);
		superseded = nextInput >= 0;
		nextCursor = response.nextCursor ?? undefined;
		hasMore = !!nextCursor;
		if (superseded || !nextCursor) break;
	}
	if (superseded)
		return {
			...state,
			state: "superseded",
			messages,
			note: "A later input reached this narrator. These messages belong to the requested input; use messages to read the rest.",
		};
	if (narrator.status === "working") return { ...state, state: "running" };
	if (narrator.status === "waiting")
		return { ...state, state: "needs_attention", substatus: narrator.substatus, messages };
	if (narrator.status === "archived") return { ...state, state: "archived", messages };
	if (narrator.substatus.includes("interrupted"))
		return { ...state, state: "interrupted", messages };
	if (narrator.errorMessage || narrator.substatus.includes("error"))
		return { ...state, state: "failed", error: narrator.errorMessage, messages };
	if (messages.length === 0) return { ...state, state: "pending" };
	return {
		...state,
		state: "done",
		reply: messages.at(-1)?.text ?? "",
		messages,
		hasMore,
		nextCursor,
		textTruncated: messages.some((item) => item.textTruncated),
	};
}

async function wait(
	config: Config,
	id: string,
	inputId: string | undefined,
	afterSeq: number | undefined,
	cancelled: AbortSignal,
) {
	const expiry = AbortSignal.timeout(55 * 60_000);
	const signal = AbortSignal.any([cancelled, expiry]);
	const receipt = inputId
		? { inputId, seq: null }
		: afterSeq !== undefined
			? { seq: afterSeq }
			: await savedReceipt(id);
	let parentAfter = await savedParentCursor(id);
	let socket: WebSocket | undefined;
	let wake: (() => void) | undefined;
	let dirty = false;
	let reconnectAfter = 0;
	function notify() {
		dirty = true;
		wake?.();
	}
	function nextRefresh() {
		if (dirty || signal.aborted) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const timer = setTimeout(done, 15_000);
			function done() {
				clearTimeout(timer);
				signal.removeEventListener("abort", done);
				wake = undefined;
				resolve();
			}
			wake = done;
			signal.addEventListener("abort", done, { once: true });
		});
	}
	try {
		while (!signal.aborted) {
			dirty = false;
			const current = await receive(config, id, receipt, parentAfter, signal);
			parentAfter = await savedParentCursor(id);
			if (!["running", "pending", "queued"].includes(current.state)) return current;
			if ((!socket || socket.readyState >= WebSocket.CLOSING) && Date.now() >= reconnectAfter) {
				reconnectAfter = Date.now() + 20_000;
				try {
					socket = await eventSocket(config, signal);
					const active = socket;
					active.addEventListener("message", (event) => {
						if (typeof event.data !== "string") return;
						let frame: { type: string; narratorId?: string };
						try {
							frame = JSON.parse(event.data);
						} catch {
							return;
						}
						if (frame.type === "ready")
							active.send(JSON.stringify({ type: "subscribe", narratorIds: [id] }));
						if (frame.type === "ping") active.send(JSON.stringify({ type: "pong" }));
						if (frame.narratorId === id || ["subscribed", "resync_required"].includes(frame.type))
							notify();
					});
					active.addEventListener("close", notify, { once: true });
					active.addEventListener("error", notify, { once: true });
				} catch {
					/* Periodic REST checks cover proxies without WebSocket support. */
				}
			}
			await nextRefresh();
		}
	} catch (error) {
		if (!signal.aborted)
			return {
				narratorId: id,
				url: link(config, id),
				state: "disconnected",
				detail: error instanceof Error ? error.message : "Could not read state",
				note: "Continue waiting with the same inputId. Do not submit again.",
			};
	} finally {
		if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
	}
	return {
		narratorId: id,
		url: link(config, id),
		inputId: receipt?.inputId,
		state: cancelled.aborted ? "detached" : "timeout",
		note: "The NF task was not interrupted. Continue waiting with this same narrator and input ID.",
	};
}

async function provisionDevice(config: Config) {
	const response = await api<{ device: { id: string }; credential: { token: string } | null }>(
		config,
		"/devices/provisions/antigravity-mini",
		{
			method: "PUT",
			body: JSON.stringify({ name: "Antigravity on KS Mini", scope: "global" }),
		},
	);
	if (response.credential)
		await saveFile(join(configDir, "device-token"), `${response.credential.token}\n`);
	await saveConfig({ ...config, deviceId: response.device.id });
	return response.device.id;
}

async function runMcp() {
	const server = new McpServer({ name: "narrafork-bridge", version: VERSION });
	server.registerTool(
		"models",
		{
			description:
				"List the NF models this app can select, their exact IDs, reasoning and speed options, and permission defaults. Query before choosing an unfamiliar model.",
			inputSchema: {},
		},
		async () => result(await api(await readConfig(), "/models")),
	);
	server.registerTool(
		"list",
		{
			description:
				"Find existing NF workers created by this app, including their IDs, directories, model and state. Use after reconnecting; do not create duplicates.",
			inputSchema: pageInput,
		},
		async ({ cursor, limit }) =>
			result(await api(await readConfig(), `/narrators${query({ cursor, limit })}`)),
	);
	server.registerTool(
		"submit",
		{
			description:
				"Create ONE NF worker on the NF host in the specified working directory. Subsequent instructions belong in send with the same narratorId. Returns actual saved configuration and a durable input ID.",
			inputSchema: {
				task: z.string().min(1).max(10_000),
				cwd: z
					.string()
					.trim()
					.min(1)
					.max(4096)
					.describe(
						"Required absolute path on the NF host. Explicit user destination first; otherwise use the current Antigravity project path.",
					),
				title: z.string().trim().min(1).max(200).optional(),
				model: z.string().trim().min(1).max(200).optional(),
				reasoningEffort: z.enum(REASONING_EFFORT_VALUES).optional(),
				fastModeOverride: z.enum(FAST_MODE_OVERRIDE_VALUES).optional(),
				permissionMode: permissionMode
					.optional()
					.describe(
						"Requested NF permissions, independent of cwd. Omitted uses the explicitly configured project preference.",
					),
				provisionKey: z
					.string()
					.regex(/^[A-Za-z0-9._~-]{1,80}$/)
					.optional()
					.describe(
						"Stable creation key for recovery. Reuse after uncertain creation; never use a new key to retry delivery.",
					),
			},
		},
		async ({
			task,
			cwd,
			title,
			model,
			reasoningEffort,
			fastModeOverride,
			permissionMode,
			provisionKey,
		}) => {
			const config = await readConfig();
			const permissions = permissionMode ?? config.projectPermissionMode;
			if (!permissions)
				throw new Error(
					"Specify permissionMode or configure the NF project permission preference; no readOnly fallback is applied.",
				);
			const key = provisionKey ?? randomUUID();
			let created: { narrator: Narrator; created: boolean };
			try {
				created = await api(config, `/narrators/provisions/${key}`, {
					method: "PUT",
					body: JSON.stringify({
						title,
						cwd,
						model,
						reasoningEffort,
						fastModeOverride,
						permissionMode: permissions,
						deviceId: "local",
						deviceIds: ["local"],
					}),
				});
			} catch (error) {
				return result({
					state: "creation_failed_or_unknown",
					provisionKey: key,
					detail: error instanceof Error ? error.message : "Creation failed",
					note: "Check list before retrying; reuse this provisionKey to avoid a duplicate.",
				});
			}
			const narrator = created.narrator;
			const summary = {
				narratorId: narrator.id,
				url: link(config, narrator.id),
				provisionKey: key,
				cwd: narrator.cwd,
				permissionMode: narrator.permissionMode,
				model: narrator.model,
				reasoningEffort: narrator.reasoningEffort,
				fastModeOverride: narrator.fastModeOverride,
			};
			if (!created.created) {
				const messages = await api<Page>(
					config,
					`${path(narrator.id)}/messages?order=desc&limit=1`,
				);
				if (messages.items.length)
					return result({
						...summary,
						state: "existing",
						note: "This worker already has messages. Use send or wait; the initial task was not sent again.",
					});
			}
			return result({ ...summary, ...(await send(config, narrator.id, task)) });
		},
	);
	server.registerTool(
		"send",
		{
			description:
				"Send a follow-up, answer, correction or new task to an EXISTING NF worker without creating a new narrator. turn queues normally; tool guides at a tool boundary; interrupt explicitly interrupts the active pass.",
			inputSchema: {
				narratorId,
				message: z.string().min(1).max(10_000),
				queueMode: queueMode.optional(),
			},
		},
		async ({ narratorId, message, queueMode }) =>
			result(await send(await readConfig(), narratorId, message, queueMode)),
	);
	server.registerTool(
		"status",
		{
			description:
				"Read an existing NF worker's actual configuration and state; does not mark parent messages read or start work.",
			inputSchema: { narratorId },
		},
		async ({ narratorId }) => {
			const config = await readConfig();
			return result({
				narrator: await api(config, path(narratorId)),
				input: await savedReceipt(narratorId),
				url: link(config, narratorId),
			});
		},
	);
	server.registerTool(
		"messages",
		{
			description:
				"Read a page of conversation or result messages from an NF worker. Continue with nextCursor when present. afterSeq reads only newer messages; no work is started.",
			inputSchema: {
				narratorId,
				...pageInput,
				channel: z.enum(["conversation", "parent"]).optional(),
				afterSeq: z.number().int().min(0).optional(),
				order: z.enum(["asc", "desc"]).optional(),
				detail: z.enum(["text", "summary"]).optional(),
			},
		},
		async ({ narratorId, channel, ...options }) => {
			const config = await readConfig();
			return result(
				channel === "parent"
					? await parentMessages(config, narratorId, options.cursor, AbortSignal.timeout(15_000))
					: await api(config, `${path(narratorId)}/messages${query(options)}`),
			);
		},
	);
	server.registerTool(
		"wait",
		{
			description:
				"Wait IN THE BACKGROUND for the specified input's reply or an NF→parent message. A parent_message can be a question: answer using send to the same narrator, then wait again. Reconnect using the same input ID; cancelling wait does not stop NF.",
			inputSchema: {
				narratorId,
				inputId: narratorId.optional(),
				afterSeq: z.number().int().min(0).optional(),
			},
		},
		async ({ narratorId, inputId, afterSeq }, extra) =>
			result(await wait(await readConfig(), narratorId, inputId, afterSeq, extra.signal)),
	);
	server.registerTool(
		"interrupt",
		{
			description:
				"Explicitly stop an NF worker's active pass. The narrator and its history are retained for resume or a follow-up.",
			inputSchema: { narratorId },
		},
		async ({ narratorId }) =>
			result(
				await api(await readConfig(), `${path(narratorId)}/interrupt`, {
					method: "POST",
					body: "{}",
				}),
			),
	);
	server.registerTool(
		"resume",
		{
			description:
				"Resume an existing stopped NF worker using its existing history. Does not create a narrator or resend the original task. Use send instead when adding instructions.",
			inputSchema: { narratorId },
		},
		async ({ narratorId }) => {
			const config = await readConfig();
			const tail = await api<Page>(config, `${path(narratorId)}/messages?order=desc&limit=1`);
			const afterSeq = tail.items[0]?.seq ?? 0;
			const response = await api<{ started: boolean; reason?: string }>(
				config,
				`${path(narratorId)}/resume`,
				{ method: "POST", body: JSON.stringify({ locale: "zh-CN" }) },
			);
			if (response.started)
				await saveFile(receiptFile(narratorId), JSON.stringify({ seq: afterSeq }));
			return result({ ...response, narratorId, afterSeq, url: link(config, narratorId) });
		},
	);
	await server.connect(new StdioServerTransport());
}

try {
	const [, , command, origin, clientId] = process.argv;
	switch (command) {
		case undefined:
			await runMcp();
			break;
		case "configure":
			if (!origin || !clientId)
				throw new Error("Usage: nf-mcp configure <NarraFork origin> <OAuth client ID>");
			await configure(origin, clientId);
			console.log("NarraFork bridge configured.");
			break;
		case "login":
			await login(await readConfig());
			console.log("NarraFork OAuth authorized.");
			break;
		case "provision-device":
			console.log(await provisionDevice(await readConfig()));
			break;
		default:
			throw new Error("Unknown command. Use configure, login, or provision-device.");
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : "NarraFork MCP bridge failed");
	process.exitCode = 1;
}
