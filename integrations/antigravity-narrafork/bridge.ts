import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { FAST_MODE_OVERRIDE_VALUES } from "../../shared/fast-mode";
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

const WAIT_MS = 55 * 60_000;
const deviceTokenFile = join(configDir, "device-token");
const narratorIdSchema = z.string().regex(/^[0-9A-Za-z_-]{1,128}$/);
const toolResult = (data: Record<string, unknown>) => ({
	content: [{ type: "text" as const, text: JSON.stringify(data) }],
});

type Narrator = {
	id: string;
	status: "idle" | "working" | "waiting" | "archived";
	substatus: string[];
	errorMessage: string | null;
	cwd?: string | null;
	model?: string | null;
	fastModeOverride?: string;
};
type Message = { role: string; seq: number; text: string; textTruncated?: boolean };

const link = (config: Config, id: string) => `${config.origin}/narrators/${id}`;
const narratorPath = (id: string) => `/narrators/${id}`;

async function provisionDevice(config: Config) {
	const result = await api<{
		device: { id: string };
		credential: { token: string } | null;
	}>(config, "/devices/provisions/antigravity-mini", {
		method: "PUT",
		body: JSON.stringify({ name: "Antigravity on KS Mini", scope: "global" }),
	});
	if (result.credential) {
		await saveFile(deviceTokenFile, `${result.credential.token}\n`);
	} else if (config.deviceId !== result.device.id || !(await Bun.file(deviceTokenFile).exists())) {
		throw new Error(
			"This grant already owns a device, but its one-time credential is not installed; do not rotate it automatically.",
		);
	}
	await saveConfig({ ...config, deviceId: result.device.id });
	return result.device.id;
}

async function inspect(config: Config, id: string, signal: AbortSignal) {
	const narrator = await api<Narrator>(config, narratorPath(id), { signal });
	const state = { narratorId: id, url: link(config, id) };
	if (narrator.status === "waiting") return { ...state, state: "needs_human" };
	if (narrator.status === "archived") return { ...state, state: "archived" };
	if (narrator.status === "working") return { ...state, state: "running" };
	if (narrator.substatus.includes("interrupted")) return { ...state, state: "interrupted" };
	if (narrator.errorMessage || narrator.substatus.includes("error")) {
		return { ...state, state: "failed", error: narrator.errorMessage };
	}
	const page = await api<{ items: Message[] }>(
		config,
		`${narratorPath(id)}/messages?order=desc&limit=25`,
		{ signal },
	);
	const lastUser = page.items.find((message) => message.role === "user")?.seq ?? -1;
	const reply = page.items.find(
		(message) => message.role === "assistant" && message.seq > lastUser && message.text.trim(),
	);
	return reply
		? { ...state, state: "done", reply: reply.text, textTruncated: reply.textTruncated ?? false }
		: {
				...state,
				state: "pending",
				note: "No final reply yet. Keep this ID; do not submit again.",
			};
}

/** The socket only invalidates REST state. Recheck after subscribe, on reconnect, and periodically. */
async function wait(config: Config, id: string, cancelled: AbortSignal) {
	const expiry = AbortSignal.timeout(WAIT_MS);
	const signal = AbortSignal.any([cancelled, expiry]);
	const isPending = (state: string) => state === "running" || state === "pending";
	let socket: WebSocket | undefined;
	let wake: (() => void) | undefined;
	let dirty = false;
	function notify() {
		dirty = true;
		wake?.();
	}
	function nextRefresh() {
		if (dirty || signal.aborted) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const timer = setTimeout(done, 20_000);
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
	let reconnectAfter = 0;
	try {
		while (!signal.aborted) {
			dirty = false;
			const current = await inspect(config, id, signal);
			if (!isPending(current.state)) return current;
			if ((!socket || socket.readyState >= WebSocket.CLOSING) && Date.now() >= reconnectAfter) {
				reconnectAfter = Date.now() + 20_000;
				try {
					socket = await eventSocket(config, signal);
					const active = socket;
					active.addEventListener("message", (event) => {
						if (typeof event.data !== "string") return;
						let frame: { type: string };
						try {
							frame = JSON.parse(event.data);
						} catch {
							return;
						}
						if (frame.type === "ready")
							active.send(JSON.stringify({ type: "subscribe", narratorIds: [id] }));
						if (frame.type === "ping") active.send(JSON.stringify({ type: "pong" }));
						if (["subscribed", "narrator_changed", "resync_required"].includes(frame.type))
							notify();
					});
					active.addEventListener("close", notify, { once: true });
					active.addEventListener("error", notify, { once: true });
				} catch {
					// The periodic REST read still works when a proxy does not pass WebSockets.
				}
			}
			await nextRefresh();
		}
	} catch (error) {
		if (!signal.aborted) {
			return {
				narratorId: id,
				url: link(config, id),
				state: "disconnected",
				detail: error instanceof Error ? error.message : "Could not read task state",
				note: "Continue waiting using this same narrator ID.",
			};
		}
	} finally {
		if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
	}
	return {
		narratorId: id,
		url: link(config, id),
		state: cancelled.aborted ? "detached" : "timeout",
		note: "The NF task was not stopped. Continue waiting using this same narrator ID.",
	};
}

function runMcp() {
	const server = new McpServer({ name: "narrafork-bridge", version: "1.0.0" });
	server.registerTool(
		"submit",
		{
			description:
				"Create a NarraFork narrator and send a task. Returns its ID and link without waiting for the task. Use for explicit delegation to NarraFork.",
			inputSchema: {
				task: z.string().min(1).max(10_000),
				title: z.string().trim().min(1).max(200).optional(),
				cwd: z
					.string()
					.trim()
					.min(1)
					.max(4096)
					.optional()
					.describe(
						"Absolute directory on the NF execution device. Use the explicit destination, or the current Antigravity workspace for project tasks. Omit only for tasks that do not use a project.",
					),
				model: z
					.string()
					.trim()
					.min(1)
					.max(200)
					.optional()
					.describe("Configured NF model: full ID or unambiguous bare ID"),
				fastModeOverride: z
					.enum(FAST_MODE_OVERRIDE_VALUES)
					.optional()
					.describe("on = Fast, off = disabled, ultrafast = Ultrafast, omitted = NF preference"),
			},
		},
		async ({ task, title, cwd, model, fastModeOverride }) => {
			const config = await readConfig();
			if (!config.deviceId)
				throw new Error("Complete NF OAuth login and provision the dedicated executor first.");
			const { narrator } = await api<{ narrator: Narrator }>(
				config,
				`/narrators/provisions/${randomUUID()}`,
				{
					method: "PUT",
					body: JSON.stringify({
						title,
						cwd,
						model,
						fastModeOverride,
						permissionMode: cwd ? config.projectPermissionMode : undefined,
						deviceId: config.deviceId,
						deviceIds: [config.deviceId],
					}),
				},
			);
			const submitted = {
				narratorId: narrator.id,
				url: link(config, narrator.id),
				cwd: narrator.cwd,
				model: narrator.model,
				fastModeOverride: narrator.fastModeOverride,
			};
			try {
				await api(config, `${narratorPath(narrator.id)}/messages`, {
					method: "POST",
					headers: { "Accept-Language": "zh-CN" },
					body: JSON.stringify({ message: task }),
				});
			} catch {
				return toolResult({
					...submitted,
					state: "delivery_unknown",
					note: "This narrator already exists. Check it before sending again; do not create a duplicate.",
				});
			}
			return toolResult({ ...submitted, state: "accepted" });
		},
	);
	server.registerTool(
		"status",
		{
			description:
				"Get the state or final answer of an existing NarraFork task; does not start a new task.",
			inputSchema: { narratorId: narratorIdSchema },
		},
		async ({ narratorId }, extra) =>
			toolResult(await inspect(await readConfig(), narratorId, extra.signal)),
	);
	server.registerTool(
		"wait",
		{
			description:
				"Wait in the background for an existing NarraFork task and return its result to the originating conversation. Do not resubmit on timeout.",
			inputSchema: { narratorId: narratorIdSchema },
		},
		async ({ narratorId }, extra) =>
			toolResult(await wait(await readConfig(), narratorId, extra.signal)),
	);
	return server.connect(new StdioServerTransport());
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
