import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const configDir = join(homedir(), ".config", "narrafork-antigravity");
const configFile = join(configDir, "config.json");
const tokenFile = join(configDir, "tokens.json");
const scopes = [
	"device.read",
	"device.provision",
	"narrator.read",
	"narrator.provision",
	"narrator.send_message",
	"narrator.interrupt",
	"message.summary.read",
	"event.subscribe",
];

export type Config = {
	origin: string;
	clientId: string;
	deviceId?: string;
	projectPermissionMode?: "readOnly" | "dontAsk" | "bypassPermissions";
};
type Tokens = {
	origin: string;
	clientId: string;
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
};
type OAuthMetadata = {
	authorization_endpoint: string;
	token_endpoint: string;
	narrafork_external_api: {
		base_url: string;
		websocket_url: string;
		websocket_ticket_endpoint: string;
	};
};

export async function saveFile(path: string, content: string) {
	await mkdir(configDir, { recursive: true, mode: 0o700 });
	await chmod(configDir, 0o700);
	const staged = `${path}.${randomBytes(8).toString("hex")}`;
	await writeFile(staged, content, { mode: 0o600, flag: "wx" });
	try {
		await rename(staged, path);
	} finally {
		await rm(staged, { force: true });
	}
}

export function saveConfig(config: Config) {
	return saveFile(configFile, JSON.stringify(config));
}

function validateOrigin(value: string) {
	const url = new URL(value);
	if (
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		url.pathname !== "/" ||
		(url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1"))
	) {
		throw new Error("Use a NarraFork HTTPS origin (HTTP is only allowed on 127.0.0.1)");
	}
	return url.origin;
}

export async function readConfig(): Promise<Config> {
	let config: Config;
	try {
		config = JSON.parse(await readFile(configFile, "utf8"));
	} catch {
		throw new Error("The NarraFork bridge has not been configured. Run nf-mcp configure first.");
	}
	return { ...config, origin: validateOrigin(config.origin) };
}

function safeEndpoint(config: Config, value: string, websocket = false): URL {
	const url = new URL(value);
	const origin = websocket ? config.origin.replace(/^http/, "ws") : config.origin;
	if (url.origin !== origin || url.username || url.password || url.hash || url.search) {
		throw new Error("NarraFork OAuth discovery returned an endpoint on a different origin");
	}
	return url;
}

const discovery = new Map<string, Promise<OAuthMetadata>>();
function metadata(config: Config): Promise<OAuthMetadata> {
	const cached = discovery.get(config.origin);
	if (cached) return cached;
	const pending = (async () => {
		const url = new URL("/api/oauth/.well-known/oauth-authorization-server", config.origin);
		const result = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(12_000) });
		if (!result.ok) throw new Error(`NarraFork OAuth discovery failed (HTTP ${result.status})`);
		const data = (await result.json()) as OAuthMetadata;
		safeEndpoint(config, data.authorization_endpoint);
		safeEndpoint(config, data.token_endpoint);
		safeEndpoint(config, data.narrafork_external_api.base_url);
		safeEndpoint(config, data.narrafork_external_api.websocket_ticket_endpoint);
		safeEndpoint(config, data.narrafork_external_api.websocket_url, true);
		return data;
	})();
	discovery.set(config.origin, pending);
	void pending.catch(() => discovery.delete(config.origin));
	return pending;
}

async function exchange(config: Config, form: Record<string, string>): Promise<Tokens> {
	const { token_endpoint } = await metadata(config);
	const result = await fetch(token_endpoint, {
		method: "POST",
		body: new URLSearchParams({ ...form, client_id: config.clientId }),
		redirect: "error",
		signal: AbortSignal.timeout(12_000),
	});
	if (!result.ok)
		throw new Error(
			`NarraFork authorization failed (HTTP ${result.status}); run nf-mcp login if the grant expired.`,
		);
	const data = (await result.json()) as {
		access_token: string;
		refresh_token: string;
		expires_in: number;
	};
	if (!data.access_token || !data.refresh_token || !Number.isFinite(data.expires_in)) {
		throw new Error("NarraFork returned an invalid OAuth token response");
	}
	return {
		origin: config.origin,
		clientId: config.clientId,
		accessToken: data.access_token,
		refreshToken: data.refresh_token,
		expiresAt: Date.now() + data.expires_in * 1000,
	};
}

async function readTokens(config: Config): Promise<Tokens> {
	let tokens: Tokens;
	try {
		tokens = JSON.parse(await readFile(tokenFile, "utf8"));
	} catch {
		throw new Error("NarraFork is not authorized. Run nf-mcp login in the KS Mini user session.");
	}
	if (tokens.origin !== config.origin || tokens.clientId !== config.clientId) {
		throw new Error("NarraFork settings changed; run nf-mcp login for the new OAuth app.");
	}
	return tokens;
}

async function accessToken(config: Config): Promise<string> {
	let tokens = await readTokens(config);
	if (tokens.expiresAt > Date.now() + 30_000) return tokens.accessToken;
	// Refresh tokens rotate on every use. Serialize different App/CLI bridge processes.
	const lock = join(configDir, "refresh.lock");
	const deadline = Date.now() + 15_000;
	for (;;) {
		try {
			await mkdir(lock, { mode: 0o700 });
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			tokens = await readTokens(config);
			if (tokens.expiresAt > Date.now() + 30_000) return tokens.accessToken;
			if (Date.now() >= deadline)
				throw new Error(
					"NarraFork token refresh is locked; run nf-mcp login again if the previous client exited.",
				);
			await Bun.sleep(250);
		}
	}
	try {
		tokens = await readTokens(config);
		if (tokens.expiresAt > Date.now() + 30_000) return tokens.accessToken;
		const refreshed = await exchange(config, {
			grant_type: "refresh_token",
			refresh_token: tokens.refreshToken,
		});
		await saveFile(tokenFile, JSON.stringify(refreshed));
		return refreshed.accessToken;
	} finally {
		await rm(lock, { recursive: true, force: true });
	}
}

export async function login(config: Config) {
	const auth = await metadata(config);
	const state = randomBytes(32).toString("base64url");
	const verifier = randomBytes(48).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	const code = Promise.withResolvers<string>();
	const listener = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const callback = new URL(request.url);
			if (request.method !== "GET" || callback.pathname !== "/callback")
				return new Response("Not found", { status: 404 });
			const received = Buffer.from(callback.searchParams.get("state") ?? "");
			const expected = Buffer.from(state);
			if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
				return new Response("Invalid OAuth state", { status: 400 });
			}
			const value = callback.searchParams.get("code");
			if (!value) {
				code.reject(new Error("NarraFork OAuth consent was not granted"));
				return new Response("NarraFork authorization was not granted.", { status: 400 });
			}
			code.resolve(value);
			return new Response("NarraFork received your authorization. You can close this tab.");
		},
	});
	const redirectUri = `http://127.0.0.1:${listener.port}/callback`;
	const url = new URL(auth.authorization_endpoint);
	url.search = new URLSearchParams({
		response_type: "code",
		client_id: config.clientId,
		redirect_uri: redirectUri,
		scope: scopes.join(" "),
		state,
		code_challenge: challenge,
		code_challenge_method: "S256",
	}).toString();
	const timer = setTimeout(
		() => code.reject(new Error("NarraFork OAuth consent timed out")),
		5 * 60_000,
	);
	try {
		const opened = Bun.spawnSync(["/usr/bin/open", url.toString()], {
			stdout: "ignore",
			stderr: "ignore",
		});
		if (opened.exitCode !== 0) throw new Error("Could not open the Mini user's browser");
		const tokens = await exchange(config, {
			grant_type: "authorization_code",
			code: await code.promise,
			redirect_uri: redirectUri,
			code_verifier: verifier,
		});
		await saveFile(tokenFile, JSON.stringify(tokens));
	} finally {
		clearTimeout(timer);
		await listener.stop();
	}
}

export async function api<T>(config: Config, path: string, options: RequestInit = {}): Promise<T> {
	const { base_url } = (await metadata(config)).narrafork_external_api;
	const headers = new Headers(options.headers);
	headers.set("Authorization", `Bearer ${await accessToken(config)}`);
	if (options.body) headers.set("Content-Type", "application/json");
	const timeout = AbortSignal.timeout(15_000);
	const response = await fetch(`${base_url.replace(/\/$/, "")}${path}`, {
		...options,
		headers,
		redirect: "error",
		signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
	});
	if (!response.ok) {
		const body = (await response.json().catch(() => null)) as {
			error?: { message?: string };
		} | null;
		throw new Error(body?.error?.message ?? `NarraFork request failed (HTTP ${response.status})`);
	}
	return (await response.json()) as T;
}

export async function eventSocket(config: Config, signal: AbortSignal): Promise<WebSocket> {
	const external = (await metadata(config)).narrafork_external_api;
	const ticketUrl = new URL(external.websocket_ticket_endpoint);
	const apiUrl = new URL(external.base_url);
	const basePath = apiUrl.pathname.replace(/\/$/, "");
	if (!ticketUrl.pathname.startsWith(`${basePath}/`))
		throw new Error("Invalid NarraFork ticket endpoint");
	const { ticket } = await api<{ ticket: string }>(
		config,
		ticketUrl.pathname.slice(basePath.length),
		{ method: "POST", signal },
	);
	const url = new URL(external.websocket_url);
	url.searchParams.set("ticket", ticket);
	return new WebSocket(url);
}

export function configure(origin: string, clientId: string) {
	if (!clientId || !/^[a-zA-Z0-9._~-]+$/.test(clientId))
		throw new Error("A valid OAuth client ID is required");
	return saveConfig({ origin: validateOrigin(origin), clientId });
}
