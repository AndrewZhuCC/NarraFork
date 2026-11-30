import { supportsCodexUltrafast } from "@shared/fast-mode";
import { parseModelId } from "@shared/model-id";
import { REASONING_EFFORT_VALUES } from "@shared/reasoning-effort";
import { and, asc, eq, gt, isNotNull, notInArray, or } from "drizzle-orm";
import { db } from "../db";
import {
	integrationResourceBindings,
	narratorBufferedMessages,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
} from "../db/schema";
import { readQuery, readQueryFirst } from "../db/worker-read";
import { ValidationError } from "../lib/errors";
import { isExternalParentSend } from "../lib/external-parent";
import { getEffectiveModelProfile } from "../lib/model-catalog";
import { getSubagentVisibleModels, settings, usesCodexModel } from "../lib/settings";
import { listConcreteModelsForReference } from "../lib/settings/provider";
import { toExternalNarratorDto } from "./external-resource-service";
import { continueNarrator } from "./narrator-session";
import { assertOAuthNarratorRuntimeActive } from "./oauth-narrator-runtime-policy";
import {
	type ExternalOAuthContext,
	requireExternalOperation,
	requireOwnedExternalNarrator,
} from "./oauth-resource-access";

const readOptions = { executionPolicy: "worker-required" as const, timeoutMs: 30_000 };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function decode(cursor: string | undefined): Record<string, unknown> | null {
	if (!cursor) return null;
	try {
		if (cursor.length > 4096) throw new Error();
		const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
		return value;
	} catch {
		throw new ValidationError("Invalid external cursor");
	}
}

export async function listExternalModels(ctx: ExternalOAuthContext) {
	await requireExternalOperation(ctx, {
		operation: "narrator.models.list",
		capability: "narrator.provision",
		resource: { type: "narrator", id: `models:${ctx.grantId}` },
	});
	return {
		defaultModel: settings.agent.defaultModel,
		defaultPermissionMode: ctx.policy.defaultPermissionMode,
		permissionModes: ctx.policy.allowedPermissionModes,
		canSelectModel: ctx.policy.allowNarratorModelOverride === true,
		canSetFastMode: ctx.policy.allowNarratorFastModeOverride === true,
		items: getSubagentVisibleModels().map((id) => {
			const parsed = parseModelId(id);
			const profile = getEffectiveModelProfile(id);
			const candidates = listConcreteModelsForReference(id);
			const fast = candidates.some((value) => {
				const { provider, model } = parseModelId(value);
				return usesCodexModel(provider, model);
			});
			return {
				id,
				name: parsed.model,
				provider: parsed.provider,
				contextWindow: profile.contextWindow ?? null,
				reasoning: profile.reasoning,
				reasoningEfforts:
					profile.reasoning.supported === false
						? []
						: (profile.reasoning.levels ?? REASONING_EFFORT_VALUES),
				fastMode: fast,
				ultrafast: fast && supportsCodexUltrafast(id, settings.agent.codexUltrafastModels),
			};
		}),
	};
}

export async function listExternalNarrators(
	ctx: ExternalOAuthContext,
	cursor?: string,
	limit = 30,
) {
	await requireExternalOperation(ctx, {
		operation: "narrator.list",
		capability: "narrator.read",
		resource: { type: "narrator", id: `collection:${ctx.grantId}` },
	});
	const after = decode(cursor);
	if (after && (typeof after.createdAt !== "string" || typeof after.id !== "string"))
		throw new ValidationError("Invalid narrator cursor");
	const count = Math.min(100, Math.max(1, limit));
	const rows = await readQuery(
		db
			.select({
				id: narrators.id,
				title: narrators.title,
				status: narrators.status,
				model: narrators.model,
				reasoningEffort: narrators.reasoningEffort,
				fastModeOverride: narrators.fastModeOverride,
				permissionMode: narrators.permissionMode,
				cwd: narrators.cwd,
				defaultDeviceId: narrators.defaultDeviceId,
				contextProjectId: narrators.contextProjectId,
				lastMessageAt: narrators.lastMessageAt,
				createdAt: narrators.createdAt,
				updatedAt: narrators.updatedAt,
				substatus: narrators.substatus,
				errorMessage: narrators.errorMessage,
				errorRetryable: narrators.errorRetryable,
			})
			.from(narrators)
			.innerJoin(
				integrationResourceBindings,
				and(
					eq(integrationResourceBindings.resourceType, "narrator"),
					eq(integrationResourceBindings.resourceId, narrators.id),
				),
			)
			.where(
				and(
					eq(integrationResourceBindings.sourceType, "oauth_client"),
					eq(integrationResourceBindings.sourceId, ctx.oauthClientId),
					eq(integrationResourceBindings.authorityType, "oauth_grant"),
					eq(integrationResourceBindings.authorityId, ctx.grantId),
					eq(integrationResourceBindings.state, "active"),
					after
						? or(
								gt(narrators.createdAt, after.createdAt as string),
								and(
									eq(narrators.createdAt, after.createdAt as string),
									gt(narrators.id, after.id as string),
								),
							)
						: undefined,
				),
			)
			.orderBy(asc(narrators.createdAt), asc(narrators.id))
			.limit(count + 1),
		readOptions,
	);
	const page = rows.slice(0, count).map(toExternalNarratorDto);
	const last = page.at(-1);
	return {
		items: page,
		nextCursor:
			rows.length > count && last ? encode({ createdAt: last.createdAt, id: last.id }) : null,
	};
}

export async function getExternalInput(
	ctx: ExternalOAuthContext,
	narratorId: string,
	inputId: string,
) {
	await requireExternalOperation(ctx, {
		operation: "narrator.input.get",
		capability: "narrator.read",
		resource: { type: "narrator", id: narratorId },
	});
	await requireOwnedExternalNarrator(ctx, narratorId);
	const queued = await readQueryFirst(
		db
			.select({
				state: narratorBufferedMessages.state,
				messageId: narratorBufferedMessages.recipientMessageId,
				error: narratorBufferedMessages.lastError,
			})
			.from(narratorBufferedMessages)
			.where(
				and(
					eq(narratorBufferedMessages.id, inputId),
					eq(narratorBufferedMessages.narratorId, narratorId),
					eq(narratorBufferedMessages.kind, "user_input"),
				),
			)
			.limit(1),
		readOptions,
	);
	const messageId = queued?.messageId ?? inputId;
	const message = await readQueryFirst(
		db
			.select({ id: narratorMessages.id, seq: narratorMessageRefs.seq })
			.from(narratorMessageRefs)
			.innerJoin(narratorMessages, eq(narratorMessages.id, narratorMessageRefs.messageId))
			.where(
				and(
					eq(narratorMessageRefs.narratorId, narratorId),
					eq(narratorMessages.id, messageId),
					eq(narratorMessages.role, "user"),
				),
			)
			.limit(1),
		readOptions,
	);
	return {
		inputId,
		state: message ? "materialized" : (queued?.state ?? "missing"),
		messageId: message?.id ?? null,
		seq: message?.seq ?? null,
	};
}

/** Saved Send calls are the outbox; no second message queue or transport-owned state. */
export async function listExternalParentMessages(
	ctx: ExternalOAuthContext,
	narratorId: string,
	cursor?: string,
) {
	await requireExternalOperation(ctx, {
		operation: "narrator.parent_messages.list",
		capability: "narrator.read",
		resource: { type: "narrator", id: narratorId },
	});
	await requireOwnedExternalNarrator(ctx, narratorId);
	const after = decode(cursor);
	if (
		after &&
		(typeof after.time !== "string" ||
			!Array.isArray(after.ids) ||
			after.ids.length > 100 ||
			!after.ids.every((id) => typeof id === "string"))
	)
		throw new ValidationError("Invalid parent-message cursor");
	const time = after?.time as string | undefined;
	const seen = (after?.ids ?? []) as string[];
	const rows = await readQuery(
		db
			.select({
				id: narratorToolCalls.id,
				toolUseId: narratorToolCalls.toolUseId,
				completedAt: narratorToolCalls.completedAt,
				input: narratorToolCalls.inputJson,
				seq: narratorMessageRefs.seq,
			})
			.from(narratorToolCalls)
			.innerJoin(
				narratorMessageRefs,
				and(
					eq(narratorMessageRefs.messageId, narratorToolCalls.messageId),
					eq(narratorMessageRefs.narratorId, narratorId),
				),
			)
			.where(
				and(
					eq(narratorToolCalls.toolName, "Send"),
					eq(narratorToolCalls.status, "success"),
					isNotNull(narratorToolCalls.completedAt),
					time
						? or(
								gt(narratorToolCalls.completedAt, time),
								and(
									eq(narratorToolCalls.completedAt, time),
									seen.length ? notInArray(narratorToolCalls.id, seen) : undefined,
								),
							)
						: undefined,
				),
			)
			.orderBy(asc(narratorToolCalls.completedAt), asc(narratorToolCalls.id))
			.limit(50),
		readOptions,
	);
	const items = rows.flatMap((row) => {
		let input: unknown = row.input;
		if (typeof input === "string") {
			try {
				input = JSON.parse(input);
			} catch {
				return [];
			}
		}
		if (
			!input ||
			typeof input !== "object" ||
			!isExternalParentSend(input as Record<string, unknown>)
		)
			return [];
		return [
			{
				id: row.id,
				toolUseId: row.toolUseId,
				seq: row.seq,
				message: String((input as Record<string, unknown>).message),
				createdAt: row.completedAt,
			},
		];
	});
	const last = rows.at(-1);
	const lastTime = last?.completedAt;
	const ids = lastTime
		? [
				...new Set([
					...(lastTime === time ? seen : []),
					...rows.filter((row) => row.completedAt === lastTime).map((row) => row.id),
				]),
			]
		: [];
	return {
		items,
		nextCursor: lastTime ? encode({ time: lastTime, ids }) : (cursor ?? null),
		hasMore: rows.length === 50,
	};
}

export async function resumeExternalNarrator(
	ctx: ExternalOAuthContext,
	narratorId: string,
	locale: "zh-CN" | "en" = "zh-CN",
) {
	await requireExternalOperation(ctx, {
		operation: "narrator.resume",
		capability: "narrator.send_message",
		resource: { type: "narrator", id: narratorId },
	});
	await requireOwnedExternalNarrator(ctx, narratorId);
	await assertOAuthNarratorRuntimeActive(narratorId, ctx.userId);
	const result = await continueNarrator(narratorId, locale, false, ctx.userId);
	return {
		narratorId,
		started: result.ok,
		...(!result.ok && "reason" in result ? { reason: result.reason } : {}),
	};
}
