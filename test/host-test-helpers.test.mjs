import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { hasSessionDataSplit } from "../scripts/host-test-dependencies.mjs";
import { FETCH_BAD_PORTS, listenOnFetchablePort } from "./helpers/safe-listen.mjs";

test("hasSessionDataSplit 精确识别 0.2.3-alpha.4+ 及未来版本的 session-data 拆包边界", () => {
	assert.equal(hasSessionDataSplit("0.2.2-rc.1"), false);
	assert.equal(hasSessionDataSplit("0.2.2-rc.5"), false);
	assert.equal(hasSessionDataSplit("0.2.3-alpha.1"), false);
	assert.equal(hasSessionDataSplit("0.2.3-alpha.2"), false);
	assert.equal(hasSessionDataSplit("0.2.3-alpha.3"), false);

	assert.equal(hasSessionDataSplit("0.2.3-alpha.4"), true);
	assert.equal(hasSessionDataSplit("0.2.3-alpha.10"), true);
	assert.equal(hasSessionDataSplit("0.2.3-beta.1"), true);
	assert.equal(hasSessionDataSplit("0.2.3-rc.1"), true);
	assert.equal(hasSessionDataSplit("0.2.3"), true);
	assert.equal(hasSessionDataSplit("0.2.4-alpha.1"), true);
	assert.equal(hasSessionDataSplit("0.3.0-rc.1"), true);
	assert.equal(hasSessionDataSplit("0.3.0"), true);
	assert.equal(hasSessionDataSplit("1.0.0"), true);

	assert.equal(hasSessionDataSplit(""), false);
	assert.equal(hasSessionDataSplit(null), false);
	assert.equal(hasSessionDataSplit(undefined), false);
	assert.equal(hasSessionDataSplit("not-a-semver"), false);
});

test("listenOnFetchablePort 跳过 undici/Fetch 屏蔽端口并在真实 HTTP server 上返回可 fetch 端口", async () => {
	assert.equal(FETCH_BAD_PORTS.has(6000), true, "必须包含端口 6000（X11）等屏蔽端口");
	assert.equal(FETCH_BAD_PORTS.has(4190), true, "必须包含端口 4190（ManageSieve）屏蔽端口");
	assert.equal(FETCH_BAD_PORTS.has(6679), true, "必须包含端口 6679（IRC SSL）屏蔽端口");
	assert.equal(FETCH_BAD_PORTS.has(10080), true, "必须包含端口 10080");

	const candidates = [6000, 6667, 43210];
	let idx = 0;
	let closedCount = 0;
	const fakeServer = {
		once() {},
		removeListener() {},
		listen(_port, _host, cb) {
			this._currentPort = candidates[idx++];
			cb();
		},
		address() {
			return { port: this._currentPort };
		},
		close(cb) {
			closedCount += 1;
			cb?.();
		},
	};
	const picked = await listenOnFetchablePort(fakeServer);
	assert.equal(picked, 43210);
	assert.equal(closedCount, 2, "命中屏蔽端口时必须关闭后再重新监听");

	const alwaysBadServer = {
		once() {},
		removeListener() {},
		listen(_port, _host, cb) {
			cb();
		},
		address() {
			return { port: 6000 };
		},
		close(cb) {
			cb?.();
		},
	};
	await assert.rejects(
		() => listenOnFetchablePort(alwaysBadServer, "127.0.0.1", 3),
		/blocked port|屏蔽端口/i,
	);

	const realServer = createServer((_req, res) => {
		res.writeHead(200);
		res.end("ok");
	});
	try {
		const realPort = await listenOnFetchablePort(realServer);
		assert.equal(FETCH_BAD_PORTS.has(realPort), false);
		const res = await fetch(`http://127.0.0.1:${realPort}/`);
		assert.equal(res.status, 200);
		assert.equal(await res.text(), "ok");
	} finally {
		await new Promise((resolve) => realServer.close(resolve));
	}
});
