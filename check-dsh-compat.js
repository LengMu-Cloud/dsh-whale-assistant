#!/usr/bin/env node
'use strict';
/* check-dsh-compat.js — DSH upgrade compatibility checker for the whale plugin.
 *
 * Scripts the "插件耦合点全景" inventory (升级方案-DSH-0.1.5.md §2): the plugin
 * depends on DSH internals that are NOT a stable public API (DOM shape, event
 * frame names, projection keys, localStorage layout, hook anchors). Run this
 * BEFORE/AFTER every DSH upgrade instead of walking the manual checklist:
 *
 *   node check-dsh-compat.js --static "<DSH安装目录>"       upgrade BEFORE: scan the new package for every coupled symbol
 *   node check-dsh-compat.js --live [--port 3080] [--token T] [--cdp]   upgrade AFTER: probe the RUNNING instance
 *
 * --static also reads INSIDE resources/app.asar: the ≥0.3.0 desktop ships the
 * whole host there (one archive), so a loose-file walk alone goes 18/19 dark.
 *
 * Exit code 0 = all green; 1 = at least one ⚠️ (finish with the human steps in
 * 升级方案 附录 C: short-task live regression + bubble vision check).
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const flag = (name) => {
	const i = args.indexOf(name);
	return i >= 0 ? (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true) : undefined;
};
const hasFlag = (name) => args.includes(name);
const SCRIPT_RE = /\.(js|mjs|cjs|html)$/i;
const MAX_MEMBER_BYTES = 5 * 1024 * 1024;

/* ---------- static mode: symbol scan over the new DSH package ---------- */
/* mode 'all' = every pattern must appear somewhere; 'any' = at least one.
 * D-layer text patterns assume the bundle keeps CJK literals unescaped —
 * a ⚠️ there means grep the bundle manually (maybe \\uXXXX escaped) before
 * concluding breakage. */
const STATIC_CHECKS = [
	{ id: 'A1', layer: 'A 宿主半区', desc: 'webServer.register 路由注册点', mode: 'all', patterns: ['webServer.register'] },
	{ id: 'A2', layer: 'A 宿主半区', desc: "ctx.on('session/event') 订阅面", mode: 'all', patterns: ['session/event'] },
	{ id: 'A3', layer: 'A 宿主半区', desc: 'sessionProjections 投影', mode: 'all', patterns: ['sessionProjections'] },
	{ id: 'A4', layer: 'A 宿主半区', desc: 'sessionController（dev-say）', mode: 'all', patterns: ['sessionController'] },
	{ id: 'B1', layer: 'B 客户端加载', desc: '__ModuleLoader__.load 注入点', mode: 'all', patterns: ['__ModuleLoader__'] },
	{ id: 'C1', layer: 'C 服务事件', desc: '任务帧 turn/start · turn/end', mode: 'all', patterns: ['turn/start', 'turn/end'] },
	{ id: 'C2', layer: 'C 服务事件', desc: '标题/工具/消息帧', mode: 'all', patterns: ['session/title', 'tool/call', 'assistant/message'] },
	{ id: 'C3', layer: 'C 服务事件', desc: '投影帧 tokenUsage · contextPressure', mode: 'all', patterns: ['session/projection', 'tokenUsage', 'contextPressure'] },
	{ id: 'C4', layer: 'C 服务事件', desc: '活跃信号 agent/inbox(/spliced)', mode: 'all', patterns: ['agent/inbox'] },
	{ id: 'D1', layer: 'D DOM 适配（最脆）', desc: "localStorage 'dsh.sessions.current'", mode: 'all', patterns: ['dsh.sessions.current'] },
	{ id: 'D2', layer: 'D DOM 适配', desc: "localStorage 'dsh.conversation(.chat).'", mode: 'any', patterns: ['dsh.conversation.chat.', 'dsh.conversation.'] },
	{ id: 'D3', layer: 'D DOM 适配', desc: 'DOM 属性 data-chat-flow', mode: 'all', patterns: ['data-chat-flow'] },
	{ id: 'D4', layer: 'D DOM 适配', desc: 'data-tool / data-chat-call-id / data-state', mode: 'all', patterns: ['data-tool', 'data-chat-call-id', 'data-state'] },
	{ id: 'D5', layer: 'D DOM 适配', desc: '用量文本（bundle 转义时漏报，人工复核）', mode: 'any', patterns: ['用量', '上下文已用'] },
	{ id: 'D6', layer: 'D DOM 适配', desc: 'document.title 后缀 DeepSeek Harness', mode: 'all', patterns: ['DeepSeek Harness'] },
	{ id: 'E1', layer: 'E 会话导航 API', desc: 'sessions 服务存在（0.4.0 插件桥 inject 目标）', mode: 'any', patterns: ['const sessions = ctx.sessions', 'sessions=ctx.sessions'] }, /* 双形态任一命中：rc.2 起压缩器去空格（0.2.2 体检实证） */
	{ id: 'E2', layer: 'E 会话导航 API', desc: 'sessions.loadOlder（翻页，插件桥依赖）', mode: 'all', patterns: ['loadOlder'] },
	{ id: 'F1', layer: 'F 侧边栏插槽', desc: 'sidebar.panellist 条目聚合（11-08 侧边栏入口注册点，ui-sidebar+runner 目录）', mode: 'all', patterns: ['sidebar.panellist'] },
	{ id: 'F2', layer: 'F 侧边栏插槽', desc: 'layout.selectPanel 页面切换（11-08 设置跳转桥依赖）', mode: 'all', patterns: ['selectPanel'] },
];

/* ---------- asar reader: the ≥0.3.0 desktop ships the whole host inside
 * resources/app.asar (one ~243MB archive) — the loose-file walk below sees
 * none of it, which is how 18/19 checks went dark on 2026-12-13. Layout:
 * 8-byte pickle header, JSON file table, member bytes at 8+headerSize+offset.
 * Takes the already-open read-only fd; script-like members come back as raw
 * Buffers. Member names are only used as labels (nothing is extracted). ---------- */
function readAsarSources(fd) {
	const head = Buffer.alloc(16);
	if (fs.readSync(fd, head, 0, 16, 0) !== 16) return [];
	const headerSize = head.readUInt32LE(4);
	const jsonSize = head.readUInt32LE(12);
	if (jsonSize === 0 || jsonSize > 64 * 1024 * 1024) return [];
	const jsonBuf = Buffer.alloc(jsonSize);
	if (fs.readSync(fd, jsonBuf, 0, jsonSize, 16) !== jsonSize) return [];
	let header;
	try { header = JSON.parse(jsonBuf.toString('utf8')); } catch (e) { return []; }
	const base = 8 + headerSize;
	const out = [];
	(function walk(node, prefix) {
		for (const name of Object.keys(node.files || {})) {
			const e = node.files[name];
			const label = prefix ? prefix + '/' + name : name;
			if (e.files) { walk(e, label); continue; }
			/* unpacked members live in app.asar.unpacked (the loose walk covers them) */
			if (e.unpacked || !SCRIPT_RE.test(name) || e.size > MAX_MEMBER_BYTES) continue;
			const buf = Buffer.alloc(e.size);
			if (fs.readSync(fd, buf, 0, e.size, base + Number(e.offset)) !== e.size) continue;
			out.push({ name: 'app.asar/' + label, buf });
		}
	})(header, '');
	return out;
}

/* ---------- A5: host admission (DSH ≥0.2.3-alpha.1) ----------
 * webServer.register routes gained a per-route `auth` policy; the default
 * `required` demands a host credential BEFORE our handler runs. The pet page
 * lives in its own WebView2 and has none, so its 8 routes declare
 * `auth: 'anonymous'` (pet.js PET_ROUTE_AUTH, plugin ≥0.4.4). The one route
 * both whales share, the SSE event stream, uses a per-request selector
 * (pet.js petStreamPolicy): anonymous for a connection carrying the live pet
 * token, the host default for everyone else. Hosts ≤0.2.2 have no admission
 * at all and ignore the field. The one bad shape is
 * "admission without an anonymous policy" — the pet would be locked out with
 * 401 (the 0.3.0 incident). ---------- */
function admissionCheck(hasText) {
	if (!hasText('webserver/authorize')) {
		console.log('[✅] A5 A 宿主半区 — 宿主无准入闸（≤0.2.2：register 原样存路由，auth 字段被忽略）');
		return true;
	}
	if (hasText("policy === 'anonymous'") || hasText('policy === "anonymous"')) {
		console.log('[✅] A5 A 宿主半区 — 宿主带准入闸（≥0.2.3：路由缺省 required）且支持 anonymous 策略（桌宠 8 条路由已声明；共用事件流按桌宠令牌分流；其余页鲸路由保持缺省）');
		return true;
	}
	console.log('[⚠️] A5 A 宿主半区 — 宿主带准入闸但找不到 anonymous 策略（桌宠路由会被宿主 401 拦截，需适配）');
	return false;
}

function scanStatic(rootDir) {
	const abs = path.resolve(rootDir);
	if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
		console.log('目录不存在: ' + abs);
		process.exit(1);
	}
	const sources = [];
	(function walk(dir, depth) {
		if (depth > 12) return;
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			if (e.name === '.git') continue;
			const target = path.resolve(dir, e.name);
			/* boundary check: each entry must resolve to the listed dir itself
			 * or to a path under it (root + separator) — never a sibling that
			 * merely shares its leading characters; recursion starts at abs,
			 * so every walked path stays inside the scanned root */
			if (target !== dir && !target.startsWith(dir + path.sep)) continue;
			if (e.isDirectory()) {
				/* node_modules must be walked: npm layout keeps coupling targets there */
				walk(target, depth + 1);
			} else if (SCRIPT_RE.test(e.name)) {
				let sz = 0;
				try { sz = fs.statSync(target).size; } catch (err) { continue; }
				if (sz < MAX_MEMBER_BYTES) {
					try { sources.push({ name: target, buf: fs.readFileSync(target) }); } catch (err) { /* unreadable: skip */ }
				}
			}
		}
	})(abs, 0);
	const looseCount = sources.length;
	const asarPath = path.join(abs, 'resources', 'app.asar');
	if (fs.existsSync(asarPath)) {
		let packed = [];
		let fd = -1;
		try {
			fd = fs.openSync(asarPath, 'r');
			packed = readAsarSources(fd);
		} catch (e) {
			console.log('app.asar 读取失败（按无 asar 继续）: ' + e.message);
		} finally {
			if (fd >= 0) fs.closeSync(fd);
		}
		for (const s of packed) sources.push(s);
	}
	console.log('扫描 ' + looseCount + ' 个散装文件 + ' + (sources.length - looseCount) + ' 个 asar 脚本成员（' + abs + '）\n');
	const hasText = (pt) => {
		const needle = Buffer.from(pt, 'utf8');
		return sources.some((s) => s.buf.indexOf(needle) !== -1);
	};
	let warn = 0;
	for (const c of STATIC_CHECKS) {
		const hits = c.patterns.filter((pt) => hasText(pt));
		const ok = c.mode === 'any' ? hits.length > 0 : hits.length === c.patterns.length;
		const missing = c.patterns.filter((pt) => !hits.includes(pt));
		if (ok) console.log('[✅] ' + c.id + ' ' + c.layer + ' — ' + c.desc);
		else { warn++; console.log('[⚠️] ' + c.id + ' ' + c.layer + ' — ' + c.desc + '（未命中: ' + missing.join(' , ') + '）'); }
	}
	if (!admissionCheck(hasText)) warn++;
	console.log('\n静态扫描: ' + (warn === 0 ? '全部命中 — 耦合面完好，可继续升级流程' : warn + ' 项未命中 — 升级前先读 升级方案-DSH-0.1.5.md §3/§4 评估适配，⚠️ 项人工 grep 确认（bundle 可能转义 CJK）'));
	process.exit(warn === 0 ? 0 : 1);
}

/* ---------- live mode: probe the running instance ---------- */
function req(port, urlPath) {
	return new Promise((resolve, reject) => {
		const r = http.request({ host: '127.0.0.1', port, method: 'GET', path: urlPath, timeout: 5000 }, (res) => {
			let buf = '';
			res.on('data', (c) => (buf += c));
			res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: buf }));
		});
		r.on('error', (e) => reject(e));
		r.on('timeout', () => { r.destroy(); reject(new Error('timeout')); });
		r.end();
	});
}

async function scanLive(port, token, cdp) {
	let warn = 0;
	const mark = (ok, msg) => { if (!ok) warn++; console.log((ok ? '[✅] ' : '[⚠️] ') + msg); };

	/* 1. DSH web up? 200/302 = open; 401 = up and asking for auth — all fine. Only
	 *    connection errors / 404+ mean the web server is not the one we expect. */
	try {
		const home = await req(port, '/');
		mark(home.status === 200 || home.status === 302 || home.status === 401, 'DSH web 响应 / → ' + home.status + (home.status === 401 ? '（服务在，要求认证）' : ''));
	} catch (e) { mark(false, 'DSH web 不可达（127.0.0.1:' + port + '）：' + e.message + ' — 实例没起或端口不同'); }

	/* 2. plugin routes exist? 404 = route gone (upgrade breakage); 401/303 = exists, auth needed */
	const cookie = [];
	if (token) {
		try {
			const auth = await req(port, '/?token=' + encodeURIComponent(token));
			(auth.headers['set-cookie'] || []).forEach((c) => cookie.push(c.split(';')[0]));
		} catch (e) { /* reported below per-route */ }
	}
	const cookieHeader = cookie.length ? { cookie: cookie.join('; ') } : {};
	for (const route of ['/api/whale-assistant/state', '/api/whale-assistant/events']) {
		try {
			const res = await req(port, route + (route.includes('?') ? '&' : '?') + '_=' + Date.now());
			if (res.status === 404) { mark(false, route + ' → 404 路由消失（宿主半区未注册/升级破坏）'); continue; }
			if (res.status === 401 || res.status === 303) { mark(true, route + ' → ' + res.status + ' 路由存在，宿主准入要凭据（DSH ≥0.2.3 对无凭据请求的预期响应；要深度校验请加 --token）'); continue; }
			if (res.status === 200) {
				try {
					const json = JSON.parse(res.body);
					if (route.endsWith('/state')) mark(Array.isArray(json.history), route + ' → 200 且 history 字段为' + (Array.isArray(json.history) ? '数组（' + json.history.length + ' 条记录）' : '缺失⚠️'));
					else mark(json && Array.isArray(json.events), route + ' → 200 且 events 字段为' + (json && Array.isArray(json.events) ? '数组（seq 最大 ' + Math.max(0, ...json.events.map((f) => f.seq || 0)) + '）' : '缺失⚠️'));
				} catch (e) { mark(false, route + ' → 200 但响应不是 JSON'); }
				continue;
			}
			mark(false, route + ' → ' + res.status + '（人工确认）');
		} catch (e) { mark(false, route + ' 不可达：' + e.message); }
	}

	/* 2b. pet routes. The desktop pet is its own WebView2 and carries NO host
	 *     credential, so on hosts with admission (≥0.2.3) these routes must be
	 *     reachable without one (auth:'anonymous', plugin ≥0.4.4). The probe
	 *     sends no pet token, and the routes are token-gated on OUR side, so
	 *     the healthy answer is 403 + text/html (the self-reporting fatal page):
	 *     the host let the request through and our own gate stopped it.
	 *     401 = the host locked the pet out (the 0.3.0 "pet gone" incident —
	 *     plugin too old or DSH not restarted since the fix); 404 = route not
	 *     registered; 403 bare text = the host SOURCE check refused us. */
	for (const route of ['/api/whale-assistant/pet/page', '/api/whale-assistant/pet/state']) {
		try {
			const res = await req(port, route + '?_=' + Date.now());
			if (res.status === 404) { mark(false, route + ' → 404 桌宠路由未注册（宿主半区未起/升级破坏）'); continue; }
			if (res.status === 401) { mark(false, route + ' → 401 宿主准入把桌宠路由挡住了（0.3.0 桌宠消失同款：需插件 ≥0.4.4 并重启 DSH）'); continue; }
			if (res.status === 403 && /text\/html/i.test(String(res.headers['content-type'] || ''))) {
				mark(true, route + ' → 403 text/html 宿主准入已放行、停在插件自己的桌宠令牌闸（预期：桌宠页带令牌可达）');
				continue;
			}
			if (res.status === 403) { mark(false, route + ' → 403 裸文本：宿主来源检查拒绝（Host 须为 127.0.0.1:' + port + '）'); continue; }
			mark(false, route + ' → ' + res.status + '（不带桌宠令牌不该放行，人工确认）');
		} catch (e) { mark(false, route + ' 不可达：' + e.message); }
	}

	/* 3. shell debug port */
	if (cdp) {
		try {
			const ver = await req(9222, '/json/version');
			mark(ver.status === 200, '壳 CDP 9222 可达（' + JSON.parse(ver.body).Browser + '）');
			const list = await req(9222, '/json/list');
			const targets = JSON.parse(list.body).map((t) => t.url).filter((u) => u && !u.startsWith('devtools'));
			console.log('    targets: ' + (targets.join(' | ') || '(无页面)'));
		} catch (e) { mark(true, '壳 CDP 9222 不可达（' + e.message + '）— 壳未运行时属正常，DOM 级检查改跑 scripts/run-e2e.js'); }
	}

	console.log('\n存活探针: ' + (warn === 0 ? '全部通过 — 接下来按 升级方案 附录 C 做真机回归（短任务 3~5 轮 + 气泡识图）' : warn + ' 项 ⚠️ — 先人工复核再当日常用'));
	process.exit(warn === 0 ? 0 : 1);
}

if (hasFlag('--static')) scanStatic(flag('--static'));
else if (hasFlag('--live')) scanLive(Number(flag('--port')) || 3080, flag('--token') || process.env.DSH_TOKEN || '', hasFlag('--cdp'));
else {
	console.log('用法:\n  node check-dsh-compat.js --static "<DSH安装目录>"\n  node check-dsh-compat.js --live [--port 3080] [--token XXX] [--cdp]');
	process.exit(2);
}
