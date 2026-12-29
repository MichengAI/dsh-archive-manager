// 热重载后 overlay 缓存的存储域 promise 不得继续指向已关闭的域。
import assert from "node:assert/strict";
import test from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { WorkspaceRegistry } from "@deepseek-ai/dsh-workspace";
import { apply, inject } from "../src/host-install.ts";

function workspaceDomain() {
	const state = { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] };
	const tables = new Map();
	const table = (name) => {
		if (!tables.has(name)) {
			const records = new Map();
			tables.set(name, {
				get size() { return records.size; },
				get: (id) => records.get(id),
				entries: () => records.entries(),
				keys: () => records.keys(),
				values: () => records.values(),
				put: async (id, value) => { records.set(id, value); },
				delete: async (id) => records.delete(id),
				update: async (id, fn) => { const next = fn(records.get(id)); records.set(id, next); return next; },
			});
		}
		return tables.get(name);
	};
	return { table, global: { get: () => state, set: async (next) => Object.assign(state, next) }, close: async () => {} };
}

function pluginDomain(name, initial) {
	let value = initial;
	let closed = false;
	const assertOpen = () => {
		if (closed) throw new Error(`domain '${name}' is closed`);
	};
	return {
		name,
		global: {
			get: () => { assertOpen(); return value; },
			set: async (next) => { assertOpen(); value = next; },
		},
		close: async () => { closed = true; },
		isClosed: () => closed,
	};
}

test("issue155: 插件热重载后重新打开已关闭的归档与收藏存储域", async () => {
	const ctx = new Context();
	const archiveDomains = [];
	ctx.provide("storageDomain", {
		open: async (spec) => {
			if (spec.name === "archive_manager_workspaces") {
				const domain = pluginDomain(spec.name, { archivedWorkspaces: [] });
				archiveDomains.push(domain);
				return domain;
			}
			if (spec.name === "archive_manager_favorites") {
				const domain = pluginDomain(spec.name, { favoriteSessionIds: [] });
				archiveDomains.push(domain);
				return domain;
			}
			return workspaceDomain();
		},
	});
	ctx.provide("sessionPersistence", { list: async () => [], stat: async () => undefined });
	ctx.provide("sessionProjections", {});
	ctx.provide("sessions", { list: () => [], get: () => undefined });
	ctx.provide("typert", { register: () => () => {} });
	const registry = new WorkspaceRegistry(ctx);
	await registry[Service.init]();

	const startPlugin = async () => {
		let pluginCtx;
		const fiber = ctx.plugin({
			name: "archive-manager-host",
			inject,
			apply(context) {
				pluginCtx = context;
				return apply(context);
			},
		});
		await fiber;
		return { fiber, ctx: pluginCtx };
	};

	const first = await startPlugin();
	try {
		assert.deepEqual(await first.ctx.workspaceRegistry.archivedWorkspaces(), { archivedWorkspaces: [] });
		assert.deepEqual(await first.ctx.workspaceRegistry.favoriteSessions(), { favoriteSessionIds: [] });
		assert.equal(archiveDomains.length, 2);
	} finally {
		await first.fiber.dispose();
	}
	assert.deepEqual(archiveDomains.map((domain) => domain.isClosed()), [true, true]);

	const second = await startPlugin();
	try {
		assert.deepEqual(await second.ctx.workspaceRegistry.archivedWorkspaces(), { archivedWorkspaces: [] });
		assert.deepEqual(await second.ctx.workspaceRegistry.favoriteSessions(), { favoriteSessionIds: [] });
		assert.equal(archiveDomains.length, 4, "热重载后应重新打开两个存储域");
	} finally {
		await second.fiber.dispose();
	}
});
