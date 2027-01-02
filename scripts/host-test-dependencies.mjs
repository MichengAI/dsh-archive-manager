// 同代宿主的依赖范围允许后续版本；隔离验收固定传递依赖，避免宿主混版。
// 覆盖仍支持的里程碑宿主：0.2.2-rc.1、0.2.2-rc.5、0.3.0-rc.1、0.3.0-rc.2、0.3.0-rc.3、0.3.0-rc.4、0.3.0-rc.5、0.4.0-alpha.1、0.4.0-alpha.2、0.4.0-rc.1、0.4.0-rc.2、0.4.1-alpha.1 与 0.4.1-alpha.2。
export function cordisTestDependencies(cordisVersion) {
	const bundles = {
		"4.1.0": {
			"@deepseek-ai/cordis": "4.1.0",
			"@deepseek-ai/schemastery": "3.19.0",
			"@deepseek-ai/cordis-plugin-group": "1.1.0",
			"@deepseek-ai/cordis-plugin-hmr": "1.1.0",
			"@deepseek-ai/cordis-plugin-include": "1.1.0",
			"@deepseek-ai/cordis-plugin-loader": "1.1.0",
			"@deepseek-ai/cordis-plugin-timer": "1.2.0",
		},
		"4.2.0-alpha.3": {
			"@deepseek-ai/cordis": "4.2.0-alpha.3",
			"@deepseek-ai/schemastery": "3.20.0-alpha.3",
			"@deepseek-ai/cordis-plugin-group": "1.2.0-alpha.3",
			"@deepseek-ai/cordis-plugin-hmr": "1.2.0-alpha.3",
			"@deepseek-ai/cordis-plugin-include": "1.2.0-alpha.3",
			"@deepseek-ai/cordis-plugin-loader": "1.2.0-alpha.3",
			"@deepseek-ai/cordis-plugin-timer": "1.3.0-alpha.3",
		},
		"4.2.0-alpha.4": {
			"@deepseek-ai/cordis": "4.2.0-alpha.4",
			"@deepseek-ai/schemastery": "3.20.0-alpha.4",
			"@deepseek-ai/cordis-plugin-group": "1.2.0-alpha.4",
			"@deepseek-ai/cordis-plugin-hmr": "1.2.0-alpha.4",
			"@deepseek-ai/cordis-plugin-include": "1.2.0-alpha.4",
			"@deepseek-ai/cordis-plugin-loader": "1.2.0-alpha.4",
			"@deepseek-ai/cordis-plugin-timer": "1.3.0-alpha.4",
		},
		// 0.3.0-rc.1 起官方把 Cordis 与 Schemastery 转为稳定版。
		"4.2.0": {
			"@deepseek-ai/cordis": "4.2.0",
			"@deepseek-ai/schemastery": "3.20.0",
			"@deepseek-ai/cordis-plugin-group": "1.2.0",
			"@deepseek-ai/cordis-plugin-hmr": "1.2.0",
			"@deepseek-ai/cordis-plugin-include": "1.2.0",
			"@deepseek-ai/cordis-plugin-loader": "1.2.0",
			"@deepseek-ai/cordis-plugin-timer": "1.3.0",
		},
		"4.2.1": {
			"@deepseek-ai/cordis": "4.2.1",
			"@deepseek-ai/schemastery": "3.20.1",
			"@deepseek-ai/cordis-plugin-group": "1.2.1",
			"@deepseek-ai/cordis-plugin-hmr": "1.2.1",
			"@deepseek-ai/cordis-plugin-include": "1.2.1",
			"@deepseek-ai/cordis-plugin-loader": "1.2.1",
			"@deepseek-ai/cordis-plugin-timer": "1.3.1",
		},
		"4.2.2-alpha.3": {
			"@deepseek-ai/cordis": "4.2.2-alpha.3",
			"@deepseek-ai/schemastery": "3.20.2-alpha.3",
			"@deepseek-ai/cordis-plugin-group": "1.2.2-alpha.3",
			"@deepseek-ai/cordis-plugin-hmr": "1.2.2-alpha.3",
			"@deepseek-ai/cordis-plugin-include": "1.2.2-alpha.3",
			"@deepseek-ai/cordis-plugin-loader": "1.2.2-alpha.3",
			"@deepseek-ai/cordis-plugin-timer": "1.3.2-alpha.3",
		},
		"4.2.2-alpha.4": {
			"@deepseek-ai/cordis": "4.2.2-alpha.4",
			"@deepseek-ai/schemastery": "3.20.2-alpha.4",
			"@deepseek-ai/cordis-plugin-group": "1.2.2-alpha.4",
			"@deepseek-ai/cordis-plugin-hmr": "1.2.2-alpha.4",
			"@deepseek-ai/cordis-plugin-include": "1.2.2-alpha.4",
			"@deepseek-ai/cordis-plugin-loader": "1.2.2-alpha.4",
			"@deepseek-ai/cordis-plugin-timer": "1.3.2-alpha.4",
		},
		"4.3.0": {
			"@deepseek-ai/cordis": "4.3.0",
			"@deepseek-ai/schemastery": "3.21.0",
			"@deepseek-ai/cordis-plugin-group": "1.3.0",
			"@deepseek-ai/cordis-plugin-hmr": "1.3.0",
			"@deepseek-ai/cordis-plugin-include": "1.3.0",
			"@deepseek-ai/cordis-plugin-loader": "1.3.0",
			"@deepseek-ai/cordis-plugin-timer": "1.4.0",
		},
		"4.3.1-alpha.1": {
			"@deepseek-ai/cordis": "4.3.1-alpha.1",
			"@deepseek-ai/schemastery": "3.21.1-alpha.1",
			"@deepseek-ai/cordis-plugin-group": "1.3.1-alpha.1",
			"@deepseek-ai/cordis-plugin-hmr": "1.3.1-alpha.1",
			"@deepseek-ai/cordis-plugin-include": "1.3.1-alpha.1",
			"@deepseek-ai/cordis-plugin-loader": "1.3.1-alpha.1",
			"@deepseek-ai/cordis-plugin-timer": "1.4.1-alpha.1",
		},
		"4.3.1-alpha.3": {
			"@deepseek-ai/cordis": "4.3.1-alpha.3",
			"@deepseek-ai/schemastery": "3.21.1-alpha.3",
			"@deepseek-ai/cordis-plugin-group": "1.3.1-alpha.3",
			"@deepseek-ai/cordis-plugin-hmr": "1.3.1-alpha.3",
			"@deepseek-ai/cordis-plugin-include": "1.3.1-alpha.3",
			"@deepseek-ai/cordis-plugin-loader": "1.3.1-alpha.3",
			"@deepseek-ai/cordis-plugin-timer": "1.4.1-alpha.3",
		},
	};
	const bundle = bundles[cordisVersion];
	if (!bundle) {
		throw new Error(`未登记的 Cordis 测试基线版本：${cordisVersion}`);
	}
	return { ...bundle };
}

/** 0.2.3-alpha.4 起 DSH 将 session-data / session-data-persisted / session-store 拆包。 */
export function hasSessionDataSplit(version) {
	const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(version ?? "").trim());
	if (!match) return false;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	const patch = Number(match[3]);
	const pre = match[4];
	if (major !== 0) return major > 0;
	if (minor !== 2) return minor > 2;
	if (patch !== 3) return patch > 3;
	if (!pre) return true;
	const [tag, num] = pre.split(".");
	if (tag === "alpha") {
		const parsed = Number(num);
		return Number.isFinite(parsed) ? parsed >= 4 : false;
	}
	return true;
}

export function hostTestOverrides(version) {
	// 里程碑宿主版本：0.2.2 下界 / 末版、0.3.0-rc.1、0.3.0-rc.2、0.3.0-rc.3、0.3.0-rc.4、0.3.0-rc.5、0.4.0-alpha.1、0.4.0-alpha.2、0.4.0-rc.1、0.4.0-rc.2、0.4.1-alpha.1 与 0.4.1-alpha.2。
	const supported = [
		"0.2.2-rc.1",
		"0.2.2-rc.5",
		"0.3.0-rc.1",
		"0.3.0-rc.2",
		"0.3.0-rc.3",
		"0.3.0-rc.4",
		"0.3.0-rc.5",
		"0.4.0-alpha.1",
		"0.4.0-alpha.2",
		"0.4.0-rc.1",
		"0.4.0-rc.2",
		"0.4.1-alpha.1",
		"0.4.1-alpha.2",
	];
	if (!supported.includes(version)) return {};
	const split = hasSessionDataSplit(version);
	const names = [
		"agent", "api-gateway", "brand", "client-connection", "client-locale", "client-store",
		"client-ui-conversation", "client-ui-primitives", "client-ui-renderer", "client-ui-settings", "client-ui-sidebar", "client-ui-slots", "client-ui-workspace",
		...(version.startsWith("0.2.2") ? ["code-runtime"] : []),
		"compaction", "config-editor", "credentials", "deque",
		...(version !== "0.2.2-rc.1" ? ["error"] : []),
		"host-webserver",
		"llm",
		"sandbox", "sandbox-policy", "scope", "session",
		...(split ? ["session-data", "session-data-persisted", "session-store"] : []),
		"session-format", "session-format-catalog", "session-format-v0-to-v1", "session-format-v1-to-v2", "session-format-v2-to-v3",
		"session-format-v3-to-v4",
		"session-persistence", "session-persistence-jsonl", "session-projection", "session-projection-cache", "session-query", "session-title",
		"settings", "spill", "spill-local", "storage", "storage-domain", "system-prompt", "timeout", "tool-todo", "tools",
		"typert-protocol", "typert-registry", "user-approval", "util-crypto", "util-values", "workspace",
		"compaction-image-offload", "ptc-runtime",
		"client-shortcuts", "client-product-analytics"
	];
	return Object.fromEntries(names.map((name) => [`@deepseek-ai/dsh-${name}`, version]));
}
