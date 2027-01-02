import type { Context } from "@deepseek-ai/cordis";
import { confirmColdCacheWrite } from "./cache-rebuild.js";
import type { ColdCacheSource } from "./cache-rebuild.js";
import { cacheIdentity, cacheRebuildInput, cacheRebuildInvocations } from "./cache-rebuild-contract.js";
import type { CacheDiagnosis, CacheRebuildResult } from "./cache-rebuild-contract.js";
import { symbols } from "@deepseek-ai/cordis";
import type { Domain, DomainGlobalSpec, DomainSpec } from "@deepseek-ai/dsh-storage-domain";
import type { TypertContribution } from "@deepseek-ai/dsh-typert-registry";
import type { Header, HostContext, PersistenceCompat, SessionDataCompat, WorkspaceCompat, WorkspaceConstructor } from "./host-compat.js";
import { record, errorMessage, errorCode, resolveWorkspaceMainDirectory } from "./contracts.js";
import type { Schema } from "./contracts.js";
import type { TypertGatewayBinding } from "@deepseek-ai/dsh-typert-protocol";
type BatchTarget = { scope: "all" | "ungrouped" } | { scope: "workspace"; workspaceId: string } | { scope: "sessions"; sessionIds: string[] };
/**
 * 批量删除期间的记账与通知缓冲。
 * 单条删除时每条会话都会写一次归档集合、写一次工作区记账并发一条移除通知；
 * 一次删几十上百条（含陈旧索引里的幽灵会话）时，这些写入会把整库工作区状态
 * 广播刷屏，渲染端侧栏会被连续更新打崩。批量路径改为物理清理逐条做、记账与
 * 通知在整批结束后各提交一次。
 */
type DeferredSessionCleanup = {
	/** 已完成物理删除、待清理归档/置顶标记与工作区记账的会话。 */
	bookkeeping: string[];
	/** 已完成物理删除、待通知客户端的会话（保持删除顺序）。 */
	notifications: string[];
};
import { discoveryInvocations, searchInputSchema, previewInputSchema, extractConversation, findContentMatch, previewConversation } from "./archive-discovery.js";
import { lstat, readdir, realpath, rm, rmdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, parse, resolve } from "node:path";
import { WorkspaceRegistry } from "@deepseek-ai/dsh-workspace";
import { bindTypertRemote, Remote } from "@deepseek-ai/dsh-typert-protocol";
import { sessionDir } from "@deepseek-ai/dsh-spill-local";
import { defineDomain } from "@deepseek-ai/dsh-storage-domain";
import { favoriteInputSchema, favoriteStateSchema, favoriteInvocations } from "./archive-organizer.js";
import { cleanDeletedWorkspacesTargetSchema, deletedWorkspaceInvocations } from "./deleted-workspace-contract.js";
import type { CleanDeletedWorkspacesFailure, CleanDeletedWorkspacesResult, DeletedWorkspaceDiagnosis, DeletedWorkspaceResidual } from "./deleted-workspace-contract.js";
import { archivedWorkspacesStateSchema, restoreWorkspaceHistoryInputSchema, workspaceArchiveInputSchema, workspaceArchiveInvocations } from "./workspace-archive-contract.js";
import type { ArchivedWorkspaceEntry, ArchivedWorkspacesState, ReattachableWorkspaceGroup, ReattachableWorkspacesDiagnosis, RestoreWorkspaceHistoryResult } from "./workspace-archive-contract.js";
import { moveSessionToWorkspace } from "./session-move.js";
import type { SessionMoveResult, SessionMoveContext } from "./session-move.js";

const favoriteDomainSpec = defineDomain({
	name: "archive_manager_favorites", version: 1, tables: {},
	// 宿主运行时仅调用 parse/safeParse；兼容早期同构 schema，不新增 Zod 运行依赖。
	global: { schema: favoriteStateSchema as unknown as DomainGlobalSpec<{ favoriteSessionIds: string[] }>["schema"], initial: { favoriteSessionIds: [] as string[] } },
});
const archivedWorkspacesDomainSpec = defineDomain({
	name: "archive_manager_workspaces", version: 1, tables: {},
	global: { schema: archivedWorkspacesStateSchema as unknown as DomainGlobalSpec<ArchivedWorkspacesState>["schema"], initial: { archivedWorkspaces: [] as ArchivedWorkspaceEntry[] } },
});

type StorageDomainLike = {
	open<S extends DomainSpec>(spec: S): Promise<Domain<S>>;
};
type ManagedDomainField = "archivedWorkspacesDomainPromise" | "favoriteDomainPromise";

function rawRegistryObject<T extends object>(value: T): T {
	const original = Reflect.get(value, symbols.original);
	return original !== null && typeof original === "object" ? (original as T) : value;
}

/** 判断会话是否属于依附母会话的衍生会话（子代理或官方 Side Chat 侧边对话）。 */
function isDependentOrigin(origin: unknown): boolean {
	return origin === "subagent" || origin === "side";
}

/** 尽力而为的 spill 清理：移除指定会话作用域的 spill 目录，不依赖 Registry this。 */
export async function cleanSessionSpill(ctx: unknown, sessionId: string): Promise<void> {
	if (typeof sessionId !== "string" || sessionId.length === 0) return;
	try {
		const get = (ctx as { get?: (name: string) => unknown } | null | undefined)?.get;
		const spill = typeof get === "function" ? (get.call(ctx, "spillStore") as { root?: unknown } | undefined) : undefined;
		if (spill === void 0 || typeof spill.root !== "string" || spill.root.length === 0) return;
		await rm(sessionDir(spill.root, sessionId), {
			recursive: true,
			force: true,
		});
	} catch (error) {
		warnSafely(
			[ctx],
			`archive-manager: spill cleanup for deleted session "${sessionId}" failed: ${String(error)}`,
		);
	}
}

function createDomainClosedError(name: string): Error & { code: "closed" } {
	return Object.assign(new Error(`domain '${name}' is closed`), { code: "closed" as const });
}

function resolveStorageDomain(candidate: unknown): StorageDomainLike | undefined {
	if (!candidate || typeof candidate !== "object") return undefined;
	const ctx = candidate as { get?(name: string): unknown; storageDomain?: unknown };
	let service: unknown;
	if (typeof ctx.get === "function") {
		try {
			service = ctx.get("storageDomain");
		} catch {
			// 未注入或已释放的代理直接视为当前不可用，不向外泄露代理守卫异常。
		}
	}
	if (!service && "storageDomain" in ctx) {
		try {
			service = ctx.storageDomain;
		} catch {
			return undefined;
		}
	}
	if (service && typeof service === "object" && typeof (service as { open?: unknown }).open === "function") {
		return service as StorageDomainLike;
	}
	return undefined;
}

function warnSafely(candidates: readonly unknown[], message: string): void {
	for (const candidate of candidates) {
		if (!candidate || typeof candidate !== "object") continue;
		try {
			const logger = (candidate as { logger?: { warn?(msg: string): void } }).logger;
			if (typeof logger?.warn === "function") {
				logger.warn(message);
				return;
			}
		} catch {
			// 已释放的 Cordis proxy 或异常 logger 不得阻断 best-effort 关闭路径。
		}
	}
}

async function closeDomainSafely(
	domain: { close?(): Promise<void> | void } | undefined,
	domainName: string,
	warn?: (message: string) => void,
): Promise<void> {
	if (!domain || typeof domain.close !== "function") return;
	try {
		await domain.close();
	} catch (error) {
		// DomainImpl.close() 缓存失败的 disposal 且仅在关闭成功时释放 reserved，
		// 后端 close 失败后需重挂 storageDomain facility 才能恢复；此处保持 best-effort 并记录警告。
		warn?.(`archive-manager: failed to close storage domain '${domainName}': ${errorMessage(error)}`);
	}
}

/**
 * 按（原始 WorkspaceRegistry 实例, 域名）维护关闭排空链。
 * 即使卸载后立即重挂（跨控制器实例），新代 open() 也会等待上一代 close() 或
 * 迟到 resolve 的 in-flight open() 释放句柄后再重开，避免撞上 already-open。
 */
const domainDrainChains = new WeakMap<object, Map<string, Promise<void>>>();

function getDrainChain(raw: object, name: string): Promise<void> {
	return domainDrainChains.get(raw)?.get(name) ?? Promise.resolve();
}

function recordDrain(raw: object, name: string, work: Promise<void>): Promise<void> {
	let byName = domainDrainChains.get(raw);
	if (!byName) {
		byName = new Map();
		domainDrainChains.set(raw, byName);
	}
	const previous = byName.get(name) ?? Promise.resolve();
	const settled = previous.then(() => work, () => work).then(() => undefined, () => undefined);
	byName.set(name, settled);
	void settled.then(() => {
		if (byName?.get(name) === settled) byName.delete(name);
	});
	return settled;
}

interface ManagedDomainEntry<S extends DomainSpec> {
	readonly storageIdentity: object;
	readonly promise: Promise<Domain<S>>;
	readonly settledForDrain: Promise<void>;
	domain?: Domain<S>;
	invalidated: boolean;
}

class ManagedDomainSlot<S extends DomainSpec> {
	private generation = 0;
	private disposed = false;
	private active: ManagedDomainEntry<S> | undefined;

	constructor(
		private readonly raw: object,
		private readonly spec: S,
		private readonly field: ManagedDomainField,
		private readonly resolveStorage: () => StorageDomainLike | undefined,
		private readonly warn?: (message: string) => void,
	) {}

	private rawRecord(): Record<string, unknown> {
		return this.raw as Record<string, unknown>;
	}

	private clearPromiseMirror(expected?: Promise<Domain<S>>): void {
		const target = this.rawRecord();
		if (expected === undefined || target[this.field] === expected) {
			delete target[this.field];
		}
	}

	open(): Promise<Domain<S>> {
		if (this.disposed) {
			return Promise.reject(createDomainClosedError(this.spec.name));
		}
		const storage = this.resolveStorage();
		if (!storage) {
			void this.invalidateActive();
			return Promise.reject(new Error(`storageDomain service is unavailable for '${this.spec.name}'`));
		}
		const storageIdentity = rawRegistryObject(storage);
		if (this.active) {
			const mirrorChanged = this.rawRecord()[this.field] !== this.active.promise;
			const storageChanged = this.active.storageIdentity !== storageIdentity;
			if (!this.active.invalidated && !mirrorChanged && !storageChanged) {
				return this.active.promise;
			}
			void this.invalidateActive();
		}

		const drainBeforeOpen = getDrainChain(this.raw, this.spec.name);
		const myGen = ++this.generation;
		let resolveDrain!: () => void;
		const settledForDrain = new Promise<void>((resolve) => {
			resolveDrain = resolve;
		});

		let entry!: ManagedDomainEntry<S>;
		const promise = (async (): Promise<Domain<S>> => {
			try {
				await drainBeforeOpen;
				if (this.disposed || this.generation !== myGen || entry.invalidated) {
					throw createDomainClosedError(this.spec.name);
				}
				const domain = await storage.open(this.spec);
				if (this.disposed || this.generation !== myGen || entry.invalidated) {
					await closeDomainSafely(domain, this.spec.name, this.warn);
					throw createDomainClosedError(this.spec.name);
				}
				entry.domain = domain;
				return domain;
			} catch (error) {
				if (this.active === entry) {
					this.active = undefined;
					this.clearPromiseMirror(entry.promise);
				}
				throw error;
			} finally {
				resolveDrain();
			}
		})();

		entry = {
			storageIdentity,
			promise,
			settledForDrain,
			invalidated: false,
		};
		this.active = entry;
		this.rawRecord()[this.field] = promise;
		return promise;
	}

	invalidateActive(onlyIfDomain?: unknown): Promise<void> {
		const entry = this.active;
		if (!entry) return getDrainChain(this.raw, this.spec.name);
		if (onlyIfDomain !== undefined && entry.domain !== onlyIfDomain) {
			return getDrainChain(this.raw, this.spec.name);
		}
		entry.invalidated = true;
		this.generation += 1;
		this.active = undefined;
		this.clearPromiseMirror(entry.promise);
		// 若 open() 仍在途，等待 settledForDrain（其内部会在迟到 resolve 后立即 close()）。
		const work = entry.domain ? closeDomainSafely(entry.domain, this.spec.name, this.warn) : entry.settledForDrain;
		return recordDrain(this.raw, this.spec.name, work);
	}

	invalidateIfStorageChanged(nextStorage: StorageDomainLike | undefined): Promise<void> {
		const entry = this.active;
		if (!entry) return getDrainChain(this.raw, this.spec.name);
		if (!nextStorage || entry.storageIdentity !== rawRegistryObject(nextStorage)) {
			return this.invalidateActive();
		}
		return Promise.resolve();
	}

	dispose(): Promise<void> {
		this.disposed = true;
		return this.invalidateActive();
	}
}

export interface WorkspaceDomainController {
	readonly disposed: boolean;
	openArchivedWorkspaces(): Promise<Domain<typeof archivedWorkspacesDomainSpec>>;
	openFavorites(): Promise<Domain<typeof favoriteDomainSpec>>;
	invalidateArchivedWorkspacesIfMatches(domain: unknown): Promise<void>;
	invalidateFavoritesIfMatches(domain: unknown): Promise<void>;
	attachStorageContext(storageCtx: unknown): () => Promise<void>;
	dispose(): Promise<void>;
}

const registryDomainControllers = new WeakMap<object, WorkspaceDomainController>();

/**
 * 为指定 WorkspaceRegistry 实例创建归属本插件/子类自身生命周期的双域控制器。
 * 绝不把 domain.close() 挂在随机首个调用方的 Cordis proxy `this.ctx` 上。
 */
export function createWorkspaceDomainController(
	registry: object,
	options?: { ownerCtx?: unknown; logger?: { warn?(message: string): void } },
): WorkspaceDomainController {
	const raw = rawRegistryObject(registry);
	const ownerCtx = options?.ownerCtx;
	const explicitLoggerHolder = options?.logger ? { logger: options.logger } : undefined;
	let attachedStorageCtx: unknown;
	let lastStorageCtx: unknown;
	let everAttachedStorageCtx = false;
	let disposed = false;

	const warn = (message: string) => {
		let rawCtx: unknown;
		try {
			rawCtx = Reflect.get(raw, "ctx");
		} catch {
			rawCtx = undefined;
		}
		warnSafely([explicitLoggerHolder, ownerCtx, attachedStorageCtx, lastStorageCtx, rawCtx], message);
	};

	const resolveStorage = (): StorageDomainLike | undefined => {
		if (attachedStorageCtx !== undefined) return resolveStorageDomain(attachedStorageCtx);
		// storageDomain 经 inject 挂载后又被卸载时 fail-closed，避免回退抓取陈旧引用。
		if (everAttachedStorageCtx) return undefined;
		return resolveStorageDomain(ownerCtx) ?? resolveStorageDomain(Reflect.get(raw, "ctx"));
	};

	const archivedWorkspacesSlot = new ManagedDomainSlot(
		raw,
		archivedWorkspacesDomainSpec,
		"archivedWorkspacesDomainPromise",
		resolveStorage,
		warn,
	);
	const favoritesSlot = new ManagedDomainSlot(
		raw,
		favoriteDomainSpec,
		"favoriteDomainPromise",
		resolveStorage,
		warn,
	);

	const controller: WorkspaceDomainController = {
		get disposed() {
			return disposed;
		},
		openArchivedWorkspaces: () => archivedWorkspacesSlot.open(),
		openFavorites: () => favoritesSlot.open(),
		invalidateArchivedWorkspacesIfMatches: (domain) => archivedWorkspacesSlot.invalidateActive(domain),
		invalidateFavoritesIfMatches: (domain) => favoritesSlot.invalidateActive(domain),
		attachStorageContext(storageCtx: unknown) {
			if (disposed) return () => Promise.resolve();
			attachedStorageCtx = storageCtx;
			lastStorageCtx = storageCtx;
			everAttachedStorageCtx = true;
			const nextStorage = resolveStorageDomain(storageCtx);
			void archivedWorkspacesSlot.invalidateIfStorageChanged(nextStorage);
			void favoritesSlot.invalidateIfStorageChanged(nextStorage);

			let detached: Promise<void> | undefined;
			return () => {
				if (detached) return detached;
				if (attachedStorageCtx === storageCtx) {
					attachedStorageCtx = undefined;
				}
				detached = Promise.all([
					archivedWorkspacesSlot.invalidateActive(),
					favoritesSlot.invalidateActive(),
				]).then(() => undefined);
				return detached;
			};
		},
		dispose() {
			disposed = true;
			attachedStorageCtx = undefined;
			if (registryDomainControllers.get(raw) === controller) {
				registryDomainControllers.delete(raw);
			}
			return Promise.all([
				archivedWorkspacesSlot.dispose(),
				favoritesSlot.dispose(),
			]).then(() => undefined);
		},
	};
	return controller;
}

function requireActiveDomainController(registry: object, specName: string): WorkspaceDomainController {
	const controller = registryDomainControllers.get(rawRegistryObject(registry));
	if (!controller || controller.disposed) throw createDomainClosedError(specName);
	return controller;
}

/**
 * 统一在控制器仍存活且未被新一代挂载替换的前提下执行域操作：
 * 取域或操作阶段遇公共错误码 `closed` 时最多重开重试一次，避免卸载排队调用
 * 退化为 `TypeError` 或因外部 `closeAll()` / 镜像清空导致假失败。
 */
async function runWithManagedDomain<S extends DomainSpec, T>(
	registry: object,
	specName: string,
	open: (controller: WorkspaceDomainController) => Promise<Domain<S>>,
	invalidateIfMatches: (controller: WorkspaceDomainController, domain: unknown) => Promise<void>,
	operation: (domain: Domain<S>) => Promise<T> | T,
): Promise<T> {
	const raw = rawRegistryObject(registry);
	const controller = requireActiveDomainController(raw, specName);
	let retried = false;
	while (true) {
		if (controller.disposed || registryDomainControllers.get(raw) !== controller) {
			throw createDomainClosedError(specName);
		}
		let domain: Domain<S> | undefined;
		try {
			domain = await open(controller);
			return await operation(domain);
		} catch (error) {
			if (
				retried ||
				errorCode(error) !== "closed" ||
				controller.disposed ||
				registryDomainControllers.get(raw) !== controller
			) {
				throw error;
			}
			retried = true;
			if (domain !== undefined) {
				await invalidateIfMatches(controller, domain);
			}
		}
	}
}

function readArchivedWorkspacesRaw(domain: Domain<typeof archivedWorkspacesDomainSpec>): ArchivedWorkspacesState {
	const raw = domain.global.get() as unknown as Record<string, unknown> | undefined;
	if (raw !== null && typeof raw === "object" && !Array.isArray(raw) && raw.archivedWorkspaces === undefined) {
		return { archivedWorkspaces: [] };
	}
	return archivedWorkspacesStateSchema.parse(raw);
}

function pruneArchivedWorkspaces(
	registry: { requireState(): { workspaceIds: readonly string[] } },
	entries: readonly ArchivedWorkspaceEntry[],
): ArchivedWorkspaceEntry[] {
	const validIds = new Set(registry.requireState().workspaceIds);
	return entries.filter((entry) => validIds.has(entry.workspaceId));
}

function runWithArchivedWorkspacesDomain<T>(
	registry: object,
	operation: (domain: Domain<typeof archivedWorkspacesDomainSpec>) => Promise<T> | T,
): Promise<T> {
	return runWithManagedDomain(
		registry,
		archivedWorkspacesDomainSpec.name,
		(controller) => controller.openArchivedWorkspaces(),
		(controller, domain) => controller.invalidateArchivedWorkspacesIfMatches(domain),
		operation,
	);
}

function runWithFavoriteDomain<T>(
	registry: object,
	operation: (domain: Domain<typeof favoriteDomainSpec>) => Promise<T> | T,
): Promise<T> {
	return runWithManagedDomain(
		registry,
		favoriteDomainSpec.name,
		(controller) => controller.openFavorites(),
		(controller, domain) => controller.invalidateFavoritesIfMatches(domain),
		operation,
	);
}
//#region lib/types/index.js
/**
 * dsh-archive-manager 宿主侧归档会话管理。
 *
 * `deleteManagedSession(sessionId)` 避免与宿主 `workspaceRegistry.deleteSession`
 * （返回 `readonly SessionId[]`）冲突。具备完整新版删除契约的宿主（`canDeleteSessions`
 * + `persistence.capabilities` / `reserveDeletion`）走宿主委托并补做 `cleanSpill`；
 * 其余宿主回退到 `deleteSessionCore`：校验已知会话；实时会话先
 * flush 再 detach；清理投影缓存、归档标记和工作区记账；级联删除 SUBAGENT
 * 与 SIDE（官方 Side Chat）子会话并清理 spill；最后删除转录目录。普通 fork
 * 与 rewind 分支虽有 `parentSession`，但属于独立用户会话，不参与级联。
 *
 * 转录工件删除成功后才提交父会话记账清理；任一步失败均保留归档标记、工作区
 * 记账和头部索引，以便再次调用同一入口完成删除。SUBAGENT / SIDE 级联跨多个
 * 转录工件，无法组成事务：子会话可能已先删除，重试会跳过它们并继续处理仍保留的
 * 父会话。
 * 单会话与批量恢复/删除方法均通过 Typert Remote 暴露给浏览器，并注册到
 * typert.local，避免生产环境只靠 SRC 扫描时 404.
 */
function isJsonlPersistence(persistence: PersistenceCompat) {
	return (
		persistence.name === "session-persistence-jsonl" ||
		persistence.name === "sessionPersistence" ||
		persistence.constructor?.name === "JsonlSessionPersistence"
	);
}

/**
 * Compatibility adapter for the official JSONL backend's session-owned layout.
 * A generic locate() path does NOT grant ownership of its parent directory.
 * Unknown backends/layouts keep artifact-only deletion. Do not prune ancestors.
 */
function jsonlSessionDirectory(persistence: PersistenceCompat, header: Header, location: { kind: string; path: string }) {
	if (
		!isJsonlPersistence(persistence) ||
		location.kind !== "jsonl"
	)
		return;
	// Official JSONL stores its resolved root at construction. Re-resolving a
	// relative config.root after process.chdir() would point to a different store.
	// This backend-specific field is optional; only absolute config is a safe fallback.
	const root = persistence.root ?? persistence.config?.root;
	if (
		typeof root !== "string" ||
		!isAbsolute(root) ||
		!isAbsolute(location.path)
	)
		return;
	// 新版使用不可变代际文件；删除整个已验证的会话目录，避免旧代际被重新发现。
	if (
		!/^session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?$/.test(
			basename(location.path),
		)
	)
		return;
	if (typeof header.id !== "string" || header.id.length === 0) return;
	// Upstream encodes UTF-16 code units as ~XXXX (including lone surrogates).
	const encode = (text: string) =>
		text.replace(
			/[^A-Za-z0-9._-]/g,
			(ch) => `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`,
		);
	const segment =
		header.id === "."
			? "~002E"
			: header.id === ".."
				? "~002E~002E"
				: encode(header.id);
	let project = "_no-cwd";
	if (header.cwd !== void 0) {
		if (typeof header.cwd !== "string" || header.cwd.length === 0) return;
		const readable =
			encode(header.cwd.replace(/[\\/:]+/g, "-")).replace(/^-+/, "") || "root";
		project = `--${readable.slice(0, 251)}--`;
	}
	const directory = join(resolve(root), project, segment);
	if (location.path !== join(directory, basename(location.path))) return;
	return directory;
}

async function pathExists(path: string) {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return false;
		throw error;
	}
}

async function estimatePathSize(path: string): Promise<number> {
	try {
		const s = await lstat(path);
		if (s.isFile()) return s.size;
		if (s.isDirectory()) {
			const entries = await readdir(path, { withFileTypes: true });
			let total = 0;
			for (const entry of entries) {
				if (entry.isFile()) {
					try {
						const fileStat = await lstat(join(path, entry.name));
						total += fileStat.size;
					} catch {}
				}
			}
			return total;
		}
	} catch {
		return 0;
	}
	return 0;
}

class PersistenceStillPresentError extends Error {
	constructor(sessionId: string) {
		super(`session "${sessionId}" is still present in persistence after artifact removal`);
		this.name = "PersistenceStillPresentError";
	}
}

function deletionFailureMessage(error: unknown) {
	// 失败详情会进各语言模板的 {detail}。这里只留宿主原文，不拼中文诊断。
	return errorMessage(error).slice(0, 400);
}

/** alpha.1 读 schema.parse；alpha.2 只接受 create()。两套字段一起带上。 */
function strictCodec(typeSymbol: string, schema: Schema<unknown>) {
	return {
		mode: "strict" as const,
		typeSymbol,
		create: () => schema,
		schema,
	};
}

/** 识别外部 IM 通道会话（兼容旧版 `im:` 前缀与新版 `dsh-im-session-` 前缀）。 */
function isImSessionId(sessionId: string): boolean {
	return sessionId.startsWith("im:") || sessionId.startsWith("dsh-im-session-");
}

/** 经 typert Gateway 暴露的方法。子类与 overlay 共用一份，避免把内部方法（如目录删除和索引清理）也变成 RPC 端点。 */
const ARCHIVE_REMOTE_METHODS = [
	"unarchiveSession",
	"deleteManagedSession",
	"deleteArchivedSessions",
	"archivedSessionMetadata",
	"favoriteSessions",
	"setSessionFavorite",
	"searchArchivedContent",
	"searchSessionContent",
	"previewArchivedSession",
	"diagnoseOrphanSubagents",
	"diagnoseSessionCaches",
	"rebuildSessionCaches",
	"cleanOrphanSubagents",
	"diagnoseDeletedWorkspaces",
	"cleanDeletedWorkspaces",
	"archivedWorkspaces",
	"archiveWorkspace",
	"unarchiveWorkspace",
	"diagnoseReattachableWorkspaces",
	"restoreWorkspaceHistory",
	"moveSessionToWorkspace",
] as const;
function markRemoteMethod(instance: object, method: string) {
	// 模拟 TS 装饰器管线 `@Remote(method)`：`Remote` 返回标准方法装饰器，
	// 这里构造一个 addInitializer 立即以 `this` = instance 执行的装饰器上下文。
	const context = {
		private: false,
		static: false,
		name: method,
		addInitializer(fn: (this: object) => void) {
			fn.call(instance);
		},
	};
	// 装饰器只消费初始化上下文；保持原有注册语义并补齐标准上下文。
	Remote(method)(function () {}, { ...context, kind: "method", access: { has: (value: object) => method in value, get: (value: object) => Reflect.get(value, method) }, metadata: undefined });
}
const sessionIdSchema = {
	parse(value: unknown) {
		if (typeof value !== "string" || value.length === 0)
			throw new TypeError(
				`sessionId must be a non-empty string, got ${String(value)}`,
			);
		return value;
	},
};
const archivedSetSchema = {
	parse(input: unknown) {
		const value = record(input);
		if (typeof value !== "object" || value === null || Array.isArray(value))
			throw new TypeError("result must be an object");
		const ids = value.archivedSessionIds;
		if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))
			throw new TypeError("archivedSessionIds must be a string array");
		return value;
	},
};
const deletedSchema = {
	parse(input: unknown) {
		const value = record(input);
		if (
			typeof value !== "object" ||
			value === null ||
			Array.isArray(value) ||
			value.deleted !== true
		)
			throw new TypeError("deleted must be true");
		return value;
	},
};
const archivedBatchTargetSchema: Schema<BatchTarget> = {
	parse(input: unknown) {
		const value = record(input);
		if (typeof value !== "object" || value === null || Array.isArray(value))
			throw new TypeError("target must be an object");
		if (value.scope === "all" || value.scope === "ungrouped") return value as BatchTarget;
		if (
			value.scope === "workspace" &&
			typeof value.workspaceId === "string" &&
			value.workspaceId.length > 0
		)
			return value as BatchTarget;
		if (
			value.scope === "sessions" &&
			Array.isArray(value.sessionIds) &&
			value.sessionIds.length > 0 &&
			value.sessionIds.every((id) => typeof id === "string" && id.length > 0)
		)
			return value as BatchTarget;
		throw new TypeError(
			"target.scope must be all, ungrouped, workspace with a non-empty workspaceId, or sessions with non-empty sessionIds",
		);
	},
};
const deletedBatchSchema = {
	parse(input: unknown) {
		const value = record(input);
		if (typeof value !== "object" || value === null || Array.isArray(value))
			throw new TypeError("result must be an object");
		for (const key of [
			"requestedSessionIds",
			"deletedSessionIds",
			"skippedSessionIds",
		]) {
			if (
				!Array.isArray(value[key]) ||
				(value[key] as unknown[]).some((id) => typeof id !== "string")
			)
				throw new TypeError(`${key} must be a string array`);
		}
		if (
			!Array.isArray(value.failures) ||
			value.failures.some(
				(failure) =>
					typeof failure !== "object" ||
					failure === null ||
					typeof failure.sessionId !== "string" ||
					typeof failure.message !== "string",
			)
		)
			throw new TypeError("failures must contain sessionId/message objects");
		return value;
	},
};
const archivedSessionMetadataSchema = {
	parse(input: unknown) {
		const value = record(input);
		if (
			typeof value !== "object" ||
			value === null ||
			Array.isArray(value) ||
			!Array.isArray(value.items)
		)
			throw new TypeError("result.items must be an array");
		if (
			value.items.some(
				(item) =>
					typeof item !== "object" ||
					item === null ||
					typeof item.sessionId !== "string" ||
					typeof item.createdAt !== "number" ||
					!Number.isFinite(item.createdAt),
			)
		)
			throw new TypeError("items must contain sessionId/createdAt objects");
		return value;
	},
};
const orphanDiagnosisSchema = {
	parse(value: unknown) {
		const val = record(value);
		if (!val || typeof val.count !== "number" || !Array.isArray(val.items) || typeof val.totalSizeBytes !== "number") {
			throw new TypeError("invalid orphan subagent diagnosis");
		}
		return val;
	},
};
const orphanCleanResultSchema = {
	parse(value: unknown) {
		const val = record(value);
		if (!val || !Array.isArray(val.cleanedSessionIds) || !Array.isArray(val.skippedSessionIds) || !Array.isArray(val.failures)) {
			throw new TypeError("invalid orphan subagent clean result");
		}
		return val;
	},
};
const sessionMoveInputSchema = {
	parse(value: unknown) {
		const val = record(value);
		if (!val || typeof val.sessionId !== "string" || !val.sessionId || typeof val.targetWorkspaceId !== "string" || !val.targetWorkspaceId) {
			throw new TypeError("sessionId and targetWorkspaceId must be non-empty strings");
		}
		return { sessionId: val.sessionId, targetWorkspaceId: val.targetWorkspaceId };
	},
};
const sessionMoveResultSchema = {
	parse(value: unknown) {
		const val = record(value);
		if (!val || val.ok !== true) throw new TypeError("session move result must be ok: true");
		return val;
	},
};
/**
 * Host 严格描述符。网关优先读 typert.local，避免 SRC 扫描缓存
 * 或协议包双份导致 /api/workspaceRegistry/deleteManagedSession 在生产环境 404。
 */
const ARCHIVE_MANAGER_INVOCATIONS = [
	...cacheRebuildInvocations(),
	...favoriteInvocations(),
	...discoveryInvocations(),
	...deletedWorkspaceInvocations(),
	...workspaceArchiveInvocations(),
	{
		id: "@michengai/dsh-archive-manager#workspaceRegistry/unarchiveSession",
		service: "workspaceRegistry",
		namespace: "workspaceRegistry",
		method: "unarchiveSession",
		invocation: { kind: "direct" },
		parameters: [
			{
				name: "sessionId",
				wire: "sessionId",
				source: "json",
				codec: strictCodec("@deepseek-ai/dsh-session/types#SessionId", sessionIdSchema),
			},
		],
		result: strictCodec("@michengai/dsh-archive-manager/types#ArchivedSessionIds", archivedSetSchema),
		sourceLocation: {
			file: "@michengai/dsh-archive-manager/lib/workspace.js",
			line: 1,
			column: 1,
		},
	},
	{
		id: "@michengai/dsh-archive-manager#workspaceRegistry/deleteManagedSession",
		service: "workspaceRegistry",
		namespace: "workspaceRegistry",
		method: "deleteManagedSession",
		invocation: { kind: "direct" },
		parameters: [
			{
				name: "sessionId",
				wire: "sessionId",
				source: "json",
				codec: strictCodec("@deepseek-ai/dsh-session/types#SessionId", sessionIdSchema),
			},
		],
		result: strictCodec("@michengai/dsh-archive-manager/types#Deleted", deletedSchema),
		sourceLocation: {
			file: "@michengai/dsh-archive-manager/lib/workspace.js",
			line: 1,
			column: 1,
		},
	},
	{
		id: "@michengai/dsh-archive-manager#workspaceRegistry/deleteArchivedSessions",
		service: "workspaceRegistry",
		namespace: "workspaceRegistry",
		method: "deleteArchivedSessions",
		invocation: { kind: "direct" },
		parameters: [
			{
				name: "target",
				wire: "target",
				source: "json",
				codec: strictCodec("@michengai/dsh-archive-manager/types#ArchivedBatchTarget", archivedBatchTargetSchema),
			},
		],
		result: strictCodec("@michengai/dsh-archive-manager/types#DeletedBatch", deletedBatchSchema),
		sourceLocation: {
			file: "@michengai/dsh-archive-manager/lib/workspace.js",
			line: 1,
			column: 1,
		},
	},
	{
		id: "@michengai/dsh-archive-manager#workspaceRegistry/archivedSessionMetadata",
		service: "workspaceRegistry",
		namespace: "workspaceRegistry",
		method: "archivedSessionMetadata",
		invocation: { kind: "direct" },
		parameters: [],
		result: strictCodec("@michengai/dsh-archive-manager/types#ArchivedSessionMetadata", archivedSessionMetadataSchema),
		sourceLocation: {
			file: "@michengai/dsh-archive-manager/lib/workspace.js",
			line: 1,
			column: 1,
		},
	},
	{
		id: "@michengai/dsh-archive-manager#workspaceRegistry/diagnoseOrphanSubagents",
		service: "workspaceRegistry",
		namespace: "workspaceRegistry",
		method: "diagnoseOrphanSubagents",
		invocation: { kind: "direct" },
		parameters: [],
		result: strictCodec("@michengai/dsh-archive-manager/types#OrphanSubagentDiagnosis", orphanDiagnosisSchema),
		sourceLocation: {
			file: "@michengai/dsh-archive-manager/lib/workspace.js",
			line: 1,
			column: 1,
		},
	},
	{
		id: "@michengai/dsh-archive-manager#workspaceRegistry/cleanOrphanSubagents",
		service: "workspaceRegistry",
		namespace: "workspaceRegistry",
		method: "cleanOrphanSubagents",
		invocation: { kind: "direct" },
		parameters: [
			{
				name: "target",
				wire: "target",
				source: "json",
				acceptsUndefined: true,
				codec: strictCodec("@michengai/dsh-archive-manager/types#CleanOrphanTarget", {
					parse(v: unknown) {
						if (v === undefined || v === null) return {};
						const val = record(v);
						if (!val) throw new TypeError("target must be an object");
						if (val.sessionIds !== undefined && (!Array.isArray(val.sessionIds) || val.sessionIds.some((id) => typeof id !== "string"))) {
							throw new TypeError("sessionIds must be an array of strings");
						}
						return val;
					},
				}),
			},
		],
		result: strictCodec("@michengai/dsh-archive-manager/types#CleanOrphanResult", orphanCleanResultSchema),
		sourceLocation: {
			file: "@michengai/dsh-archive-manager/lib/workspace.js",
			line: 1,
			column: 1,
		},
	},
	{
		id: "@michengai/dsh-archive-manager#workspaceRegistry/moveSessionToWorkspace",
		service: "workspaceRegistry",
		namespace: "workspaceRegistry",
		method: "moveSessionToWorkspace",
		invocation: { kind: "direct" },
		parameters: [
			{
				name: "input",
				wire: "input",
				source: "json",
				codec: strictCodec("@michengai/dsh-archive-manager/types#SessionMoveInput", sessionMoveInputSchema),
			},
		],
		result: strictCodec("@michengai/dsh-archive-manager/types#SessionMoveResult", sessionMoveResultSchema),
		sourceLocation: {
			file: "@michengai/dsh-archive-manager/lib/workspace.js",
			line: 1,
			column: 1,
		},
	},
];
const ARCHIVE_MANAGER_TYPERT = {
	package: "@michengai/dsh-archive-manager",
	face: "host",
	schemas: [],
	model: { services: [], events: [], objects: [] },
	invocations: ARCHIVE_MANAGER_INVOCATIONS,
};
function registerHostRemote(ctx: HostContext) {
	const existing = ctx.get("typert");
	if (existing !== undefined) {
		existing.register(ARCHIVE_MANAGER_TYPERT as TypertContribution);
		return;
	}
	ctx.inject(["typert"], (typertCtx) => {
		typertCtx.typert.register(ARCHIVE_MANAGER_TYPERT as TypertContribution);
	});
}
/** 把归档远程方法挂到调用方自己的 fiber 上，服务停用时由该 fiber 卸下。 */
export function bindArchiveManagerRemote(ctx: Context): () => void {
	const typert = ctx.get("typert") as { register?(value: TypertContribution): unknown } | undefined;
	if (typert === undefined || typeof typert.register !== "function") {
		throw new Error("archive-manager: typert is unavailable");
	}
	try {
		const dispose = typert.register(ARCHIVE_MANAGER_TYPERT as TypertContribution);
		return typeof dispose === "function" ? () => { dispose(); } : () => {};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		// 热重载若没撤掉上一次注册，再次启用不能因此起不来。
		if (!message.includes("already registered")) throw error;
		return () => {};
	}
}
type RestorableWorkspaceConstructor = new (ctx: Context) => Omit<InstanceType<WorkspaceConstructor>, "create"> & {
	unarchiveSession(sessionId: string): Promise<unknown>;
	create(path: string, title?: string): ReturnType<InstanceType<WorkspaceConstructor>["create"]>;
};
const missingCacheSources = new WeakMap<object, Map<string, string>>();
function isSessionNotFoundError(error: unknown, sessionId?: string): boolean {
	if (!error || typeof error !== "object") return false;
	const name = "name" in error ? String(error.name) : "";
	if (name === "SessionPersistenceNotFoundError") return true;
	const code = "code" in error ? String(error.code) : "";
	if (code === "ENOENT") return true;
	const message = "message" in error ? String(error.message) : "";
	if (sessionId && message.includes(`session "${sessionId}" not found`)) return true;
	if (message.endsWith("not found") && message.includes("session")) return true;
	return false;
}
var ArchiveWorkspaceRegistry = class extends (WorkspaceRegistry as unknown as RestorableWorkspaceConstructor) {
	static inject = [
		"storageDomain",
		"sessionPersistence",
		"sessionProjectionCache",
		"typert",
	];
	declare typertRemote: TypertGatewayBinding<this>;
	declare favoriteDomainPromise: Promise<Domain<typeof favoriteDomainSpec>> | undefined;
	declare archivedWorkspacesDomainPromise: Promise<Domain<typeof archivedWorkspacesDomainSpec>> | undefined;
	constructor(ctx: Context) {
		super(ctx);
		this.typertRemote = bindTypertRemote(this, this.name);
		for (const method of ARCHIVE_REMOTE_METHODS) markRemoteMethod(this, method);
		registerHostRemote(this.ctx);
		const domainController = createWorkspaceDomainController(this, { ownerCtx: this.ctx });
		registryDomainControllers.set(this, domainController);
		if (typeof this.ctx.effect === "function") {
			this.ctx.effect(() => () => domainController.dispose(), "archive-manager: 域存储关闭");
		}
	}
	/** 独立工作区归档域：只保存插件隐藏的工作区 ID 与归档时间，不改写官方工作区数据结构。 */
	async archivedWorkspacesDomain() {
		return requireActiveDomainController(this, archivedWorkspacesDomainSpec.name).openArchivedWorkspaces();
	}
	async archivedWorkspaces(): Promise<ArchivedWorkspacesState> {
		return this.enqueueOperation(async () => {
			return runWithArchivedWorkspacesDomain(this, async (domain) => {
				const state = readArchivedWorkspacesRaw(domain);
				const kept = pruneArchivedWorkspaces(this, state.archivedWorkspaces);
				if (kept.length !== state.archivedWorkspaces.length) {
					await domain.global.set({ archivedWorkspaces: kept });
				}
				return { archivedWorkspaces: kept };
			});
		});
	}
	/** 内部只读快照：不修剪、不写回、不广播；读取失败直接抛错。 */
	async archivedWorkspacesReadOnly(): Promise<ArchivedWorkspacesState> {
		return runWithArchivedWorkspacesDomain(this, async (domain) => {
			const state = readArchivedWorkspacesRaw(domain);
			return { archivedWorkspaces: state.archivedWorkspaces.map((entry) => ({ ...entry })) };
		});
	}
	async archiveWorkspace(input: unknown): Promise<ArchivedWorkspacesState> {
		const { workspaceId } = workspaceArchiveInputSchema.parse(input);
		return this.enqueueOperation(async () => {
			requireActiveDomainController(this, archivedWorkspacesDomainSpec.name);
			if (!this.requireState().workspaceIds.includes(workspaceId) || this.get(workspaceId as never) === undefined) {
				throw new Error(`工作区不存在: ${workspaceId}`);
			}
			return runWithArchivedWorkspacesDomain(this, async (domain) => {
				const state = readArchivedWorkspacesRaw(domain);
				const kept = pruneArchivedWorkspaces(this, state.archivedWorkspaces);
				if (!kept.some((entry) => entry.workspaceId === workspaceId)) {
					kept.push({ workspaceId, archivedAt: Date.now() });
				}
				const next = archivedWorkspacesStateSchema.parse({ archivedWorkspaces: kept });
				await domain.global.set(next);
				return next;
			});
		});
	}
	async unarchiveWorkspace(input: unknown): Promise<ArchivedWorkspacesState> {
		const { workspaceId } = workspaceArchiveInputSchema.parse(input);
		return this.enqueueOperation(async () => {
			return runWithArchivedWorkspacesDomain(this, async (domain) => {
				const state = readArchivedWorkspacesRaw(domain);
				const kept = pruneArchivedWorkspaces(this, state.archivedWorkspaces);
				const filtered = kept.filter((entry) => entry.workspaceId !== workspaceId);
				const next = archivedWorkspacesStateSchema.parse({ archivedWorkspaces: filtered });
				if (filtered.length !== state.archivedWorkspaces.length) {
					await domain.global.set(next);
				}
				return next;
			});
		});
	}
	async unarchiveWorkspaceIfArchived(workspaceId: string): Promise<boolean> {
		return this.enqueueOperation(async () => {
			return runWithArchivedWorkspacesDomain(this, async (domain) => {
				const state = readArchivedWorkspacesRaw(domain);
				if (!state.archivedWorkspaces.some((entry) => entry.workspaceId === workspaceId)) {
					return false;
				}
				const kept = pruneArchivedWorkspaces(this, state.archivedWorkspaces).filter((entry) => entry.workspaceId !== workspaceId);
				await domain.global.set(archivedWorkspacesStateSchema.parse({ archivedWorkspaces: kept }));
				return true;
			});
		});
	}
	override async create(path: string, title?: string) {
		const entity = await super.create(path, title);
		if (entity?.id) {
			await this.unarchiveWorkspaceIfArchived(entity.id);
		}
		return entity;
	}
	/** 只读取归档日志；已有实时实例读取快照，不调用 prepare、enter 或恢复接口。 */
	async readArchivedConversation(sessionId: string) {
		const ensureArchived = () => {
			if (!this.requireState().archivedSessionIds.includes(sessionId)) throw new Error("会话已不在归档中，请刷新列表");
		};
		ensureArchived();
		const events = await this.readConversationEvents(sessionId);
		ensureArchived();
		return extractConversation(events);
	}
	/** 复用宿主只读接口读取事件，不激活会话。 */
	async readConversationEvents(sessionId: string) {
        const live = this.ctx.get("sessions")?.get(sessionId);
        if (typeof live?.snapshotEvents === "function") return live.snapshotEvents();
        const persistence = this.ctx.get("sessionPersistence");
        if (!persistence || typeof persistence.open !== "function") throw new Error("当前宿主不支持只读会话，请打开完整会话查看");
        return (await this.readStoredProjectionSource(persistence, sessionId)).events;
    }
    /** 有界并发检索限定批次会话，保持返回条目与失败列表顺序与输入一致。 */
    private async searchContentBatch(
        input: unknown,
        readMessages: (sessionId: string) => Promise<ReturnType<typeof extractConversation>>,
        verifyKnown = false
    ) {
        const { sessionIds, query } = searchInputSchema.parse(input);
        const outcomes: Array<
            | { ok: true; item?: { sessionId: string; seq: number; snippet: string } }
            | { ok: false; failure: { sessionId: string; message: string } }
        > = new Array(sessionIds.length);
        let cursor = 0;
        const workerCount = Math.min(4, sessionIds.length);
        const runWorker = async () => {
            while (cursor < sessionIds.length) {
                const index = cursor++;
                const sessionId = sessionIds[index];
                try {
                    if (verifyKnown && !(await this.sessionKnown(sessionId))) throw new Error("会话不存在，请刷新列表");
                    const messages = await readMessages(sessionId);
                    if (verifyKnown && !(await this.sessionKnown(sessionId))) throw new Error("会话已移除，请刷新列表");
                    const match = findContentMatch(messages, query);
                    outcomes[index] = match ? { ok: true, item: { sessionId, ...match } } : { ok: true };
                } catch (error) {
                    outcomes[index] = { ok: false, failure: { sessionId, message: errorMessage(error).slice(0, 500) } };
                }
            }
        };
        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        const items: { sessionId: string; seq: number; snippet: string }[] = [];
        const failures: { sessionId: string; message: string }[] = [];
        for (const outcome of outcomes) {
            if (outcome.ok) {
                if (outcome.item) items.push(outcome.item);
            } else {
                failures.push(outcome.failure);
            }
        }
        return { items, failures };
    }
    /** 已归档与未归档共用正文检索；只读已知会话，不激活或改变归档状态。 */
    async searchSessionContent(input: unknown) {
        return this.searchContentBatch(
            input,
            async (sessionId) => extractConversation(await this.readConversationEvents(sessionId)),
            true
        );
    }
    /** 输入为限定批次的归档 ID 和关键词，逐条返回命中或失败。 */
    async searchArchivedContent(input: unknown) {
        return this.searchContentBatch(input, (sessionId) => this.readArchivedConversation(sessionId));
    }
	/** 返回最近八条对话或关键词附近的八条，单条最多 2000 字，不写入宿主数据。 */
	async previewArchivedSession(input: unknown) {
		const { sessionId, query } = previewInputSchema.parse(input);
		return { sessionId, ...previewConversation(await this.readArchivedConversation(sessionId), query) };
	}
	/** 独立收藏域不改变官方工作区数据结构；旧版本回退时可保留收藏。 */
	async favoriteDomain() {
		return requireActiveDomainController(this, favoriteDomainSpec.name).openFavorites();
	}
	/** 返回宿主保存的收藏；读取时清理已确认不存在的会话。 */
	async favoriteSessions() {
		const checkArtifactMissing = this.sessionArtifactMissing;
		return this.enqueueOperation(async () => {
			return runWithFavoriteDomain(this, async (domain) => {
				const state = favoriteStateSchema.parse(domain.global.get());
				const kept = [];
				for (const id of state.favoriteSessionIds) {
					// 实时会话可能尚未落盘；索引未知或读取失败都不能作为永久删除依据。
					if (this.ctx.get("sessions")?.get(id) !== undefined || !(await checkArtifactMissing.call(this, id))) kept.push(id);
				}
				if (kept.length !== state.favoriteSessionIds.length) await domain.global.set({ favoriteSessionIds: kept });
				return { favoriteSessionIds: kept };
			});
		});
	}
	/** 内部只读快照：不修剪、不写回、不广播；收藏域损坏或读取失败直接抛错。 */
	async favoriteSessionsReadOnly(): Promise<{ favoriteSessionIds: string[] }> {
		return runWithFavoriteDomain(this, async (domain) => {
			const state = favoriteStateSchema.parse(domain.global.get());
			return { favoriteSessionIds: [...state.favoriteSessionIds] };
		});
	}
	/** 设置单条收藏，串行写入避免不同浏览器相互覆盖。 */
	async setSessionFavorite(input: unknown) {
		const { sessionId, favorite } = favoriteInputSchema.parse(input);
		return this.enqueueOperation(async () => {
			requireActiveDomainController(this, favoriteDomainSpec.name);
			if (favorite && !(await this.sessionKnown(sessionId))) throw new Error("会话不存在，无法收藏");
			return runWithFavoriteDomain(this, async (domain) => {
				const state = favoriteStateSchema.parse(domain.global.get());
				const ids = new Set(state.favoriteSessionIds);
				if (favorite) ids.add(sessionId); else ids.delete(sessionId);
				const next = favoriteStateSchema.parse({ favoriteSessionIds: [...ids] });
				await domain.global.set(next);
				return next;
			});
		});
	}
	/**
	 * 确证会话工件在物理上是否已经彻底缺失。
	 * 注意：官方 jsonl 的 stat() 在日志第一行 JSON 损坏、为空或格式异常时也会返回 undefined，
	 * 不能单凭 stat() === undefined 断定文件不存在；
	 * 必须结合 findLog(sessionId) 以及物理存储根目录扫描，确证磁盘上没有任何工件或目录残留。
	 */
	async sessionArtifactMissing(sessionId: string) {
		const persistence = this.ctx.get("sessionPersistence");
		if (!persistence) return false;

		// 1. 若宿主持久化提供了 findLog，它纯物理探测日志文件是否存在，不受第一行 JSON 损坏或空文件干扰
		if (typeof persistence.findLog === "function") {
			try {
				const found = await persistence.findLog(sessionId);
				if (found !== undefined) return false;
			} catch {
				return false;
			}
		}

		// 2. 检查官方 JSONL 根目录：物理扫描各 project 目录下是否存在该 session 的目录
		const root = persistence.root ?? persistence.config?.root;
		if (typeof root === "string" && isAbsolute(root)) {
			try {
				const encode = (text: string) => text.replace(/[^A-Za-z0-9._-]/g, (ch) => `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`);
				const segment = sessionId === "." ? "~002E" : sessionId === ".." ? "~002E~002E" : encode(sessionId);
				const projects = await readdir(root);
				for (const proj of projects) {
					if (await pathExists(join(root, proj, segment))) {
						return false;
					}
				}
			} catch {}
		}

		// 3. 通用兜底：stat
		if (typeof persistence?.stat !== "function") return false;
		try {
			return (await persistence.stat(sessionId)) === undefined;
		} catch (error) {
			this.ctx.logger.warn(
				`archive-manager: could not stat archived session "${sessionId}": ${String(error)}`,
			);
			return false;
		}
	}
	/**
	 * 从归档集合摘掉已经确认不存在的会话。打开归档列表时调用。
	 * 读不出头部的标记留在持久集合里，只从本次元数据结果里隐藏。
	 */
	async pruneUnknownArchivedSessionIds() {
		return this.enqueueOperation(async () => {
			const state = this.requireState();
			const listed = new Set();
			for (const item of await this.listStoredHeaders()) {
				const header = item.header ?? item;
				if (typeof header?.id === "string") listed.add(header.id);
			}
			const sessions = this.ctx.get("sessions");
			const kept = [];
			const seen = new Set();
			for (const sessionId of state.archivedSessionIds) {
				if (seen.has(sessionId)) continue;
				seen.add(sessionId);
				if (sessions?.get(sessionId) !== undefined) {
					kept.push(sessionId);
					continue;
				}
				if (listed.has(sessionId)) {
					kept.push(sessionId);
					continue;
				}
				if (await this.sessionArtifactMissing(sessionId)) {
					this.forgetIndexedSession(sessionId);
					const projCache = this.ctx.get("sessionProjectionCache");
					if (projCache !== undefined) {
						try { await projCache.requireTable().delete(sessionId); }
						catch (e) { this.ctx.logger.warn(`archive-manager: cleanup projection cache for missing session "${sessionId}" failed: ${String(e)}`); }
					}
					continue;
				}
				kept.push(sessionId);
			}
			if (
				kept.length === state.archivedSessionIds.length &&
				kept.every((id, index) => id === state.archivedSessionIds[index])
			)
				return kept;
			await this.setState({ ...state, archivedSessionIds: kept });
			return kept;
		});
	}
	/** 仅返回归档头部元数据；不读取正文、不重建或补写投影缓存。 */
	async archivedSessionMetadata() {
		await this.pruneUnknownArchivedSessionIds();
		const items = [];
		for (const sessionId of this.requireState().archivedSessionIds) {
			try {
				const header = await this.readSessionHeader(sessionId);
				if (typeof header.createdAt === "number" && Number.isFinite(header.createdAt))
					items.push({ sessionId, createdAt: header.createdAt });
			} catch (error) {
				this.ctx.logger.warn(
					`archive-manager: could not read creation time for archived session "${sessionId}": ${String(error)}`,
				);
			}
		}
		return { items };
	}
	/** 普通冷会话（含 rewind，不含子代理、支线对话、未知起源、IM 通道、活跃及活动中会话）均支持重建。 */
	async cacheRebuildEligible(header: Header) {
		if ((header.origin !== undefined && header.origin !== "rewind") || isImSessionId(header.id) || this.ctx.get("sessions")?.get(header.id) !== undefined) return false;
		const activity = await this.ctx.waterfall("workspace/session-activity", { sessionId: header.id as never }, () => Promise.resolve([]));
		return activity.length === 0 && this.ctx.get("sessions")?.get(header.id) === undefined;
	}
	/** 零 I/O 读取官方投影缓存：0.3.0+ 使用 sessionProjections.getProjectionsFromCache，0.2.x 回退 cachedSnapshot。 */
	readCachedProjections(header: Header, keys?: readonly string[]) {
		const projections = this.ctx.get("sessionProjections");
		if (typeof projections?.getProjectionsFromCache === "function") {
			try {
				return projections.getProjectionsFromCache(header, keys);
			} catch (error) {
				this.ctx.logger?.warn?.(`archive-manager: 读取官方投影缓存失败，回退旧缓存接口: ${String(error)}`);
			}
		}
		const cache = this.ctx.get("sessionProjectionCache");
		return typeof cache?.cachedSnapshot === "function" ? cache.cachedSnapshot(header) : undefined;
	}
	/** 检测仅读取头部与官方缓存，不读取会话正文。 */
	usableSessionListCache(header: Header) {
		const snapshot = this.readCachedProjections(header, ["title"]);
		return snapshot !== undefined && Object.hasOwn(snapshot.values, "title");
	}
	async diagnoseSessionCaches(): Promise<CacheDiagnosis> {
		const cache = this.ctx.get("sessionProjectionCache");
		if (!cache) throw new Error("Official session projection cache is unavailable");
		const items = [];
		const index = (this as unknown as { headers?: Map<string, Header> }).headers;
		const headers = index?.size ? Array.from(index.values()) : await this.listStoredHeaders();
		const missing = missingCacheSources.get(Reflect.get(this, symbols.original) ?? this);
		for (const header of headers) {
			if (!(await this.cacheRebuildEligible(header)) || this.usableSessionListCache(header)) continue;
			const identity = cacheIdentity(header);
			if (missing?.get(header.id) === identity) {
				// 已明确缺源的条目：未确认日志已恢复可用前保持抑制，避免提示清不掉；
				// 若查询发生异常则解除抑制，让用户看到并排查具体错误。
				let shouldContinue = false;
				try {
					const sourceMissing = await this.cacheSourceMissing(header.id, identity);
					if (sourceMissing === true) shouldContinue = true;
					else if (sourceMissing === undefined && !await this.readSessionHeaderDirect(header.id)) shouldContinue = true;
				} catch { /* 无法确认缺源，保留候选并排查错误。 */ }
				if (shouldContinue) continue;
				missing.delete(header.id);
			}
			items.push({ sessionId: header.id, identity });
		}
		return { count: items.length, items };
	}
	markMissingCacheSource(sessionId: string, identity: string) {
		const registry = Reflect.get(this, symbols.original) ?? this;
		const previous = missingCacheSources.get(registry) ?? new Map<string, string>();
		previous.set(sessionId, identity);
		missingCacheSources.set(registry, previous);
	}
	/** stat 也会对坏头部返回空；仅在宿主工件查找明确返回空时才算缺源。 */
	async cacheSourceMissing(sessionId: string, identity?: string): Promise<boolean | undefined> {
		const persistence = this.ctx.sessionPersistence;
		if (typeof persistence?.findLog !== "function") return undefined;
		const missing = await persistence.findLog(sessionId) === undefined;
		const expectedIdentity = identity ?? (this.headers?.get(sessionId) ? cacheIdentity(this.headers.get(sessionId)!) : undefined);
		if (missing && expectedIdentity) {
			this.markMissingCacheSource(sessionId, expectedIdentity);
		}
		return missing;
	}
	/** 定向读取持久化头部，优先单会话 stat 避免全量枚举，无 stat 时安全回退。 */
	async readSessionHeaderDirect(sessionId: string): Promise<Header | undefined> {
		const persistence = this.ctx.sessionPersistence;
		if (typeof persistence?.stat === "function") {
			const snapshot = await persistence.stat(sessionId);
			return (snapshot as { header?: Header } | undefined)?.header;
		}
		return (await this.listStoredHeaders()).find(h => h.id === sessionId);
	}
	/** 与删除共用官方工作区队列；冷写入会同步加入官方域写入链，
	 * 回读超时也不会取消已入队的写入，因此后续删除会排在该写入之后。 */
	async rebuildSessionCaches(input: unknown): Promise<CacheRebuildResult> {
		const { items } = cacheRebuildInput.parse(input);
		const result: CacheRebuildResult = { rebuiltSessionIds: [], skippedSessionIds: [], failures: [] };
		for (const item of [...new Map(items.map(row => [row.sessionId, row])).values()]) {
			await this.enqueueOperation(async () => {
				let stage: "lookup" | "read" | "save" = "lookup";
				try {
					const cache = this.ctx.get("sessionProjectionCache");
					const sessionData = this.ctx.get("sessionData");
					const projections = this.ctx.get("sessionProjections");
					const hasColdSnapshot = typeof cache?.coldSnapshot === "function";
					const hasWritePath = typeof cache?.write === "function" && typeof sessionData?.open === "function";
					const readHeader = async () => {
						const header = await this.readSessionHeaderDirect(item.sessionId);
						if (header) return header;
						const missing = await this.cacheSourceMissing(item.sessionId, item.identity);
						if (missing === false) throw new Error("The source log exists, but its session header could not be read.");
						if (missing) (result.missingSourceSessionIds ??= []).push(item.sessionId);
						return undefined;
					};
					if (!cache || (!hasColdSnapshot && !hasWritePath)) { stage = "save"; throw new Error("Official session projection cache is unavailable"); }
					// 定向读取持久化头部，不使用工作区可能陈旧的内存索引。
					const header = await readHeader();
					if (!header || cacheIdentity(header) !== item.identity || !(await this.cacheRebuildEligible(header)) || this.usableSessionListCache(header)) {
						result.skippedSessionIds.push(item.sessionId); return;
					}
					stage = "read";
					let source: ColdCacheSource<Header, unknown>;
					try {
						source = hasColdSnapshot
							? await this.readStoredProjectionSource(this.ctx.sessionPersistence, item.sessionId)
							: await this.readColdProjectionData(sessionData!, item.sessionId);
					} catch (readError) {
						const confirmed = await this.cacheSourceMissing(item.sessionId, item.identity);
						if (confirmed === true || (confirmed !== false && isSessionNotFoundError(readError, item.sessionId))) {
							this.markMissingCacheSource(item.sessionId, item.identity);
							(result.missingSourceSessionIds ??= []).push(item.sessionId);
							result.skippedSessionIds.push(item.sessionId);
							return;
						}
						throw readError;
					}
					stage = "lookup";
					const current = await readHeader();
					if (!current || cacheIdentity(current) !== item.identity || cacheIdentity(source.meta) !== item.identity || !(await this.cacheRebuildEligible(current))) {
						result.skippedSessionIds.push(item.sessionId); return;
					}
					stage = "save";
					await confirmColdCacheWrite(cache, source, { projections });
					result.rebuiltSessionIds.push(item.sessionId);
				} catch (error) { result.failures.push({ sessionId: item.sessionId, stage, message: errorMessage(error).slice(0, 500) }); }
			});
		}
		return result;
	}
	/** 0.3.0+ 只读打开会话数据视图供 cache.write 使用：底层立即关闭只读句柄，绝不写入日志或激活会话。 */
	async readColdProjectionData(sessionData: SessionDataCompat, sessionId: string): Promise<ColdCacheSource<Header, unknown>> {
		const data = await sessionData.open!(sessionId, { mode: "read" });
		return {
			meta: data.header,
			inheritedEventCount: data.inheritedEventCount,
			data,
		};
	}
	/** 0.2.x 冷读来源：只读句柄用完必须关闭，避免激活 Agent 或写入会话日志。 */
	async readStoredProjectionSource(persistence: PersistenceCompat, sessionId: string) {
		const handle = await persistence.open(sessionId, "read");
		try {
			const { events } = await handle.read(0);
			return {
				meta: handle.header,
				inheritedEventCount: handle.inheritedEventCount,
				events,
			};
		} finally {
			await handle.close();
		}
	}
	/** 官方负责移出归档集合。这里只补远程接口需要的当前集合，不补工作区记账。 */
	async unarchiveSession(sessionId: string) {
		await super.unarchiveSession(sessionId);
		return { archivedSessionIds: [...this.requireState().archivedSessionIds] };
	}
	/**
	 * 按作用域永久删除归档会话。跨会话文件删除无法组成事务，因此继续处理
	 * 后续目标并把成功、并发消失和失败分别返回给客户端。
	 */
	async deleteArchivedSessions(target: unknown) {
		return this.enqueueOperation(async () => {
			const requestedSessionIds = this.archivedSessionIdsForTarget(target);
			const deletedSessionIds = [];
			const skippedSessionIds = [];
			const failures = [];
			// 整批共用一份缓冲：物理清理逐条做，持久化域写入与客户端移除通知
			// 在最后统一提交，避免每条会话都广播一次工作区状态（见 #142）。
			const deferred: DeferredSessionCleanup = { bookkeeping: [], notifications: [] };
			// 只给本批级联枚举复用，避免每个目标重复读取存储列表。
			let descendantHeaders: Header[] | undefined;
			try {
				descendantHeaders = await this.listStoredHeaders();
			} catch (error) {
				this.ctx.logger.warn(
					`archive-manager: batch descendant listing failed; each cascade will retry: ${String(error)}`,
				);
			}
			for (const sessionId of requestedSessionIds) {
				try {
					const result = await this.deleteSessionCore(sessionId, descendantHeaders, deferred);
					if (result?.skipped) skippedSessionIds.push(sessionId);
					else deletedSessionIds.push(sessionId);
				} catch (error) {
					failures.push({ sessionId, message: deletionFailureMessage(error) });
				}
			}
			failures.push(...await this.flushDeferredSessionCleanup(deferred));
			return {
				requestedSessionIds,
				deletedSessionIds,
				skippedSessionIds,
				failures,
			};
		});
	}
	/**
	 * 提交批量删除缓冲的记账与通知。
	 * 归档集合与每个工作区各写一次，移除通知按删除顺序逐条发出（宿主没有批量移除事件）。
	 * 两个写入各自隔离：归档集合写失败不能连带跳过工作区记账（单条路径原本也是
	 * 各会话独立）；任一失败都把涉及的会话如实计入 failures，保留痕迹便于重试。
	 * 物理删除已经完成，通知仍要发出，否则客户端会一直显示已删掉的会话。
	 */
	private async flushDeferredSessionCleanup(deferred: DeferredSessionCleanup) {
		const failures: { sessionId: string; message: string }[] = [];
		if (deferred.bookkeeping.length > 0) {
			let markersError: unknown;
			try {
				await this.removeSessionMarkersFor(deferred.bookkeeping);
			} catch (error) {
				markersError = error;
			}
			let accountsError: unknown;
			try {
				await this.removeFromWorkspaceAccountsFor(deferred.bookkeeping);
			} catch (error) {
				accountsError = error;
			}
			const error = markersError ?? accountsError;
			if (error !== void 0) {
				const message = deletionFailureMessage(error);
				for (const sessionId of deferred.bookkeeping) failures.push({ sessionId, message });
			}
		}
		for (const sessionId of deferred.notifications) this.publishDeletedSession(sessionId);
		return failures;
	}
	/** 从全局状态中移除已删除会话的归档与置顶标记；兼容缺少 pinnedSessionIds 的旧状态。 */
	private async removeSessionMarkers(sessionId: string) {
		await this.removeSessionMarkersFor([sessionId]);
	}
	/** 批量版本：整批只写一次归档集合，避免每条会话各广播一次全局状态。 */
	private async removeSessionMarkersFor(sessionIds: readonly string[]) {
		const drop = new Set(sessionIds);
		const state = this.requireState();
		const archivedSessionIds = state.archivedSessionIds.filter((id) => !drop.has(id));
		const pinnedList = Array.isArray(state.pinnedSessionIds) ? state.pinnedSessionIds : undefined;
		const pinnedSessionIds = pinnedList === void 0 ? undefined : pinnedList.filter((id) => !drop.has(id));
		const archivedChanged = archivedSessionIds.length !== state.archivedSessionIds.length;
		const pinnedChanged = pinnedList?.some((id) => drop.has(id)) ?? false;
		if (!archivedChanged && !pinnedChanged) return;
		await this.setState({
			...state,
			archivedSessionIds,
			...(pinnedSessionIds !== undefined ? { pinnedSessionIds } : {}),
		});
	}
	/** 删除未知会话遗留的投影行、spill、工作区记账和归档标记。 */
	async cleanupUnknownArchivedSession(sessionId: string, deferred?: DeferredSessionCleanup) {
		const projCache = this.ctx.get("sessionProjectionCache");
		if (projCache !== void 0) await projCache.requireTable().delete(sessionId);
		await this.cleanSpill(sessionId);
		// 批量路径统一到缓冲里提交，避免每条会话各写一次持久化域。
		if (deferred !== void 0) {
			deferred.bookkeeping.push(sessionId);
			return;
		}
		await this.removeFromWorkspaceAccounts(sessionId);
		await this.removeSessionMarkers(sessionId);
	}
	/** 以归档集合顺序解析批量目标，避免依赖浏览器尚未加载完整的摘要投影。 */
	archivedSessionIdsForTarget(input: unknown) {
		const target = archivedBatchTargetSchema.parse(input);
		const state = this.requireState();
		const archivedSessionIds = [...new Set(state.archivedSessionIds)];
		if (target.scope === "all") return archivedSessionIds;
		if (target.scope === "sessions") {
			const selected = new Set(target.sessionIds);
			return archivedSessionIds.filter((id) => selected.has(id));
		}
		if (target.scope === "workspace") {
			const workspace = this.requireTable().get(target.workspaceId);
			if (workspace === void 0)
				throw new Error(`unknown workspace "${target.workspaceId}"`);
			const accounted = new Set(workspace.sessionIds);
			return archivedSessionIds.filter((id) => accounted.has(id));
		}
		const accounted = /* @__PURE__ */ new Set();
		const table = this.requireTable();
		for (const workspaceId of state.workspaceIds) {
			for (const sessionId of table.get(workspaceId)?.sessionIds ?? [])
				accounted.add(sessionId);
		}
		return archivedSessionIds.filter((id) => !accounted.has(id));
	}
	/**
	 * 永久删除一个会话及其全部痕迹（转录目录、工作区记账、归档标记、
	 * 投影缓存行）。方法名与宿主 `workspaceRegistry.deleteSession` 解耦，
	 * 避免覆盖宿主返回值契约（`readonly SessionId[]`）。
	 * @param sessionId - 要删除的会话。
	 * @returns 持久化完成后的 `{ deleted: true }`。未知会话清掉残留痕迹后同样返回成功，不抛错。
	 */
	async deleteManagedSession(sessionId: string) {
		const hostDeleteSession = resolveHostDeleteSession(this);
		if (hostDeleteSession !== undefined) {
			// 宿主 deleteSession() 内部会调用 enqueueOperation(() => forgetDeletedSessions(...))，
			// 因此委托调用必须位于 this.enqueueOperation() 之外，否则必定死锁。
			if (!(await this.sessionKnown(sessionId))) {
				await this.enqueueOperation(() => this.cleanupUnknownArchivedSession(sessionId));
				return { deleted: true };
			}
			let deletedIds: unknown;
			try {
				deletedIds = await hostDeleteSession.call(rawRegistryObject(this), sessionId);
			} catch (error) {
				if (isWorkspaceUnknownSessionError(error)) {
					await this.enqueueOperation(() => this.cleanupUnknownArchivedSession(sessionId));
					return { deleted: true };
				}
				throw error;
			}
			// dsh-spill-local@0.4.1-alpha.2 未监听 workspace/session-deleted，委托删除后补做 best-effort spill 清理；
			// dsh-session-projection-cache@0.4.1-alpha.2 虽监听该事件，但宿主 announceDeletion 不等待并行监听结算，
			// 因此这里也需 await 删除投影缓存行，确保 deleteManagedSession 返回前缓存已完成串行化清理（防止并发 rebuild 读到旧行，见 Issue #88）。
			// 不要自行 emit("api-session/removed")，宿主 api-session-controller 已监听 workspace/session-deleted 代发。
			let projCache: ReturnType<typeof this.ctx.get<"sessionProjectionCache">> | undefined;
			try {
				projCache = this.ctx.get("sessionProjectionCache");
			} catch (error) {
				warnSafely(
					[this.ctx],
					`archive-manager: failed to access projection cache after deleting "${sessionId}": ${String(error)}`,
				);
			}
			const cleanupIds: string[] = [];
			if (Array.isArray(deletedIds)) {
				for (const id of deletedIds) {
					if (typeof id === "string" && id.length > 0) cleanupIds.push(id);
				}
			} else {
				warnSafely(
					[this.ctx],
					`archive-manager: host deleteSession for "${sessionId}" returned a non-array result; cleaning requested session spill as fallback`,
				);
				cleanupIds.push(sessionId);
			}
			for (const id of cleanupIds) {
				await this.cleanSpill(id);
				if (projCache !== void 0) {
					try {
						await projCache.requireTable().delete(id);
					} catch (error) {
						warnSafely(
							[this.ctx],
							`archive-manager: projection cache cleanup for deleted session "${id}" failed: ${String(error)}`,
						);
					}
				}
			}
			return { deleted: true };
		}
		const persistence = this.ctx.get("sessionPersistence");
		if (typeof persistence?.capabilities === "function" && persistence.capabilities()?.delete === false) {
			if (!(await this.sessionKnown(sessionId))) {
				await this.enqueueOperation(() => this.cleanupUnknownArchivedSession(sessionId));
				return { deleted: true };
			}
			const error = new Error(`cannot delete session '${sessionId}': the session persistence backend does not support deletion`);
			error.name = "WorkspaceSessionDeleteUnsupportedError";
			throw error;
		}
		return this.enqueueOperation(async () => {
			await this.deleteSessionCore(sessionId);
			return { deleted: true };
		});
	}
	/** 串行化后的删除主体（级联路径复用：它已持有操作链，绝不能再入队）。 */
	async deleteSessionCore(
		sessionId: string,
		descendantHeaders?: Header[],
		deferred?: DeferredSessionCleanup,
		visited: Set<string> = new Set([sessionId]),
	) {
		visited.add(sessionId);
		if (!(await this.sessionKnown(sessionId))) {
			await this.cleanupUnknownArchivedSession(sessionId, deferred);
			return { deleted: true, skipped: true, deletedDescendantIds: [] as string[] };
		}
		const sessions = this.ctx.get("sessions");
		const live = sessions?.get(sessionId);
		// 冷会话（未处于实时状态）不在删除前伪造 enter/announce/detach 生命周期：
		// 0.2.2-rc.1 起宿主客户端已订阅 `api-session/removed`，移除通知由
		// publishDeletedSession 统一负责；而 0.2.3-alpha.4 起（含 0.3.x）JSONL 后端的
		// `persistence.prepare(id, signal)` 是迁移写入接口，返回 `{ commit }` 而不是
		// `{ session }`，旧实现把它交给 sessions.enter()，导致每条冷会话都抛一次
		// `TypeError: Cannot read properties of undefined (reading 'id')`（#142）。
		if (live !== void 0) {
			if (live.header !== void 0) {
				this.headers?.set(sessionId, live.header);
			}
			// 持久化屏障先行：尽力而为排空未落盘的转录写入
			//（若会话转录损坏导致 flush 失败，仅记录警告，不阻断后续分离与物理清理）。
			try {
				await sessions.flush(live);
			} catch (error) {
				this.ctx.logger.warn(
					`archive-manager: could not flush live session "${sessionId}" before deletion: ${String(error)}`,
				);
			}
			// 从存储分离；`session/disposed` 同步触发，驱动浏览器端的
			// `host/session-removed` 帧并启动投影缓存的最终写后落盘。
			try {
				const entry = sessions.liveEntryFor(live);
				sessions.detachEntered(entry);
			} catch (error) {
				this.ctx.logger.warn(
					`archive-manager: could not detach live session "${sessionId}" before deletion: ${String(error)}`,
				);
			}
		}
		const projCache = this.ctx.get("sessionProjectionCache");
		if (projCache !== void 0) await projCache.requireTable().delete(sessionId);
		const deletedDescendantIds = await this.deleteDescendants(sessionId, descendantHeaders, deferred, visited);
		await this.cleanSpill(sessionId);
		await this.removeTranscriptDirectory(sessionId);
		// 只有物理工件删除成功后才能提交记账清理；否则批量目标会因归档标记
		// 或工作区记账提前消失而无法重试。批量路径把这一步交给整批统一提交。
		if (deferred !== void 0) {
			deferred.bookkeeping.push(sessionId);
		} else {
			await this.removeSessionMarkers(sessionId);
			await this.removeFromWorkspaceAccounts(sessionId);
		}
		// 物理删除已成功：此时再清父类索引。后续记账失败时保留索引，便于重试。
		this.forgetIndexedSession(sessionId);
		if (deferred !== void 0) deferred.notifications.push(sessionId);
		else this.publishDeletedSession(sessionId);
		return { deleted: true, deletedDescendantIds };
	}
	/** 删除完成后通知全部客户端；新版不再通过伪造冷会话生命周期触发通知。 */
	publishDeletedSession(sessionId: string) {
		try {
			this.ctx.emit("api-session/removed", sessionId);
		} catch (error) {
			this.ctx.logger.warn(
				`archive-manager: session "${sessionId}" deleted but removal notification failed: ${String(error)}`,
			);
		}
	}
	/** 物理删除成功后移除父类的会话头部和路径索引。 */
	forgetIndexedSession(sessionId: string) {
		this.headers?.delete(sessionId);
		this.sessionPaths?.delete(sessionId);
		this.invalidSessionPaths?.delete(sessionId);
		this.missingSessionPaths?.delete(sessionId);
	}
	/** 官方 JSONL 已知布局清理会话专属目录；其他后端只删除定位到的工件。 */
	async removeTranscriptDirectory(sessionId: string) {
		const persistence = this.ctx.get("sessionPersistence");
		if (persistence === void 0 || typeof persistence.locate !== "function") {
			throw new Error(
				`cannot delete session "${sessionId}": the session persistence backend does not expose locate() to resolve its transcript artifact`,
			);
		}
		// 列表里已有头部时不再读转录。宿主恢复校验抛出的合成 tool/result
		// 发生在读取阶段，不能挡在 rm 之前。
		const header = this.headers?.get(sessionId) ?? await this.readSessionHeader(sessionId);
		const location = persistence.locate(header);
		if (location === void 0 || typeof location.path !== "string") {
			throw new Error(
				`cannot delete session "${sessionId}": the session persistence backend could not resolve its transcript artifact`,
			);
		}
		let target = { path: location.path, kind: "transcript artifact" };
		try {
			const directory = jsonlSessionDirectory(persistence, header, location);
			if (directory !== void 0) {
				target = { path: directory, kind: "session directory" };
				// The configured storage root may itself be an intentional alias, but
				// project/session links must not redirect recursive deletion elsewhere.
				// These checks assume trusted, stable storage ancestors; lstat + rm
				// is not an atomic defense against another process swapping directories.
				for (const path of [dirname(directory), directory]) {
					let stat;
					try {
						stat = await lstat(path);
					} catch (error) {
						if (errorCode(error) === "ENOENT") continue; // Already removed on an earlier attempt.
						throw error;
					}
					if (stat.isSymbolicLink())
						throw new Error(`refusing to delete through symbolic link "${path}"`);
					if (!stat.isDirectory())
						throw new Error(`expected session storage directory "${path}"`);
				}
			} else if (isJsonlPersistence(persistence)) {
				this.ctx.logger.warn(
					`archive-manager: session "${sessionId}": JSONL directory ownership could not be verified; falling back to artifact-only deletion at "${location.path}" (parent directory retained)`,
				);
			}
			const existed = await pathExists(target.path);
			await rm(target.path, { recursive: true, force: true });
			// stat 不读日志。它抛错只说明无法自证，不能当成已经删掉。
			// 只有删除前目标确实存在、删除后该路径已消失，才接受这次校验失败。
			if (typeof persistence.stat === "function") {
				try {
					const postStat = await persistence.stat(sessionId);
					if (postStat !== void 0) {
						throw new PersistenceStillPresentError(sessionId);
					}
				} catch (error) {
					if (error instanceof PersistenceStillPresentError) throw error;
					const gone = !(await pathExists(target.path));
					if (!existed || !gone) {
						throw new Error(
							`cannot verify removal of session "${sessionId}": stat failed and "${target.path}" was not a present artifact removed by this deletion`,
						);
					}
					this.ctx.logger.warn(
						`archive-manager: session "${sessionId}" stat check after artifact removal failed; removal confirmed because "${target.path}" existed before rm and is gone now: ${String(error)}`,
					);
				}
			}
		} catch (error) {
			const message = `cannot delete session "${sessionId}": cleanup of ${target.kind} "${target.path}" failed; bookkeeping retained for retry`;
			const detail = `${message}: ${String(error)}`;
			this.ctx.logger.warn(`archive-manager: ${detail}`);
			throw new Error(detail, { cause: error });
		}
	}
	/** 把 id 从每个工作区记录中移除，并刷新实体快照。 */
	async removeFromWorkspaceAccounts(sessionId: string) {
		await this.removeFromWorkspaceAccountsFor([sessionId]);
	}
	/** 批量版本：整批每个工作区只写一次记账。 */
	private async removeFromWorkspaceAccountsFor(sessionIds: readonly string[]) {
		const drop = new Set(sessionIds);
		const table = this.requireTable();
		const state = this.requireState();
		for (const workspaceId of state.workspaceIds) {
			const record = table.get(workspaceId);
			if (record === void 0 || !record.sessionIds.some((id) => drop.has(id))) continue;
			const next = await table.update(workspaceId, (current) => ({
				...current,
				sessionIds: current.sessionIds.filter((id) => !drop.has(id)),
				updatedAt: /* @__PURE__ */ new Date().toISOString(),
			}));
			const entity = this.entities.get(workspaceId);
			if (entity !== void 0) entity.record = next;
		}
	}
	/** 尽力而为的级联删除：删除 `sessionId` 的子代理与官方 Side Chat 侧边对话。
	 * 仅头部标记 `origin: "subagent" | "side"` 的会话参与：单凭 `parentSession` 有歧义
	 *（普通 fork 与 rewind 分支也携带它），而独立用户会话绝不能被级联删除。 */
	async deleteDescendants(
		sessionId: string,
		storedHeaders?: Header[],
		deferred?: DeferredSessionCleanup,
		visited: Set<string> = new Set([sessionId]),
	): Promise<string[]> {
		visited.add(sessionId);
		const deletedIds: string[] = [];
		try {
			const descendants = [];
			const collected = new Set<string>();
			const sessions = this.ctx.get("sessions");
			if (sessions !== void 0)
				for (const session of sessions.list()) {
					if (
						session.header.parentSession === sessionId &&
						isDependentOrigin(session.header.origin) &&
						!visited.has(session.id)
					) {
						descendants.push(session.id);
						collected.add(session.id);
					}
				}
			// 批次快照只用于找子会话。缺省时逐次列举，便于单会话删除，也让失败的批次预取能按会话重试。
			for (const header of storedHeaders ?? await this.listStoredHeaders()) {
				if (
					header.parentSession === sessionId &&
					isDependentOrigin(header.origin) &&
					!collected.has(header.id) &&
					!visited.has(header.id)
				) {
					descendants.push(header.id);
					collected.add(header.id);
				}
			}
			for (const childId of descendants) {
				if (visited.has(childId)) continue;
				visited.add(childId);
				try {
					if (!(await this.sessionKnown(childId))) continue;
					const result = await this.deleteSessionCore(childId, storedHeaders, deferred, visited);
					if (!result.skipped) {
						deletedIds.push(childId);
						if (result.deletedDescendantIds.length > 0) {
							deletedIds.push(...result.deletedDescendantIds);
						}
					}
				} catch (error) {
					this.ctx.logger.warn(
						`archive-manager: cascade delete of dependent session "${childId}" (child of "${sessionId}") failed: ${String(error)}`,
					);
				}
			}
		} catch (error) {
			this.ctx.logger.warn(
				`archive-manager: descendant enumeration for deleted session "${sessionId}" failed: ${String(error)}`,
			);
		}
		return deletedIds;
	}
	/** 尽力而为的 spill 清理：移除该会话作用域的 spill 目录。 */
	async cleanSpill(sessionId: string) {
		await cleanSessionSpill(this.ctx, sessionId);
	}

	/**
	 * 判断一个会话是否是真正的母会话已缺失的孤儿衍生会话（子代理或侧边对话）：
	 * 1. 必须是子代理或侧边对话：origin === "subagent" | "side"（天然排除了普通会话、fork 分支与 rewind 分支）
	 *    注：官方 Side Chat 会话的 isSeeded === true 且 delegationDepth === 0，不可用这两个字段排除
	 * 2. 拥有合法的 parentSession 标识
	 * 3. 自身不是正在内存中运行的活跃会话
	 * 4. 母会话在当前列表和内存会话中均不存在，且在磁盘上确证工件已缺失（防止母会话因读取故障被误判为已删）
	 */
	async isOrphanSubagent(header: Header, knownIds: Set<string>): Promise<boolean> {
		if (!isDependentOrigin(header.origin)) return false;
		const parentId = header.parentSession;
		if (typeof parentId !== "string" || parentId.length === 0) return false;
		if (this.ctx.get("sessions")?.get?.(header.id) !== undefined) return false;
		if (knownIds.has(parentId) || this.ctx.get("sessions")?.get?.(parentId) !== undefined) return false;
		if (!(await this.sessionArtifactMissing(parentId))) return false;
		if (await this.sessionArtifactMissing(header.id)) return false;
		return true;
	}

	/**
	 * 扫描存储中所有母会话已被外部删除的孤儿衍生会话（子代理与侧边对话）。
	 * 必须满足 origin === "subagent" | "side"（包含普通与播种型，排除用户 fork 与 rewind），
	 * 拥有 parentSession，且该母会话在内存与磁盘工件中均确证已不存在。
	 */
	async diagnoseOrphanSubagents(): Promise<{
		count: number;
		items: { sessionId: string; parentSessionId: string; createdAt: number; sizeBytes: number }[];
		totalSizeBytes: number;
	}> {
		const persistence = this.ctx.get("sessionPersistence");
		if (persistence === void 0 || typeof persistence.list !== "function") {
			return { count: 0, items: [], totalSizeBytes: 0 };
		}
		const storedHeaders = await this.listStoredHeaders();
		const liveSessions = this.ctx.get("sessions")?.list?.() ?? [];
		const knownIds = new Set<string>();
		for (const s of liveSessions) knownIds.add(s.id);
		for (const h of storedHeaders) knownIds.add(h.id);

		const orphans: { sessionId: string; parentSessionId: string; createdAt: number; sizeBytes: number }[] = [];
		let totalSizeBytes = 0;

		for (const header of storedHeaders) {
			if (await this.isOrphanSubagent(header, knownIds)) {
				let sizeBytes = 0;
				try {
					if (typeof persistence.locate === "function") {
						const location = persistence.locate(header);
						if (location !== undefined && typeof location.path === "string") {
							const directory = jsonlSessionDirectory(persistence, header, location);
							const targetPath = directory ?? location.path;
							sizeBytes = await estimatePathSize(targetPath);
						}
					}
				} catch {
					sizeBytes = 0;
				}
				totalSizeBytes += sizeBytes;
				orphans.push({
					sessionId: header.id,
					parentSessionId: header.parentSession as string,
					createdAt: typeof header.createdAt === "number" ? header.createdAt : 0,
					sizeBytes,
				});
			}
		}

		return {
			count: orphans.length,
			items: orphans,
			totalSizeBytes,
		};
	}

	/**
	 * 物理清理孤儿衍生会话（子代理与侧边对话）。
	 * 支持传入指定的 sessionIds，若未传则清理当前诊断出的全部孤儿衍生会话。
	 * 显式传入 ID 也会严格校验是否符合孤儿特征，母会话尚存的会话或独立分支将被安全跳过；
	 * 本轮已通过级联删除或重复出现的 ID 会去重并入 cleanedSessionIds，不重复删除也不误计入 skippedSessionIds。
	 */
	async cleanOrphanSubagents(target?: { sessionIds?: string[] }): Promise<{
		cleanedSessionIds: string[];
		skippedSessionIds: string[];
		failures: { sessionId: string; message: string }[];
	}> {
		return this.enqueueOperation(async () => {
			const candidateIds = target?.sessionIds ?? (await this.diagnoseOrphanSubagents()).items.map((item) => item.sessionId);
			const cleanedSessionIds: string[] = [];
			const cleanedSessionIdSet = new Set<string>();
			const skippedSessionIds: string[] = [];
			const failures: { sessionId: string; message: string }[] = [];

			const storedHeaders = await this.listStoredHeaders();
			const liveSessions = this.ctx.get("sessions")?.list?.() ?? [];
			const knownIds = new Set<string>();
			for (const s of liveSessions) knownIds.add(s.id);
			for (const h of storedHeaders) knownIds.add(h.id);

			for (const sessionId of candidateIds) {
				if (cleanedSessionIdSet.has(sessionId)) continue;
				try {
					const header = this.headers?.get(sessionId) ?? storedHeaders.find((h) => h.id === sessionId);
					if (!header || !(await this.isOrphanSubagent(header, knownIds))) {
						skippedSessionIds.push(sessionId);
						continue;
					}

					const result = await this.deleteSessionCore(sessionId, storedHeaders);
					if (!result.skipped) {
						for (const deletedId of [sessionId, ...result.deletedDescendantIds]) {
							if (!cleanedSessionIdSet.has(deletedId)) {
								cleanedSessionIdSet.add(deletedId);
								cleanedSessionIds.push(deletedId);
							}
						}
					} else {
						skippedSessionIds.push(sessionId);
					}
				} catch (error) {
					failures.push({ sessionId, message: errorMessage(error) });
				}
			}

			return {
				cleanedSessionIds,
				// 若调用方按 [子, 父] 顺序传入，子级联删除前可能曾先被记为 skipped，返回前剔除以保持集合不相交。
				skippedSessionIds: skippedSessionIds.filter((id) => !cleanedSessionIdSet.has(id)),
				failures,
			};
		});
	}
	/**
	 * 诊断已被官方「删除工作区」移除登记、但会话日志与缓存仍残留在 DSH 中的原工作区路径。
	 * 按规范化 cwd 聚合，包含未归档、已归档与隐藏占位/旁路/子代理会话；永不涉及本地目录删除。
	 */
	async diagnoseDeletedWorkspaces(): Promise<DeletedWorkspaceDiagnosis> {
		const { groups } = await this.collectDetachedWorkspaceGroups();
		const items: DeletedWorkspaceResidual[] = groups.map((group) => ({
			cwd: group.cwd,
			title: group.title,
			directoryExists: group.directoryExists,
			unarchivedCount: group.unarchivedCount,
			archivedCount: group.archivedCount,
			hiddenCount: group.hiddenCount,
			totalCount: group.headers.length,
			hasActive: group.activeDetails.length > 0,
			totalSizeBytes: group.totalSizeBytes,
		}));
		return {
			count: items.length,
			totalSessions: items.reduce((sum, item) => sum + item.totalCount, 0),
			totalSizeBytes: items.reduce((sum, item) => sum + item.totalSizeBytes, 0),
			items,
		};
	}
	/**
	 * 清理指定已删除工作区路径（cwd）下在 DSH 内的全部残留会话与缓存。
	 * 未传 cwds 时仅清理“原目录已不存在”的失效工作区，防止误清仍在本地的目录。
	 */
	async cleanDeletedWorkspaces(input?: unknown): Promise<CleanDeletedWorkspacesResult> {
		const target = cleanDeletedWorkspacesTargetSchema.parse(input);
		return this.enqueueOperation(async () => {
			const { groups, storedHeaders, pathCache, resolvePath } = await this.collectDetachedWorkspaceGroups();
			const byKey = new Map(groups.map((group) => [group.canonicalKey, group]));
			const byRaw = new Map(groups.map((group) => [group.cwd, group]));
			const selected = [];
			const seenKeys = new Set<string>();
			const skippedCwds: string[] = [];

			if (target.cwds !== undefined) {
				for (const rawCwd of [...new Set(target.cwds)]) {
					let matched = byRaw.get(rawCwd);
					if (matched === void 0) {
						const info = await resolvePath(rawCwd, pathCache);
						matched = byKey.get(info.canonicalKey) ?? byKey.get(info.lexicalKey);
					}
					if (matched === void 0) {
						skippedCwds.push(rawCwd);
						continue;
					}
					if (!seenKeys.has(matched.canonicalKey)) {
						seenKeys.add(matched.canonicalKey);
						selected.push(matched);
					}
				}
			} else {
				for (const group of groups) {
					if (!group.directoryExists) {
						seenKeys.add(group.canonicalKey);
						selected.push(group);
					}
				}
			}

			const persistence = this.ctx.get("sessionPersistence");
			const cleanedCwds: string[] = [];
			const cleanedSessionIds: string[] = [];
			const cleanedSessionIdSet = new Set<string>();
			const failures: CleanDeletedWorkspacesFailure[] = [];

			for (const group of selected) {
				if (group.activeDetails.length > 0) {
					failures.push({
						cwd: group.cwd,
						message: group.activeDetails.join("; ").slice(0, 400),
						code: "ACTIVE_SESSION",
						activeCount: group.activeDetails.length,
					});
					continue;
				}
				const bucketDirs = new Set<string>();
				if (persistence !== void 0 && typeof persistence.locate === "function") {
					for (const header of group.headers) {
						try {
							const location = persistence.locate(header);
							if (location !== void 0 && typeof location.path === "string") {
								const directory = jsonlSessionDirectory(persistence, header, location);
								if (directory !== void 0) {
									const bucket = dirname(directory);
									const bucketName = basename(bucket);
									if (bucketName.startsWith("--") && bucketName.endsWith("--")) {
										bucketDirs.add(bucket);
									}
								}
							}
						} catch {
							// 桶目录清理仅为尽力而为收尾，不阻断会话清理
						}
					}
				}
				// 先删非衍生（非 subagent/side）会话（deleteSessionCore 会同步级联子代理与侧边对话），再兜底其余隐藏记录。
				const ordered = [...group.headers].sort((a, b) => {
					const aDep = isDependentOrigin(a.origin) ? 1 : 0;
					const bDep = isDependentOrigin(b.origin) ? 1 : 0;
					return aDep - bDep;
				});
				let groupFailed = false;
				for (const header of ordered) {
					try {
						if (!(await this.sessionKnown(header.id))) continue;
						const deleted = await this.deleteSessionCore(header.id, storedHeaders);
						if (!deleted.skipped) {
							for (const deletedId of [header.id, ...deleted.deletedDescendantIds]) {
								if (!cleanedSessionIdSet.has(deletedId)) {
									cleanedSessionIdSet.add(deletedId);
									cleanedSessionIds.push(deletedId);
								}
							}
						}
					} catch (error) {
						failures.push({ cwd: group.cwd, message: deletionFailureMessage(error) });
						groupFailed = true;
						break;
					}
				}
				if (!groupFailed) {
					for (const bucketDir of bucketDirs) {
						try {
							const rest = await readdir(bucketDir);
							if (rest.length === 0) await rmdir(bucketDir);
						} catch {
							// 忽略已被清理或非空目录
						}
					}
					cleanedCwds.push(group.cwd);
				}
			}

			return { cleanedCwds, cleanedSessionIds, skippedCwds, failures };
		});
	}
	async diagnoseReattachableWorkspaces(): Promise<ReattachableWorkspacesDiagnosis> {
		const { groups } = await this.collectWorkspaceHistoryGroups("reattachable");
		const items = groups
			.filter((group) => group.workspaceId !== void 0 && group.unarchivedCount + group.archivedCount > 0)
			.map((group) => ({
				workspaceId: group.workspaceId!,
				cwd: group.cwd,
				title: group.title,
				unarchivedCount: group.unarchivedCount,
				archivedCount: group.archivedCount,
				hiddenCount: group.hiddenCount,
				totalCount: group.headers.length,
				hasActive: group.activeDetails.length > 0,
				totalSizeBytes: group.totalSizeBytes,
			}));
		return {
			count: items.length,
			totalSessions: items.reduce((sum, item) => sum + item.unarchivedCount + item.archivedCount, 0),
			items,
		};
	}
	/**
	 * 恢复或创建工作区并重新关联历史可见会话。
	 * `skippedSessionIds` 仅记录该工作区下无已登记祖先的隐藏会话（如独立会话的子代理、旁路或空白占位）。
	 */
	async restoreWorkspaceHistory(input: unknown): Promise<RestoreWorkspaceHistoryResult> {
		const { cwd } = restoreWorkspaceHistoryInputSchema.parse(input);
		let infoStat;
		try {
			infoStat = await stat(cwd);
		} catch {
			throw new Error(`目录不存在，无法恢复工作区: ${cwd}`);
		}
		if (!infoStat.isDirectory()) {
			throw new Error(`目录不存在，无法恢复工作区: ${cwd}`);
		}
		let canonicalPath = cwd;
		try {
			canonicalPath = await realpath(cwd);
		} catch {
			// 保留传入路径
		}
		const normalizeKey = (rawPath: string): string => {
			const resolved = normalize(resolve(rawPath));
			const root = parse(resolved).root;
			const trimmed = resolved === root ? resolved : resolved.replace(/[\\/]+$/, "");
			return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
		};
		const targetLexicalKey = normalizeKey(cwd);
		const targetCanonicalKey = normalizeKey(canonicalPath);

		const state = this.requireState();
		const table = this.requireTable();
		let existingWorkspaceId: string | undefined;
		for (const workspaceId of state.workspaceIds) {
			const ws = table.get(workspaceId);
			const wsPath = resolveWorkspaceMainDirectory(this, ws, (error, envId) => {
				this.ctx.logger?.warn?.(`archive-manager: failed to resolve workspace "${workspaceId}" environment "${envId}": ${String(error)}`);
			});
			if (wsPath === undefined) continue;
			const wsLex = normalizeKey(wsPath);
			let wsCan = wsLex;
			try {
				wsCan = normalizeKey(await realpath(wsPath));
			} catch {
				// 保留词法路径
			}
			if (wsLex === targetLexicalKey || wsCan === targetCanonicalKey || wsLex === targetCanonicalKey || wsCan === targetLexicalKey) {
				existingWorkspaceId = workspaceId;
				break;
			}
		}

		// create / unarchiveWorkspaceIfArchived / attachSession 各自内部会调用 enqueueOperation，不可套在外层锁内，以免死锁。
		let created = false;
		let unarchivedWorkspace = false;
		let entity = existingWorkspaceId !== void 0 ? this.get(existingWorkspaceId as never) : undefined;
		if (entity === undefined) {
			entity = await this.create(canonicalPath);
			created = true;
		} else {
			unarchivedWorkspace = await this.unarchiveWorkspaceIfArchived(entity.id);
		}

		const { groups: reattachableGroups } = await this.collectWorkspaceHistoryGroups("reattachable");
		const matchedGroup = reattachableGroups.find((group) => group.workspaceId === entity.id);
		const restoredSessionIds: string[] = [];
		const skippedSessionIds: string[] = [];
		const failedSessionIds: string[] = [];
		if (matchedGroup !== void 0) {
			const visibleHeaders: Header[] = [];
			for (const header of matchedGroup.headers) {
				const snapshot = this.readCachedProjections(header, ["sessionListMetadata"]);
				const rawMeta = (snapshot?.values as Record<string, unknown> | undefined)?.sessionListMetadata;
				const isBlank = typeof rawMeta === "object" && rawMeta !== null && !Array.isArray(rawMeta) && (rawMeta as Record<string, unknown>).blank === true;
				const isHidden = isDependentOrigin(header.origin) || isBlank;
				if (isHidden) skippedSessionIds.push(header.id);
				else visibleHeaders.push(header);
			}
			visibleHeaders.sort((a, b) => (Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0)));
			for (const header of visibleHeaders) {
				try {
					await entity.attachSession(header.id as never);
					restoredSessionIds.push(header.id);
				} catch {
					failedSessionIds.push(header.id);
				}
			}
		}

		return {
			workspaceId: entity.id,
			created,
			unarchivedWorkspace,
			restoredSessionIds,
			skippedSessionIds,
			failedSessionIds,
		};
	}
	async collectDetachedWorkspaceGroups() {
		return this.collectWorkspaceHistoryGroups("detached");
	}
	async collectWorkspaceHistoryGroups(mode: "detached" | "reattachable" = "detached") {
		const lexicalNormalizePath = (rawPath: string): string => {
			const resolved = normalize(resolve(rawPath));
			const root = parse(resolved).root;
			const trimmed = resolved === root ? resolved : resolved.replace(/[\\/]+$/, "");
			return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
		};
		const trimDisplayPath = (rawPath: string): string => {
			const resolved = normalize(resolve(rawPath));
			const root = parse(resolved).root;
			return resolved === root ? resolved : resolved.replace(/[\\/]+$/, "");
		};
		const pathCache = new Map<string, { canonicalKey: string; lexicalKey: string; displayPath: string; directoryExists: boolean }>();
		const resolvePath = async (rawPath: string, cache: typeof pathCache) => {
			const cached = cache.get(rawPath);
			if (cached !== void 0) return cached;
			const lexicalKey = lexicalNormalizePath(rawPath);
			let canonicalKey = lexicalKey;
			let displayPath = trimDisplayPath(rawPath);
			let directoryExists = false;
			try {
				const info = await stat(rawPath);
				if (info.isDirectory()) {
					directoryExists = true;
					try {
						const real = await realpath(rawPath);
						canonicalKey = lexicalNormalizePath(real);
						displayPath = trimDisplayPath(real);
					} catch {
						// 保留词法路径
					}
				}
			} catch {
				directoryExists = false;
			}
			const entry = { canonicalKey, lexicalKey, displayPath, directoryExists };
			cache.set(rawPath, entry);
			return entry;
		};

		const state = this.requireState();
		const table = this.requireTable();
		const accountedSessionIds = new Set<string>();
		const registeredByKey = new Map<string, { workspaceId: string; path: string; title: string }>();
		for (const workspaceId of state.workspaceIds) {
			const ws = table.get(workspaceId);
			if (ws === void 0) continue;
			for (const sessionId of ws.sessionIds) accountedSessionIds.add(sessionId);
			const wsPath = resolveWorkspaceMainDirectory(this, ws, (error, envId) => {
				this.ctx.logger?.warn?.(`archive-manager: failed to resolve workspace "${workspaceId}" environment "${envId}": ${String(error)}`);
			});
			if (wsPath !== undefined) {
				const lexKey = lexicalNormalizePath(wsPath);
				const resolved = await resolvePath(wsPath, pathCache);
				const meta = {
					workspaceId,
					path: resolved.displayPath,
					title: (typeof ws.title === "string" && ws.title.length > 0 ? ws.title : basename(resolved.displayPath)) || resolved.displayPath,
				};
				// 与 restoreWorkspaceHistory 及宿主首个匹配语义一致，多个工作区共享主目录时保留注册表顺序首个。
				if (!registeredByKey.has(lexKey)) registeredByKey.set(lexKey, meta);
				if (!registeredByKey.has(resolved.canonicalKey)) registeredByKey.set(resolved.canonicalKey, meta);
			}
		}

		const persistence = this.ctx.get("sessionPersistence");
		const storedHeaders = persistence !== void 0 && typeof persistence.list === "function"
			? await this.listStoredHeaders()
			: [];
		const headersById = new Map<string, Header>();
		for (const header of storedHeaders) {
			if (typeof header?.id === "string" && header.id.length > 0) {
				headersById.set(header.id, header);
			}
		}
		for (const session of this.ctx.get("sessions")?.list?.() ?? []) {
			if (session?.header && typeof session.header.id === "string" && session.header.id.length > 0) {
				headersById.set(session.header.id, session.header as Header);
			}
		}

		// 子代理/旁路会话通常不会登记在 workspace.sessionIds，而是通过 parentSession 挂在主会话下。
		// 项目目录改名或移动后，主会话会被重新挂到新路径的工作区，但这些子会话的旧 cwd 仍可能指向已不存在的旧目录；
		// 不能仅凭自身 ID 未登记就把它当作“未关联工作区的旧目录残留”。
		// 注意：普通历史 fork 与 rewind 分支也会携带 parentSession，但属于独立可见的用户会话，
		// 因此仅在自身与沿途未登记祖先均为 subagent / side 时才沿 parentSession 继承已登记祖先归属。
		const accountedAncestryCache = new Map<string, boolean>();
		const hasAccountedAncestor = (header: Header): boolean => {
			if (!isDependentOrigin(header.origin)) return false;
			const trail: string[] = [];
			const visited = new Set<string>();
			let parentId = typeof header.parentSession === "string" ? header.parentSession : "";
			while (parentId.length > 0 && !visited.has(parentId)) {
				const cached = accountedAncestryCache.get(parentId);
				if (cached !== void 0) {
					for (const id of trail) accountedAncestryCache.set(id, cached);
					return cached;
				}
				visited.add(parentId);
				if (accountedSessionIds.has(parentId)) {
					accountedAncestryCache.set(parentId, true);
					for (const id of trail) accountedAncestryCache.set(id, true);
					return true;
				}
				trail.push(parentId);
				const parent = headersById.get(parentId);
				// 中间祖先头部缺失，或遇到未登记的独立会话（如普通 fork / rewind）时即断链，按未归属处理。
				if (parent === void 0 || !isDependentOrigin(parent.origin)) break;
				parentId = typeof parent.parentSession === "string" ? parent.parentSession : "";
			}
			for (const id of trail) accountedAncestryCache.set(id, false);
			return false;
		};

		const archivedSet = new Set(state.archivedSessionIds);
		const groupsMap = new Map<string, {
			workspaceId?: string;
			canonicalKey: string;
			cwd: string;
			title: string;
			directoryExists: boolean;
			unarchivedCount: number;
			archivedCount: number;
			hiddenCount: number;
			activeDetails: string[];
			totalSizeBytes: number;
			headers: Header[];
		}>();

		for (const header of headersById.values()) {
			if (accountedSessionIds.has(header.id) || isImSessionId(header.id)) continue;
			if (hasAccountedAncestor(header)) continue;
			if (typeof header.cwd !== "string" || header.cwd.length === 0 || !isAbsolute(header.cwd)) continue;
			const info = await resolvePath(header.cwd, pathCache);
			const registered = registeredByKey.get(info.canonicalKey) ?? registeredByKey.get(info.lexicalKey);
			if (mode === "detached" && registered !== void 0) continue;
			if (mode === "reattachable" && registered === void 0) continue;

			const groupKey = mode === "reattachable" ? registered!.workspaceId : info.canonicalKey;
			let group = groupsMap.get(groupKey);
			if (group === void 0) {
				const title = registered?.title ?? (basename(info.displayPath) || info.displayPath);
				group = {
					workspaceId: registered?.workspaceId,
					canonicalKey: info.canonicalKey,
					cwd: registered?.path ?? info.displayPath,
					title,
					directoryExists: info.directoryExists,
					unarchivedCount: 0,
					archivedCount: 0,
					hiddenCount: 0,
					activeDetails: [],
					totalSizeBytes: 0,
					headers: [],
				};
				groupsMap.set(groupKey, group);
			}

			const snapshot = this.readCachedProjections(header, ["sessionListMetadata"]);
			const rawMeta = (snapshot?.values as Record<string, unknown> | undefined)?.sessionListMetadata;
			const isBlank = typeof rawMeta === "object" && rawMeta !== null && !Array.isArray(rawMeta) && (rawMeta as Record<string, unknown>).blank === true;
			const isHidden = isDependentOrigin(header.origin) || isBlank;
			if (isHidden) group.hiddenCount += 1;
			else if (archivedSet.has(header.id)) group.archivedCount += 1;
			else group.unarchivedCount += 1;

			if (typeof this.ctx.waterfall === "function") {
				const activity = await this.ctx.waterfall(
					"workspace/session-activity",
					{ sessionId: header.id as never },
					() => Promise.resolve([]),
				);
				if (Array.isArray(activity) && activity.length > 0) {
					const kinds = activity
						.map((entry: { kind?: unknown }) => entry?.kind)
						.filter((k): k is string => typeof k === "string" && k.length > 0);
					group.activeDetails.push(`session "${header.id}" is active (${kinds.join(", ") || "running"})`);
				}
			}

			let sizeBytes = 0;
			try {
				if (persistence !== void 0 && typeof persistence.locate === "function") {
					const location = persistence.locate(header);
					if (location !== void 0 && typeof location.path === "string") {
						const directory = jsonlSessionDirectory(persistence, header, location);
						sizeBytes = await estimatePathSize(directory ?? location.path);
					}
				}
			} catch {
				sizeBytes = 0;
			}
			group.totalSizeBytes += sizeBytes;
			group.headers.push(header);
		}

		const groups = [...groupsMap.values()].sort((a, b) => {
			if (a.directoryExists !== b.directoryExists) return a.directoryExists ? 1 : -1;
			if (a.totalSizeBytes !== b.totalSizeBytes) return b.totalSizeBytes - a.totalSizeBytes;
			if (a.headers.length !== b.headers.length) return b.headers.length - a.headers.length;
			return a.cwd < b.cwd ? -1 : a.cwd > b.cwd ? 1 : 0;
		});
		return { groups, storedHeaders, pathCache, resolvePath };
	}
	/**
	 * 安全跨工作区会话移动：支持未分组归并及带备份的跨目录物理迁移。
	 */
	async moveSessionToWorkspace(input: unknown): Promise<SessionMoveResult> {
		const { sessionId, targetWorkspaceId } = sessionMoveInputSchema.parse(input);
		return this.enqueueOperation(async () => {
			return moveSessionToWorkspace(
				{
					workspaceRegistry: this as unknown as SessionMoveContext["workspaceRegistry"],
					sessionPersistence: this.ctx.get("sessionPersistence") as unknown as SessionMoveContext["sessionPersistence"],
					sessionProjectionCache: this.ctx.get("sessionProjectionCache") as unknown as SessionMoveContext["sessionProjectionCache"],
					sessionData: this.ctx.get("sessionData") as unknown as SessionMoveContext["sessionData"],
					sessions: this.ctx.get("sessions") as unknown as SessionMoveContext["sessions"],
					agents: (this.ctx as unknown as { get(k: string): unknown }).get("agents") as SessionMoveContext["agents"],
					sessionController: (this.ctx as unknown as { get(k: string): unknown }).get("sessionController") as SessionMoveContext["sessionController"],
					workingDirectory: (this.ctx as unknown as { get(k: string): unknown }).get("workingDirectory") as SessionMoveContext["workingDirectory"],
					logger: this.ctx.logger,
				},
				sessionId,
				targetWorkspaceId
			);
		});
	}
};
//#endregion
const workspaceOverlay = Symbol.for("dsh-archive-manager.workspace-overlay");
const hostDeleteSessions = new WeakMap<object, (this: object, sessionId: string) => Promise<readonly string[]>>();
interface WorkspaceOverlayHost {
	[workspaceOverlay]?: boolean;
}
/** 检查原型链上是否存在 canDeleteSessions getter 或 boolean 属性（避免探测阶段触发 capabilities() 抛错）。 */
function hasCanDeleteSessionsMember(target: object): boolean {
	let current: object | null = target;
	while (current !== null) {
		const descriptor = Object.getOwnPropertyDescriptor(current, "canDeleteSessions");
		if (descriptor !== undefined) {
			return typeof descriptor.get === "function" || typeof descriptor.value === "boolean";
		}
		current = Object.getPrototypeOf(current) as object | null;
	}
	return false;
}
/**
 * 仅在宿主完整满足新版删除契约时委托给宿主原始 `deleteSession`：
 * - 0.4.1-alpha.2 起 dsh-workspace 提供 `canDeleteSessions`，且同步的
 *   dsh-session-projection-cache / dsh-api-session-controller 均已监听 `workspace/session-deleted`；
 * - 0.4.0-rc.2 / 0.4.1-alpha.1 虽有 `deleteSession`，但缺 `canDeleteSessions`，
 *   且实测 0.4.0-rc.2 的 `dsh-session-projection-cache` 未监听 `workspace/session-deleted`，
 *   因此继续走插件 `deleteSessionCore` 回退路径避免缓存行泄漏。
 */
function resolveHostDeleteSession(registry: WorkspaceCompat): ((this: object, sessionId: string) => Promise<readonly string[]>) | undefined {
	const raw = rawRegistryObject(registry) as object;
	if (!hasCanDeleteSessionsMember(raw)) return undefined;
	const persistence = registry.ctx?.get?.("sessionPersistence");
	if (typeof persistence?.capabilities !== "function" || typeof persistence?.reserveDeletion !== "function") {
		return undefined;
	}
	const saved = hostDeleteSessions.get(raw);
	if (typeof saved === "function") return saved;
	const ownOrProto = Reflect.get(raw, "deleteSession");
	return typeof ownOrProto === "function"
		? (ownOrProto as (this: object, sessionId: string) => Promise<readonly string[]>)
		: undefined;
}
function isWorkspaceUnknownSessionError(error: unknown): boolean {
	return error instanceof Error && error.name === "WorkspaceUnknownSessionError";
}
/**
 * 官方实例自己没有 typertRemote 绑定时补一个：api-gateway 派发 `workspaceRegistry/*`
 * 前会校验实例绑定，缺失时按 `gateway/binding-invalid` 拒绝。绑定同时把
 * `ctx.invocation` 访问器装到根上下文（幂等，跨服务共用）。卸下时删除。
 * `ctx.workspaceRegistry` 是 cordis 的 traceable 代理，而网关拿 `symbols.original`
 * 指向的宿主实例做比较，所以绑定必须落在原始实例上。
 */
const remoteMethodDescriptor = "@deepseek-ai/dsh-typert-protocol/remote-methods";
/**
 * 网关的源码扫描只认原型上的 Remote 标记；缺标记时新加的方法不会被认领。
 * 标记落在官方类原型上（全进程共用），所以只标本插件自己的归档方法，
 * 且跳过宿主已经标过的同名方法，避免标记冲突抛错或覆盖宿主语义。
 */
function markOverlayMethods(registry: object, methods: readonly string[]): () => void {
	const raw = (Reflect.get(registry, symbols.original) as object | undefined) ?? registry;
	const prototype = Object.getPrototypeOf(raw) as object | null;
	if (prototype === null) return () => {};
	const before = Object.getOwnPropertyDescriptor(prototype, remoteMethodDescriptor);
	const marked = new Set<string>();
	for (const marker of (Reflect.get(before?.value ?? {}, "methods") as { method?: unknown }[] | undefined) ?? []) {
		if (typeof marker.method === "string") marked.add(marker.method);
	}
	for (const method of methods) {
		if (marked.has(method)) continue;
		markRemoteMethod(raw, method);
	}
	return () => {
		if (before === undefined) delete (prototype as Record<string, unknown>)[remoteMethodDescriptor];
		else Object.defineProperty(prototype, remoteMethodDescriptor, before);
	};
}
function bindOverlayRemote(registry: object): () => void {
	const raw = (Reflect.get(registry, symbols.original) as object | undefined) ?? registry;
	if (Reflect.get(raw, "typertRemote") !== undefined) return () => {};
	const name = Reflect.get(raw, "name");
	const serviceKey = typeof name === "string" ? name : "workspaceRegistry";
	Reflect.set(raw, "typertRemote", bindTypertRemote(raw, serviceKey));
	return () => {
		Reflect.deleteProperty(raw, "typertRemote");
	};
}
export interface InstallArchiveWorkspaceOptions {
	domainController?: WorkspaceDomainController;
	ownerCtx?: unknown;
}
/**
 * 把归档能力装到官方 `workspaceRegistry` 实例上。
 * 不替换服务对象，因此停用时卸下后，已持有该实例的 workspaceController 仍能创建工作区。
 */
export function installArchiveWorkspace(registry: object, options?: InstallArchiveWorkspaceOptions): () => Promise<void> {
	const overlay = registry as WorkspaceOverlayHost;
	if (overlay[workspaceOverlay] === true) return () => Promise.resolve();
	// 本插件子类入口（`./workspace`）已在构造函数里装好，不重复叠加。
	if (registry instanceof ArchiveWorkspaceRegistry) return () => Promise.resolve();
	const raw = rawRegistryObject(registry);
	const target = overlay as WorkspaceOverlayHost & Record<string, unknown>;
	const rawTarget = raw as Record<string, unknown>;
	const beforeWsPromise = Object.getOwnPropertyDescriptor(rawTarget, "archivedWorkspacesDomainPromise");
	const beforeFavPromise = Object.getOwnPropertyDescriptor(rawTarget, "favoriteDomainPromise");
	if (typeof rawTarget.deleteSession === "function") {
		hostDeleteSessions.set(raw, rawTarget.deleteSession as (this: object, sessionId: string) => Promise<readonly string[]>);
	}
	const restoreRemote = bindOverlayRemote(registry);
	const originalUnarchive = target.unarchiveSession as (this: object, id: string) => Promise<unknown>;
	const unarchiveDescriptor = Object.getOwnPropertyDescriptor(target, "unarchiveSession");
	const originalCreate = target.create as (this: object, path: string, title?: string) => Promise<unknown>;
	const createDescriptor = Object.getOwnPropertyDescriptor(target, "create");
	const unarchiveIfArchived = ArchiveWorkspaceRegistry.prototype.unarchiveWorkspaceIfArchived;
	const restoredMethods: { name: string; hadOwn: boolean; previous: unknown }[] = [];
	const copiedMethods: string[] = [];
	for (const name of Object.getOwnPropertyNames(ArchiveWorkspaceRegistry.prototype)) {
		// 显式跳过宿主 deleteSession（返回 readonly SessionId[]），避免覆盖宿主实例方法或向原型挂插件 Remote 标记。
		if (name === "constructor" || name === "deleteSession") continue;
		const method = Reflect.get(ArchiveWorkspaceRegistry.prototype, name);
		if (typeof method !== "function") continue;
		restoredMethods.push({ name, hadOwn: Object.hasOwn(target, name), previous: target[name] });
		if (name === "unarchiveSession") {
			// 保留安装前的有效入口（可能由别的插件包装），只追加远程返回契约。
			Object.defineProperty(target, name, {
				configurable: unarchiveDescriptor?.configurable ?? true,
				enumerable: unarchiveDescriptor?.enumerable ?? true,
				writable: true,
				value: async function (this: InstanceType<WorkspaceConstructor>, sessionId: string) {
					await originalUnarchive.call(this, sessionId);
					return { archivedSessionIds: [...this.requireState().archivedSessionIds] };
				},
			});
		} else if (name === "create") {
			Object.defineProperty(target, name, {
				configurable: createDescriptor?.configurable ?? true,
				enumerable: createDescriptor?.enumerable ?? true,
				writable: true,
				value: async function (this: object, path: string, title?: string) {
					const entity = await originalCreate.call(this, path, title);
					if (entity && typeof entity === "object" && "id" in entity && typeof (entity as { id?: unknown }).id === "string") {
						await unarchiveIfArchived.call(this, (entity as { id: string }).id);
					}
					return entity;
				},
			});
		} else target[name] = method;
		copiedMethods.push(name);
	}
	const restoreMarkers = markOverlayMethods(registry, ARCHIVE_REMOTE_METHODS.filter((method) => copiedMethods.includes(method)));
	const domainController = options?.domainController ?? createWorkspaceDomainController(raw, { ownerCtx: options?.ownerCtx });
	registryDomainControllers.set(raw, domainController);
	target[workspaceOverlay] = true;
	let disposePromise: Promise<void> | undefined;
	return () => {
		if (disposePromise) return disposePromise;
		if (target[workspaceOverlay] !== true) return Promise.resolve();
		restoreMarkers();
		restoreRemote();
		hostDeleteSessions.delete(raw);
		for (const item of restoredMethods.reverse()) {
			if (item.name === "unarchiveSession" && unarchiveDescriptor !== undefined) Object.defineProperty(target, item.name, unarchiveDescriptor);
			else if (item.name === "create" && createDescriptor !== undefined) Object.defineProperty(target, item.name, createDescriptor);
			else if (item.hadOwn) target[item.name] = item.previous;
			else delete target[item.name];
		}
		delete target[workspaceOverlay];
		// 先同步标记 disposed、注销控制器并把关闭/排空挂入屏障，再异步等待域句柄释放。
		disposePromise = domainController.dispose();
		if (beforeWsPromise === undefined) delete rawTarget.archivedWorkspacesDomainPromise;
		else Object.defineProperty(rawTarget, "archivedWorkspacesDomainPromise", beforeWsPromise);
		if (beforeFavPromise === undefined) delete rawTarget.favoriteDomainPromise;
		else Object.defineProperty(rawTarget, "favoriteDomainPromise", beforeFavPromise);
		return disposePromise;
	};
}
export { ArchiveWorkspaceRegistry, ArchiveWorkspaceRegistry as default };
