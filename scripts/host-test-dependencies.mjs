// 同代宿主的依赖范围允许后续版本；隔离验收固定传递依赖，避免宿主混版。
// 覆盖仍支持的 0.2.2 RC 及 0.2.3。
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
		"4.2.0-alpha.1": {
			"@deepseek-ai/cordis": "4.2.0-alpha.1",
			"@deepseek-ai/schemastery": "3.20.0-alpha.1",
			"@deepseek-ai/cordis-plugin-group": "1.2.0-alpha.1",
			"@deepseek-ai/cordis-plugin-hmr": "1.2.0-alpha.1",
			"@deepseek-ai/cordis-plugin-include": "1.2.0-alpha.1",
			"@deepseek-ai/cordis-plugin-loader": "1.2.0-alpha.1",
			"@deepseek-ai/cordis-plugin-timer": "1.3.0-alpha.1",
		},
		"4.2.0-alpha.2": {
			"@deepseek-ai/cordis": "4.2.0-alpha.2",
			"@deepseek-ai/schemastery": "3.20.0-alpha.2",
			"@deepseek-ai/cordis-plugin-group": "1.2.0-alpha.2",
			"@deepseek-ai/cordis-plugin-hmr": "1.2.0-alpha.2",
			"@deepseek-ai/cordis-plugin-include": "1.2.0-alpha.2",
			"@deepseek-ai/cordis-plugin-loader": "1.2.0-alpha.2",
			"@deepseek-ai/cordis-plugin-timer": "1.3.0-alpha.2",
		},
	};
	const bundle = bundles[cordisVersion];
	if (!bundle) {
		throw new Error(`未登记的 Cordis 测试基线版本：${cordisVersion}`);
	}
	return { ...bundle };
}

export function hostTestOverrides(version) {
	// 支持范围：0.2.2 的全部 RC（0.2.2-rc.1 ～ 0.2.2-rc.5）与 0.2.3。
	const supported = [
		"0.2.2-rc.1",
		"0.2.2-rc.2",
		"0.2.2-rc.3",
		"0.2.2-rc.4",
		"0.2.2-rc.5",
		"0.2.3-alpha.1",
		"0.2.3-alpha.2",
		"0.2.3-alpha.3",
	];
	if (!supported.includes(version)) return {};
	const names = [
		"agent", "api-gateway", "brand", "client-connection", "client-locale", "client-store",
		"client-ui-conversation", "client-ui-primitives", "client-ui-sidebar", "client-ui-slots", "client-ui-workspace",
		...(version.startsWith("0.2.3") ? [] : ["code-runtime"]),
		"compaction", "credentials", "deque",
		...(version !== "0.2.2-rc.1" ? ["error"] : []),
		"host-webserver",
		"llm",
		"sandbox", "sandbox-policy", "scope", "session",
		"session-format", "session-format-catalog", "session-format-v0-to-v1", "session-format-v1-to-v2", "session-format-v2-to-v3",
		"session-format-v3-to-v4",
		"session-persistence", "session-persistence-jsonl", "session-projection", "session-projection-cache", "session-query", "session-title",
		"spill", "spill-local", "storage", "storage-domain", "system-prompt", "timeout", "tool-todo", "tools",
		"typert-protocol", "typert-registry", "user-approval", "util-crypto", "util-values", "workspace",
		"compaction-image-offload", "ptc-runtime",
		"client-shortcuts", "client-product-analytics"
	];
	return Object.fromEntries(names.map((name) => [`@deepseek-ai/dsh-${name}`, version]));
}
