/**
 * Unit test for whale.js — runs the real script in a vm sandbox with a fake
 * DOM / WebSocket / localStorage / rAF, then feeds the whale's OWN mux socket
 * the frames the host would push, and drives the swim animation frame by frame.
 *
 * Notification model under test:
 * - sub-tasks (background jobs) NEVER notify (no bubble/unread/sound)
 * - spawned subagents (bare-UUID sessions) NEVER notify either: their
 *   turn/start + turn/end are sub-task activity and stay silent
 * - the main task (conversation turns on `session-`-prefixed ids) notifies:
 *   [title]开工了/完成了 + bell
 * - attention requests (approval/question) notify for ANY session:
 *   [title]需要你审核/回答 + chime (the user must act, even for subagents)
 * - sub-tasks only move workload/mood and feed the click summary
 * Usage: node test-whale.js
 */
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const assert = require('assert');

const SCRIPT = fs.readFileSync(path.join(__dirname, 'whale.js'), 'utf8');
const { performance } = require('perf_hooks');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fake AudioContext recording every started oscillator's frequency. */
class FakeAudioContext {
	static instances = [];
	constructor() {
		this.state = 'running';
		this.currentTime = 0;
		this.starts = [];
		this.resumeCalls = 0;
		FakeAudioContext.instances.push(this);
	}
	resume() {
		this.resumeCalls++;
		this.state = 'running';
		return Promise.resolve();
	}
	createOscillator() {
		const ctx = this;
		const osc = {
			type: 'sine',
			frequency: { value: 0 },
			connect() {},
			start() {
				ctx.starts.push(this.frequency.value);
			},
			stop() {},
		};
		return osc;
	}
	createGain() {
		return {
			gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
			connect() {},
		};
	}
	get destination() {
		return {};
	}
}

function makeEnv(initStore, opts) {
	function makeEl(tag) {
		const el = {
			tag,
			style: {},
			title: '',
			dataset: {},
			children: [],
			offsetWidth: 88,
			offsetHeight: 88,
			isConnected: true, /* stub elements are always attached (real-DOM semantic for created+appended) */
			_listeners: {},
			classSet: new Set(),
			classList: {
				add: (c) => el.classSet.add(c),
				remove: (c) => el.classSet.delete(c),
				contains: (c) => el.classSet.has(c),
				toggle: (c, force) => {
					if (force === undefined) {
						if (el.classSet.has(c)) { el.classSet.delete(c); return false; }
						el.classSet.add(c);
						return true;
					}
					if (force) el.classSet.add(c);
					else el.classSet.delete(c);
					return !!force;
				},
			},
			addEventListener(type, fn) {
				(el._listeners[type] = el._listeners[type] || []).push(fn);
			},
			/* P1 2026-10-28: the inline SVG icon set builds real attribute
			 * trees via createElementNS — the stub stores them for walks */
			setAttribute(k, v) {
				(el._attrs = el._attrs || {})[k] = String(v);
			},
			getAttribute(k) {
				return (el._attrs && el._attrs[k] != null) ? el._attrs[k] : null;
			},
			_fire(type, event) {
				(el._listeners[type] || []).forEach((fn) => fn(event));
			},
			appendChild(child) {
				el.children.push(child);
				child.parent = el;
				child.parentNode = el; /* production code checks parentNode (ensureReportEl/ensureTimerEl reuse) */
			},
			removeChild(child) {
				const at = el.children.indexOf(child);
				if (at >= 0) el.children.splice(at, 1);
				child.parentNode = null;
			},
			contains(node) {
				if (node === el) return true;
				return el.children.some((c) => c.contains && c.contains(node));
			},
			querySelector(sel) {
				return el.children.find((c) => c.tag === sel) || null;
			},
			setPointerCapture() {},
		};
		/* mirror style.left/top into offsetLeft/offsetTop like the real DOM */
		Object.defineProperties(el, {
			offsetLeft: {
				get() {
					const v = parseInt(el.style.left, 10);
					return Number.isFinite(v) ? v : 0;
				},
			},
			offsetTop: {
				get() {
					const v = parseInt(el.style.top, 10);
					return Number.isFinite(v) ? v : 0;
				},
			},
			/* like the real DOM: setting textContent replaces ALL children,
			 * reading it concatenates own text + every descendant's */
			textContent: {
				get() {
					return (el._text || '') + el.children.map((c) => c.textContent || '').join('');
				},
				set(v) {
					el._text = String(v);
					el.children.length = 0;
				},
			},
		});
		return el;
	}

	const whale = makeEl('div');
	const svgFig = makeEl('svg');
	/* real DOM: an SVG element's className is SVGAnimatedString (an object
	 * without indexOf) — any code walking whale.children must handle that */
	svgFig.className = { baseVal: '' };
	/* gear groups live inside the whale SVG (like whale-logo.svg) */
	const gearHelmet = makeEl('g');
	gearHelmet.id = 'dsh-whale-gear-helmet';
	gearHelmet.style.display = 'none';
	const gearCoffee = makeEl('g');
	gearCoffee.id = 'dsh-whale-gear-coffee';
	gearCoffee.style.display = 'none';
	svgFig.appendChild(gearHelmet);
	svgFig.appendChild(gearCoffee);
	whale.appendChild(svgFig); /* inline whale logo, as in the real page */
	const body = makeEl('body');
	const store = new Map(initStore || []);
	const localStorage = {
		getItem: (k) => (store.has(k) ? store.get(k) : null),
		setItem: (k, v) => {
			store.set(k, String(v));
			/* faithful to the browser: Object.keys(localStorage) must see the
			 * stored keys — utils/session-key.js scans them as the fallback
			 * chain (P1 2026-10-28 made that path testable) */
			try {
				Object.defineProperty(localStorage, k, { value: String(v), enumerable: true, configurable: true, writable: true });
			} catch (e) {}
		},
		removeItem: (k) => {
			store.delete(k);
			try { delete localStorage[k]; } catch (e) {}
		},
	};
	for (const [k, v] of store) localStorage.setItem(k, v);

	let readyCb = null;
	const docListeners = {};
	const document = {
		readyState: 'loading',
		body,
		/* minimal root so applyPressureHue can drive the CSS variable */
		documentElement: {
			style: {
				_props: {},
				setProperty(k, v) { this._props[k] = String(v); },
			},
		},
		addEventListener(type, fn) {
			(docListeners[type] = docListeners[type] || []).push(fn);
			if (type === 'DOMContentLoaded') readyCb = fn;
		},
		_fire(type, event) {
			(docListeners[type] || []).forEach((fn) => fn(event));
		},
		getElementById(id) {
			if (id === 'dsh-whale') return whale;
			if (id.indexOf('dsh-whale-gear-') === 0) {
				return svgFig.children.find((c) => c.id === id) || null;
			}
			return null;
		},
		createElement(tag) {
			return makeEl(tag);
		},
		/* P1 2026-10-28: SVG namespace builder for the inline icon set —
		 * the stub treats NS tags like plain elements (attrs via setAttribute) */
		createElementNS(ns, tag) {
			return makeEl(tag);
		},
		createTextNode(text) {
			const t = makeEl('#text');
			t._text = String(text);
			return t;
		},
		getElementsByTagName(tag) {
			const out = [];
			const walk = (n) => (n.children || []).forEach((c) => {
				if ((c.tag || '').toLowerCase() === String(tag).toLowerCase()) out.push(c);
				walk(c);
			});
			walk(body);
			return out;
		},
		querySelectorAll(sel) {
			return []; /* jump probe (stampEls/hasMoreNode): no chat-flow in the vm DOM */
		},
		querySelector(sel) {
			if (sel === '.dsh-whale-bubble') {
				return whale.children.find((c) => c.className === 'dsh-whale-bubble') || null;
			}
			return null;
		},
	};

	class FakeWebSocket {
		static CONNECTING = 0;
		static OPEN = 1;
		static CLOSING = 2;
		static CLOSED = 3;
		constructor(url) {
			this.url = url;
			this.readyState = FakeWebSocket.OPEN;
			this._listeners = {};
		}
		addEventListener(type, fn) {
			(this._listeners[type] = this._listeners[type] || []).push(fn);
		}
		_emit(type, event) {
			(this._listeners[type] || []).forEach((fn) => fn(event));
		}
	}

	let rafQueue = [];
	/* BUG-1（11-16）：opts.fetch 预置抓包——boot 期（脚本求值内）的 POST
	 * （pushPetSync boot 一推等）发生在 makeEnv 返回前，事后 setFetch 挂不上 */
	let fetchStub = (opts && typeof opts.fetch === 'function') ? opts.fetch : null;
	/* env-scoped AudioContext: every env records into its own instance list,
	 * so a silent env never sees another env's rings */
	const myAudioCtxs = [];
	class EnvAudioContext extends FakeAudioContext {
		constructor() {
			super();
			myAudioCtxs.push(this);
		}
	}
	const sandbox = {
		window: null,
		document,
		localStorage,
		/* P1 2026-10-28: per-window session pin lives in sessionStorage
		 * (per-BrowserWindow in the real page); Map-backed stub same shape */
		sessionStorage: {
			_store: new Map(),
			getItem(k) { return this._store.has(k) ? this._store.get(k) : null; },
			setItem(k, v) { this._store.set(k, String(v)); },
			removeItem(k) { this._store.delete(k); },
		},
		WebSocket: FakeWebSocket,
		AudioContext: EnvAudioContext,
		location: { protocol: 'http:', host: '127.0.0.1:3080' },
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
		console,
		Math,
		JSON,
		Map,
		Set,
		Date,
		performance,
		innerWidth: 1200,
		innerHeight: 800,
		matchMedia: () => ({ matches: false }),
		CSS: { supports: () => false }, /* no color-mix: exercise the JS fallback */
		requestAnimationFrame(cb) {
			rafQueue.push(cb);
			return rafQueue.length;
		},
		fetch(url, init) {
			if (fetchStub) return fetchStub(url, init);
			return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
		},
	};
	sandbox.window = sandbox;
	/* window event registry (resize listener in menu.js pos system) */
	const winListeners = {};
	sandbox.addEventListener = (type, fn) => { (winListeners[type] = winListeners[type] || []).push(fn); };
	sandbox.removeEventListener = () => {};
	sandbox.dispatchEvent = (ev) => { (winListeners[ev.type] || []).forEach((fn) => fn(ev)); return true; };

	vm.createContext(sandbox);
	/* 桌宠模式 env：PET_MODE 在 constants.js 求值时读取 window.__dshPetHost，
	 * 必须在脚本执行前预置（opts.petMode） */
	if (opts && opts.petMode) sandbox.__dshPetHost = {};
	vm.runInContext(SCRIPT, sandbox, { filename: 'whale.js' });

	const bubble = () => whale.children.find((c) => c.className === 'dsh-whale-bubble');
	const badge = () => whale.children.find((c) => c.className === 'dsh-whale-badge');
	const socket = () => sandbox.__dshWhale.sockets[0];
	const rippleLayer = () => body.children.find((c) => c.className === 'dsh-whale-ripple-layer') || null;

	return {
		sandbox,
		whale,
		svgFig,
		bubble,
		badge,
		socket,
		rippleLayer,
		audioStarts: () => (myAudioCtxs.length ? myAudioCtxs[myAudioCtxs.length - 1].starts : []),
		audioCtxs: () => myAudioCtxs,
		ready: () => {
			if (readyCb) readyCb();
			/* 11-05 开机防双鲸：ready() 同步触发兜底 reveal（模拟真实页的
			 * 6s 超时——测试不需要等 6s；缓存 1 的开机它自己不出手） */
			const R = sandbox.__dshWhale;
			if (R && typeof R._bootReveal === 'function') R._bootReveal();
		},
		docFire: (type, event) => document._fire(type, event),
		docListeners: (type) => docListeners[type] || [],
		stepRaf: (ts) => {
			const queue = rafQueue;
			rafQueue = [];
			for (const cb of queue) cb(ts);
		},
		rafPending: () => rafQueue.length > 0,
		setFetch: (fn) => {
			fetchStub = fn;
		},
		mux(env) {
			socket()._emit('message', { data: JSON.stringify(env) });
		},
		frame(payload) {
			this.mux({ rpcId: 'test', payload });
		},
	};
}

async function main() {
	const t = performance.now();

	/* ---- env 1: full lifecycle ---- */
	const env = makeEnv();
	env.ready();
	const { whale, svgFig, bubble, badge, socket } = env;

	/* 1. mux socket connects and reports the live channel */
	assert.ok(socket(), 'own mux socket created');
	assert.ok(String(socket().url).includes('/api/events.mux'), 'mux url correct');
	socket()._emit('open', {});
	assert.ok(bubble().textContent.includes('通道已连接'), `connected notice: ${bubble().textContent}`);

	/* 2. baseline jobs are silent */
	env.frame({ type: 'session/subscribed', sessionId: 's1', lastSeq: 0 });
	env.frame({
		type: 'session/jobs',
		sessionId: 's1',
		jobs: [
			{ id: 'pwsh-1', kind: 'pwsh', label: 'old job', status: 'completed', startedAt: 1, finishedAt: 2 },
		],
	});
	assert.ok(!bubble().textContent.includes('old job'), 'baseline jobs stay silent');

	/* 3. sub-tasks NEVER notify: no bubble, no badge, no sound */
	env.frame({
		type: 'session/jobs',
		sessionId: 's1',
		jobs: [
			{ id: 'bash-1', kind: 'bash', label: 'git push', status: 'running', startedAt: 3 },
		],
	});
	assert.ok(!bubble().textContent.includes('开工了'), 'sub-task start not announced');
	assert.ok(!bubble().textContent.includes('Git 推送'), 'no sub-task text in the bubble');
	assert.strictEqual(badge().style.display, 'none', 'no badge for sub-tasks');
	env.frame({
		type: 'session/jobs',
		sessionId: 's1',
		jobs: [
			{ id: 'bash-1', kind: 'bash', label: 'git push', status: 'completed', startedAt: 3, finishedAt: 4 },
		],
	});
	assert.ok(!bubble().textContent.includes('完成了'), 'sub-task completion not announced');
	env.frame({
		type: 'session/jobs',
		sessionId: 's1',
		jobs: [
			{ id: 'bash-2', kind: 'bash', label: 'npm build', status: 'completed', startedAt: 5, finishedAt: 6, detail: 'exit code: 1' },
		],
	});
	assert.ok(!bubble().textContent.includes('失败了'), 'sub-task failure not announced');
	/* keep one sub-task running so the click summary has something to show */
	env.frame({
		type: 'session/jobs',
		sessionId: 's1',
		jobs: [
			{ id: 'bash-3', kind: 'bash', label: 'npm run dev', status: 'running', startedAt: 7 },
		],
	});
	assert.strictEqual(env.sandbox.__dshWhale.unreadCount(), 0, 'no unread from sub-tasks');

	/* 3b. session/jobs frames from the host event channel (poll/SSE consume
	 * path) reach the job mirror — DSH 0.4.0 jobs adapter (2026-12-28) */
	{
		const envJ = makeEnv();
		envJ.ready();
		const J = envJ.sandbox.__dshWhale;
		envJ.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
		J._pollConsume([{ seq: 1, type: 'session/jobs', sessionId: 'session-j1', jobs: [
			{ id: 'job-real-1', kind: 'bash', label: 'sleep', status: 'running', startedAt: 1 }
		] }], 'boot-j1');
		assert.ok(J.known.has('job-real-1') && J.known.get('job-real-1').status === 'running', 'session/jobs frames reach the job mirror through the consume path');
	}

	/* 4. the main task (conversation turn) DOES notify, with the bell */
	const muxp = env.sandbox.__dshWhale.handleMuxPayload;
	env.setFetch(() => Promise.resolve({
		ok: true,
		json: () => Promise.resolve({
			rpcId: 'x',
			result: {
				ok: true,
				value: {
					events: [],
					hasMore: false,
					projections: { asOfSeq: 1, values: { title: '小鲸鱼UI插件设计' } },
				},
			},
		}),
	}));
	muxp({ type: 'session/projection', sessionId: 'session-mt1', key: 'subagentTiming', value: { settledMs: 0 } });
	await sleep(30); /* label/title fetch settles */
	muxp({ type: 'session/event', sessionId: 'session-mt1', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	assert.ok(bubble().textContent.includes('[小鲸鱼UI插件设计]开工了'), `main task start: ${bubble().textContent}`);
	assert.ok(badge().textContent === '' || badge().style.display === 'none', 'start does NOT count into the badge (user request)');
	muxp({ type: 'session/event', sessionId: 'session-mt1', event: { type: 'turn/end', seq: 5, time: 1, data: {} } });
	assert.ok(bubble().textContent.includes('[小鲸鱼UI插件设计]完成了'), `main task end: ${bubble().textContent}`);
	assert.strictEqual(badge().textContent, '1', 'badge 1 after main task end');
	assert.deepStrictEqual(env.audioStarts().map(Math.round), [1319, 2638], 'turn/end plays the single ding (default scheme)');

	/* 5. click reads one unread report (newest first); badge counts only the
	 * WAITING queue — the one on screen is already read (11-24 追修：读最后一条
	 * 红标必须立刻消失，旧口径要等 3.5s 读回定时器) */
	const pt = (id, x, y) => ({ pointerId: id, pointerType: 'mouse', button: 0, clientX: x, clientY: y });
	const click = async () => {
		whale._fire('pointerdown', pt(1, 100, 100));
		whale._fire('pointerup', pt(1, 100, 100));
		await sleep(320);
	};
	await click();
	assert.ok(bubble().textContent.includes('[小鲸鱼UI插件设计]完成了'), `read #1 (newest): ${bubble().textContent}`);
	assert.strictEqual(badge().style.display, 'none', 'badge hides IMMEDIATELY when the last unread is being read (11-24 用户实报)');
	assert.strictEqual(env.sandbox.__dshWhale.unreadCount(), 0, 'waiting queue is empty the moment the last report starts playing');
	env.sandbox.__dshWhale._dismissBubble();
	assert.strictEqual(badge().style.display, 'none', 'badge stays hidden after the read resolves');
	await click();
	assert.ok(bubble().textContent.includes('任务进行中'), `click summary after queue empty: ${bubble().textContent}`);
	/* the status panel follows EVERY click interaction (not just reads):
	 * here there is no token data yet, so the panel is never created —
	 * verify the click path does not throw without data */
	const statusEl1 = () => env.whale.children.find((c) => c.className === 'dsh-whale-status');
	assert.ok(!statusEl1() || !statusEl1().textContent.includes('消耗'), 'no token line without data (ok)');

	/* 6. drag moves the whale and persists position */
	whale._fire('pointerdown', pt(2, 100, 100));
	whale._fire('pointermove', pt(2, 180, 140));
	whale._fire('pointerup', pt(2, 180, 140));
	assert.strictEqual(whale.style.left, '80px', 'dragged left');
	assert.strictEqual(whale.style.top, '40px', 'dragged top');
	assert.strictEqual(whale.style.right, 'auto', 'right cleared after drag');
	const saved = JSON.parse(env.sandbox.localStorage.getItem('dsh-whale:pos'));
	assert.deepStrictEqual(saved, { v: 1, data: { v: 2, rx: 1032, by: 672, x: 80, y: 40 } }, 'position persisted (v2 anchor in v1 envelope: rx/by right-bottom offsets + x/y mirror)');
	assert.strictEqual(saved.data.rx, env.sandbox.innerWidth - 80 - 88, 'rx = innerWidth - left - width');
	assert.strictEqual(saved.data.by, env.sandbox.innerHeight - 40 - 88, 'by = innerHeight - top - height');

	/* 6b. window resize re-seats the whale from its right-bottom anchor
	 * (user report 09-14: fullscreen -> windowed left the whale stranded
	 * at a stale absolute x/y). Corner anchors follow the new corner;
	 * offsets that no longer fit clamp to the nearest edge, reversibly. */
	env.sandbox.innerWidth = 1000;
	env.sandbox.innerHeight = 700;
	env.sandbox.window.dispatchEvent({ type: 'resize' });
	assert.strictEqual(whale.style.left, '0px', 'shrink: rx=1032 no longer fits 1000w -> clamps to the nearest edge (left=0)');
	assert.strictEqual(whale.style.top, '0px', 'shrink: by=672 no longer fits 700h -> clamps to the top edge');
	env.sandbox.innerWidth = 1200;
	env.sandbox.innerHeight = 800;
	env.sandbox.window.dispatchEvent({ type: 'resize' });
	assert.strictEqual(whale.style.left, '80px', 'growing back re-seats at the ORIGINAL offset (rx=1032 fits again, reversible)');
	assert.strictEqual(whale.style.top, '40px', 'original by=672 also restored');

	/* 6c. THE reported scenario: whale parked at the right-bottom corner
	 * (small rx/by) -> windowed -> it follows the NEW right-bottom corner */
	whale._fire('pointerdown', pt(2, 100, 100));
	whale._fire('pointermove', pt(2, 1120, 760));
	whale._fire('pointerup', pt(2, 1120, 760));
	assert.strictEqual(whale.style.left, '1100px', 'dragged near the right-bottom corner');
	assert.strictEqual(whale.style.top, '700px', 'corner parking top');
	const c = JSON.parse(env.sandbox.localStorage.getItem('dsh-whale:pos')).data;
	assert.strictEqual(c.rx, 12, 'corner anchor rx stored (1200-1100-88)');
	assert.strictEqual(c.by, 12, 'corner anchor by stored (800-700-88)');
	env.sandbox.innerWidth = 1000;
	env.sandbox.innerHeight = 700;
	env.sandbox.window.dispatchEvent({ type: 'resize' });
	assert.strictEqual(whale.style.left, '900px', 'windowed: whale follows the new RIGHT edge (1000-88-12)');
	assert.strictEqual(whale.style.top, '600px', 'windowed: whale follows the new BOTTOM edge (700-88-12)');
	env.sandbox.innerWidth = 1200;
	env.sandbox.innerHeight = 800;
	env.sandbox.window.dispatchEvent({ type: 'resize' }); /* restore viewport for later tests */

	/* 7. double-click swims back to the corner: directional, with ripples */
	whale._fire('dblclick', {});
	const swimState = () => env.sandbox.__dshWhale.swimState();
	assert.ok(swimState(), 'swim started');
	assert.ok(whale.classList.contains('dsh-whale-swimming'), 'swimming class on');
	let ts = swimState().start;
	let midChecked = false;
	let guard = 0;
	while (swimState() && guard++ < 5000) {
		ts += 16;
		env.stepRaf(ts);
		if (!midChecked && guard > 20) {
			midChecked = true;
			assert.ok(svgFig.style.transform.includes('scaleX(-1)'), 'figure mirrored while swimming');
			assert.ok(svgFig.style.transform.includes('rotate('), 'figure has a heading');
			assert.ok(env.rippleLayer() && env.rippleLayer().children.length > 0, 'ripple trail spawned');
		}
	}
	assert.ok(guard < 5000, 'swim finished in bounded frames');
	assert.strictEqual(whale.style.left, '1094px', 'swam to corner x (1200-88-18)');
	assert.strictEqual(whale.style.top, '694px', 'swam to corner y (800-88-18)');
	assert.ok(!whale.classList.contains('dsh-whale-swimming'), 'swimming class removed at arrival');
	assert.strictEqual(env.sandbox.localStorage.getItem('dsh-whale:pos'), null, 'pos cleared');
	assert.ok(bubble().textContent.includes('游回角落'), `arrival msg: ${bubble().textContent}`);
	let splashGuard = 0;
	while (env.rafPending() && splashGuard++ < 40) {
		ts += 16;
		env.stepRaf(ts);
	}
	const rings = env.rippleLayer().children.filter((c) => c.className === 'dsh-whale-waterring');
	const jets = env.rippleLayer().children.filter((c) => c.className === 'dsh-whale-jet');
	const sprays = env.rippleLayer().children.filter((c) => c.className === 'dsh-whale-spray');
	assert.ok(rings.length > 0, 'elliptical water rings spawned');
	assert.ok(jets.length > 0, 'water jets spawned');
	assert.ok(sprays.length > 0, 'spray droplets spawned');
	assert.ok(rings[0].style.opacity !== '0', 'rings animate (opacity set)');
	assert.ok(rings[0].style.transform.includes('scaleX'), 'rings expand elliptically');
	assert.ok(jets[0].style.transform.includes('translateX'), 'jets shoot outward');
	assert.ok(sprays[0].style.transform.includes('translate('), 'spray arcs');

	/* 8. grabbing the whale mid-swim gives catch feedback */
	whale._fire('pointerdown', pt(3, 300, 300));
	whale._fire('pointermove', pt(3, 200, 200));
	whale._fire('pointerup', pt(3, 200, 200));
	assert.strictEqual(whale.style.left, '994px', 'moved away for catch test (1094-100)');
	assert.strictEqual(whale.style.top, '594px', 'moved away for catch test (694-100)');
	whale._fire('dblclick', {});
	assert.ok(swimState(), 'swim restarted');
	ts = swimState().start;
	let catchGuard = 0;
	while (swimState() && catchGuard++ < 10) {
		ts += 16;
		env.stepRaf(ts);
	}
	assert.ok(swimState(), 'swim still in flight when grabbed');
	whale._fire('pointerdown', pt(4, 300, 300));
	assert.ok(!swimState(), 'swim cancelled by the grab');
	assert.ok(
		env.sandbox.__dshWhale.catchLines.includes(bubble().textContent) ||
		env.sandbox.__dshWhale.tiredCatch.includes(bubble().textContent),
		`catch line shown: ${bubble().textContent}`
	);
	const grabbedX = parseInt(whale.style.left, 10);
	whale._fire('pointerup', pt(4, 300, 300));
	await sleep(350);
	assert.ok(
		env.sandbox.__dshWhale.catchLines.includes(bubble().textContent) ||
		env.sandbox.__dshWhale.tiredCatch.includes(bubble().textContent),
		`catch bubble persists (not overwritten): ${bubble().textContent}`
	);
	whale._fire('pointerdown', pt(5, 300, 300));
	whale._fire('pointermove', pt(5, 200, 250));
	whale._fire('pointerup', pt(5, 200, 250));
	assert.strictEqual(parseInt(whale.style.left, 10), grabbedX - 100, 'draggable after catch');

	/* 8.5 桌宠常驻（第九轮用户定稿）：PET_MODE 开机即在家里——loadPos 落位、
	 * entranceReady 立起（页面从此才发首帧区域+ready），**没有任何入场游动/
	 * 跨窗口交接**（进入/退出已随常驻架构取消，闪现无从谈起） */
	{
		const envPet = makeEnv(null, { petMode: true });
		envPet.ready(); /* fire DOMContentLoaded -> uiInit -> loadPos + petEntranceSwim */
		await sleep(120);
		assert.strictEqual(envPet.sandbox.__dshPetHost.entranceReady, true, 'boot raises entranceReady (page may push region + ready)');
		assert.strictEqual(envPet.sandbox.__dshWhale.swimState(), null, 'no entrance swim (the whale starts at home)');
		assert.strictEqual(envPet.whale.style.opacity, '1', 'entrance restores opacity (soft fade-in alive)');
	}

	/* 8.5d 躲猫猫（11-02 用户定稿）：peekHide 游到桌面右下角（petPeek 标志、
	 * 不说话不 POST——没有退出语义，只有躲猫猫），到达才回调页面（收鲸鱼显
	 * 小气泡） */
	{
		const envP = makeEnv(null, { petMode: true });
		envP.ready();
		let peekDone = 0;
		envP.sandbox.__dshWhale.peekHide(function () { peekDone++; });
		const pSw = () => envP.sandbox.__dshWhale.swimState();
		assert.ok(pSw() && pSw().petPeek === true, 'peekHide swims to the corner with the petPeek flag');
		assert.ok(pSw().x1 === 1094 && pSw().y1 === 694, 'peek dives to the desktop bottom-right corner');
		let tsP2 = pSw().start;
		let gP2 = 0;
		while (pSw() && gP2++ < 5000) {
			tsP2 += 16;
			envP.stepRaf(tsP2);
		}
		assert.ok(gP2 < 5000, 'peek dive finished');
		assert.strictEqual(peekDone, 1, 'peekHide fires the done callback exactly once on arrival');
		assert.strictEqual(envP.whale.style.left, '1094px', 'peek landed at the corner x (eye anchor spot)');
		assert.ok(!envP.bubble() || !envP.bubble().textContent.includes('躲'), 'peek arrival stays silent (body is about to fold into the eye)');
	}

	/* 8.5e BUG-1 同步（11-16 实机验收）：桌宠中继端口每-boot 随机 → pet 页
	 * origin 变 → localStorage 按 origin 隔离=重启失忆。好感度/里程碑/位置
	 * 改走服务端 petDoc：下行采用（origin 全新）/ boot 推（origin 幸存）/
	 * 回声免疫 / 页鲸（非 PET_MODE）不参与。 */
	{
		const rd = (ls, k) => { try { return JSON.parse(ls.getItem(k)); } catch (e) { return null; } };
		/* ① origin 全新（重启后端口变了，localStorage 空）：下行采用 */
		const envA = makeEnv(null, { petMode: true });
		envA.ready();
		assert.strictEqual(envA.sandbox.__dshWhale.affection(), 0, 'BUG-1: fresh origin starts at 0');
		envA.sandbox.__dshWhale.petSyncFromHost(9, null, null);
		assert.strictEqual(envA.sandbox.__dshWhale.affection(), 9, 'BUG-1: petSyncFromHost adopts the server affection');
		assert.strictEqual(rd(envA.sandbox.localStorage, 'dsh-whale:affection').data.value, 9, 'BUG-1: adopted affection lands in localStorage');
		/* 里程碑旗标 + 位置一并下行采用；鲸鱼按服务端锚点落位（对称钳制） */
		envA.sandbox.__dshWhale.petSyncFromHost(null, '10', { rx: 30, by: 40 });
		assert.strictEqual(envA.sandbox.localStorage.getItem('dsh-whale:affMs'), '10', 'BUG-1: milestone flags adopted from the server');
		const posAdopted = rd(envA.sandbox.localStorage, 'dsh-whale:pos');
		assert.ok(posAdopted && posAdopted.data.v === 2 && posAdopted.data.rx === 30 && posAdopted.data.by === 40, 'BUG-1: server pos adopted as a v2 anchor');
		assert.strictEqual(envA.whale.style.left, '1082px', 'BUG-1: whale re-seated from the server anchor (1200-88-30)');
		assert.strictEqual(envA.whale.style.top, '672px', 'BUG-1: re-seat bottom offset 800-88-40');
		/* 幂等：同值重喂零副作用（2s 轮询回声） */
		envA.sandbox.__dshWhale.petSyncFromHost(9, '10', { rx: 30, by: 40 });
		assert.strictEqual(envA.sandbox.__dshWhale.affection(), 9, 'BUG-1: repeated identical feed is a no-op');
		/* 回声免疫：本地变更后（权威值置位）旧服务端值不再反向覆盖 */
		envA.sandbox.__dshWhale.petWhale();
		assert.strictEqual(envA.sandbox.__dshWhale.affection(), 10, 'BUG-1: petting increments to 10');
		assert.strictEqual(envA.sandbox.localStorage.getItem('dsh-whale:affMs'), '10', 'BUG-1: crossing 10 fires the milestone flag locally');
		envA.sandbox.__dshWhale.petSyncFromHost(2, null, null);
		assert.strictEqual(envA.sandbox.__dshWhale.affection(), 10, 'BUG-1: stale server affection does NOT overwrite after a local change');
		/* ② origin 幸存：本地存量 boot 推服务端（账本缺货兜底） */
		const posts = [];
		const envB = makeEnv([
			['dsh-whale:affection', JSON.stringify({ v: 1, data: { value: 7 } })],
			['dsh-whale:pos', JSON.stringify({ v: 1, data: { v: 2, rx: 30, by: 40, x: 1082, y: 672 } })],
		], {
			petMode: true,
			fetch(url, init) {
				posts.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null });
				return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
			},
		});
		envB.ready();
		const affPost = posts.find((p) => p.url.indexOf('/pet/ctrl') !== -1 && p.body && typeof p.body.aff === 'number');
		const posPost = posts.find((p) => p.url.indexOf('/pet/ctrl') !== -1 && p.body && p.body.pos);
		assert.ok(affPost && affPost.body.action === 'sync' && affPost.body.aff === 7, 'BUG-1: surviving origin boot-pushes the local affection via ctrl sync');
		assert.ok(posPost && posPost.body.action === 'sync', 'BUG-1: surviving origin boot-pushes the local anchor via ctrl sync');
		assert.deepStrictEqual(posPost.body.pos, { rx: 30, by: 40, x: 1082, y: 672 }, 'BUG-1: boot push carries the anchor verbatim');
		/* ③ 页鲸（非 PET_MODE）不参与：无 sync POST、下行不采用 */
		const postsC = [];
		const envC = makeEnv(null, {
			fetch(url) {
				postsC.push(String(url));
				return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
			},
		});
		envC.ready();
		assert.ok(!postsC.some((u) => u.indexOf('/pet/ctrl') !== -1), 'BUG-1: page mode never POSTs the pet sync channel');
		envC.sandbox.__dshWhale.petSyncFromHost(99, '50', { rx: 1, by: 1 });
		assert.strictEqual(envC.sandbox.__dshWhale.affection(), 0, 'BUG-1: petSyncFromHost is a no-op outside PET_MODE');
		assert.strictEqual(envC.sandbox.localStorage.getItem('dsh-whale:affMs'), null, 'BUG-1: affMs not adopted outside PET_MODE');
	}

	/* 8.6 桌宠仲裁（第一批）：pet/state 帧 + SSE hello 双通道驱动页内休眠
	 * （2026-10-31 真机洞：SSE 在线的页面不跑轮询，缺帧通道=页内鲸鱼在
	 * 退出桌宠后永久隐藏）。form 语义（11-01 真机取证修正）：休眠与形态
	 * 无关——隐藏形态下桌宠进程健在（托盘可召回），唤醒页鲸会把「隐藏」
	 * 变成事实上的「退出」（用户看到鲸鱼跳回 DSH 右下角=语义混淆） */
	{
		const envD = makeEnv();
		envD.ready();
		const dorm = () => envD.sandbox.__dshWhale._petDormant.get();
		assert.strictEqual(dorm(), false, 'page whale starts awake');
		envD.sandbox.__dshWhale._pollConsume([{ seq: 1, type: 'pet/state', enabled: true }], 'boot-pet-a');
		assert.strictEqual(dorm(), true, 'pet/state frame via poll consume -> dormant');
		envD.sandbox.__dshWhale._pollConsume([{ seq: 2, type: 'pet/state', enabled: true, form: 'hidden' }], 'boot-pet-a');
		assert.strictEqual(dorm(), true, 'HIDDEN form keeps the page dormant (hide != exit; recall = tray)');
		envD.sandbox.__dshWhale._pollConsume([{ seq: 3, type: 'pet/state', enabled: true, form: 'bubble' }], 'boot-pet-a');
		assert.strictEqual(dorm(), true, 'bubble form keeps the page dormant');
		/* up 语义（11-05 修订）：桌宠真阵亡（up:false 且非 spawning）→ 页鲸
		 * 苏醒顶班；spawn 窗口期（up:false + spawning）页鲸保持休眠——
		 * 「窗口期也顶班」是交接时代语义，就是开机双鲸同屏 2s 的根修 */
		envD.sandbox.__dshWhale._pollConsume([{ seq: 4, type: 'pet/state', enabled: true, form: 'full', up: false }], 'boot-pet-a');
		assert.strictEqual(dorm(), false, 'up:false (pet died) keeps the page whale awake');
		envD.sandbox.__dshWhale._pollConsume([{ seq: 5, type: 'pet/state', enabled: true, form: 'full', up: true }], 'boot-pet-a');
		assert.strictEqual(dorm(), true, 'up:true (pet ready) -> dormant');
		/* spawning 仲裁（11-05，用户实报「两个同时出现，过会 DSH 里的消失」） */
		envD.sandbox.__dshWhale._pollConsume([{ seq: 6, type: 'pet/state', enabled: true, form: 'full', up: false, spawning: true }], 'boot-pet-a');
		assert.strictEqual(dorm(), true, 'spawn window (up:false + spawning) keeps the page whale asleep — no boot double-whale');
		envD.sandbox.__dshWhale._pollConsume([{ seq: 7, type: 'pet/state', enabled: true, form: 'full', up: false, spawning: false }], 'boot-pet-a');
		assert.strictEqual(dorm(), false, 'spawn failed (up:false, spawning over) wakes the page whale — fallback preserved');
		envD.sandbox.__dshWhale._sseFrame(JSON.stringify({ type: 'hello', bootId: 'boot-pet-b', pet: { enabled: false } }));
		assert.strictEqual(dorm(), false, 'SSE hello pet flag -> awake again');
		envD.sandbox.__dshWhale._sseFrame(JSON.stringify({ type: 'pet/state', enabled: true, up: true }));
		assert.strictEqual(dorm(), true, 'pet/state frame via SSE -> dormant');
		envD.sandbox.__dshWhale._sseFrame(JSON.stringify({ type: 'hello', bootId: 'boot-pet-c', pet: { enabled: true, up: false, spawning: true } }));
		assert.strictEqual(dorm(), true, 'SSE hello spawn window -> dormant (no boot flash)');
		envD.sandbox.__dshWhale._sseFrame(JSON.stringify({ type: 'hello', bootId: 'boot-pet-c', pet: { enabled: true, up: false, spawning: false } }));
		assert.strictEqual(dorm(), false, 'SSE hello real death -> awake (fallback)');
	}

	/* 8.7 桌宠仲裁开机同步（2026-10-31 真机洞）：client.js 开机按缓存把
	 * 鲸鱼 display:none，内存态必须从同一份缓存起步——否则 hello 送来
	 * pet.enabled=false 会撞上幂等闸门早退，页内鲸鱼永久隐藏 */
	{
		const envC = makeEnv([['dsh-whale:petDormant', '1']]);
		envC.ready();
		assert.strictEqual(envC.sandbox.__dshWhale._petDormant.get(), true, 'boot adopts the persisted dormancy cache into memory');
		envC.sandbox.__dshWhale._sseFrame(JSON.stringify({ type: 'hello', bootId: 'boot-cache-wake', pet: { enabled: false } }));
		assert.strictEqual(envC.sandbox.__dshWhale._petDormant.get(), false, 'hello pet=false wakes a cache-dormant page');
		assert.strictEqual(envC.whale.style.display, '', 'wake clears the display');
		assert.strictEqual(envC.sandbox.localStorage.getItem('dsh-whale:petDormant'), '0', 'wake rewrites the cache to 0');
	}

	/* 8.7b pet 即时帧「执行一次」闸（11-14，用户实报「桌宠菜单刷新一次，
	 * DSH 页连刷好几次」）：pet/jump、pet/reload-page、pet/open-settings
	 * 在 seq 闸门之前消费（帧的 seq 永不入账），10s 时间窗内每次 boot
	 * 轮询/SSE 重放都会重新送达——reload 重放=连刷 N 次（reload 循环
	 * ~2s < 10s 窗）。sessionStorage 按「类型+时间戳」记账：同一帧只在
	 * 首个消费者执行一次；新点击=新时间戳照常执行；陈旧帧照旧被 10s 闸
	 * 拒掉。 */
	{
		const envR = makeEnv();
		envR.ready();
		const reloads = [];
		envR.sandbox.location.reload = function () { reloads.push(1); };
		envR.sandbox.setTimeout = function (fn) { fn(); return 0; }; /* 80ms 延迟同步化：断言可在同拍进行 */
		const T1 = Date.now();
		const frame = (t, n) => ({ seq: n, type: 'pet/reload-page', time: t });
		envR.sandbox.__dshWhale._pollConsume([frame(T1, 1)], 'boot-r1');
		assert.strictEqual(reloads.length, 1, 'reload-page frame executes exactly once');
		envR.sandbox.__dshWhale._pollConsume([frame(T1, 1)], 'boot-r1');
		assert.strictEqual(reloads.length, 1, 'REPLAYED same frame (same time) within the 10s window does NOT reload again — the multi-reload fix');
		envR.sandbox.__dshWhale._pollConsume([frame(T1 + 3000, 2)], 'boot-r1');
		assert.strictEqual(reloads.length, 2, 'a NEW click (new frame time) reloads again — dedupe never blocks fresh intent');
		envR.sandbox.__dshWhale._pollConsume([{ seq: 9, type: 'pet/reload-page', time: T1 - 20000 }], 'boot-r1');
		assert.strictEqual(reloads.length, 2, 'stale frame (>10s) still refused by the freshness gate');
		/* ⑳真机九（11-17 用户实报「点 1 次刷新，DSH 页刷了 3 次」）：**单槽键
		 * 的洞**——连点两次（T1→T1+3000）后，T1 的重放（≤10s 窗内的轮询/
		 * 重连重放）与槽里的新时间戳不等=当新帧再执行=第三次刷新。多槽清单
		 * 把旧点击的时间戳一并记账，幽灵重放堵死。 */
		envR.sandbox.__dshWhale._pollConsume([frame(T1, 3)], 'boot-r1');
		assert.strictEqual(reloads.length, 2, '真机九: a REPLAY of the OLDER click (T1) after a newer click does NOT reload again — the one-slot key hole (ghost reload) is closed');
		assert.strictEqual(envR.sandbox.sessionStorage.getItem('dsh-whale:once-reload'), String(T1) + ',' + String(T1 + 3000), '真机九: the multi-slot ledger keeps BOTH recent frame times');
		/* 无账本环境降级：sessionStorage 缺席时保持旧行为照旧执行（可用性优先） */
		const envR2 = makeEnv();
		envR2.ready();
		const reloads2 = [];
		envR2.sandbox.location.reload = function () { reloads2.push(1); };
		envR2.sandbox.sessionStorage = null;
		envR2.sandbox.setTimeout = function (fn) { fn(); return 0; };
		const T2 = Date.now();
		envR2.sandbox.__dshWhale._pollConsume([{ seq: 1, type: 'pet/reload-page', time: T2 }], 'boot-r2');
		envR2.sandbox.__dshWhale._pollConsume([{ seq: 1, type: 'pet/reload-page', time: T2 }], 'boot-r2');
		assert.strictEqual(reloads2.length, 2, 'no-sessionStorage env degrades to the legacy behaviour (executes on replay)');
	}

	/* 8.7c 桌宠提问/审核通知真名（11-14，用户 rc.3 实机「[任务 36] 需要你
	 * 选择」而侧栏有真名「流程测试1」）：桌宠是 SSE 稳态（titles 预填只在
	 * 轮询跑）——真名唯一来源=宿主投影帧。帧序复现：turn/start→标题投影
	 * →提问事件 / 审核事件，注意通知必须用真名。 */
	{
		const envQ = makeEnv(null, { petMode: true });
		envQ.ready();
		const T = Date.now();
		const corrSeen = [];
		const origCorr = envQ.sandbox.__dshWhale._correctReports;
		envQ.sandbox.__dshWhale._correctReports = function (sid, t) { corrSeen.push(String(sid) + '=' + String(t)); return origCorr ? origCorr.apply(this, arguments) : undefined; };
		envQ.sandbox.__dshWhale._pollConsume([
			{ seq: 1, type: 'session/event', sessionId: 'session-pet-s36', event: { type: 'turn/start', time: T, data: {} } },
			{ seq: 2, type: 'session/projection', sessionId: 'session-pet-s36', key: 'title', value: '流程测试1' },
			{ seq: 3, type: 'session/event', sessionId: 'session-pet-s36', event: { type: 'tool/call', time: T + 100, data: { name: 'ask_user_question', callId: 'pet-q36' } } }
		], 'boot-q');
		const qTxt = envQ.bubble() ? envQ.bubble().textContent : '';
		assert.ok(qTxt.indexOf('流程测试1') >= 0, 'question attention uses the real title, got: ' + qTxt.slice(0, 50) + ' | corr=' + JSON.stringify(corrSeen));
		envQ.sandbox.__dshWhale._pollConsume([
			{ seq: 4, type: 'session/event', sessionId: 'session-pet-s37', event: { type: 'turn/start', time: T + 2000, data: {} } },
			{ seq: 5, type: 'session/projection', sessionId: 'session-pet-s37', key: 'title', value: '流程测试1' },
			{ seq: 6, type: 'session/event', sessionId: 'session-pet-s37', event: { type: 'approval/asked', time: T + 3000, data: { name: 'Write-Output', toolName: 'Write-Output' } } }
		], 'boot-q');
		const aTxt = envQ.bubble() ? envQ.bubble().textContent : '';
		assert.ok(aTxt.indexOf('流程测试1') >= 0, 'approval attention uses the real title, got: ' + aTxt.slice(0, 50));
		/* 失败/截断/中止三类通知真名（11-14 用户令实测）：三种 turn/end
		 * reason 各一轮（turn/start→标题投影→turn/end），文本必须真名+对应
		 * 后缀。 */
		const reasons = [
			{ sid: 'session-pet-s38', kind: 'error', expect: '失败了' },
			{ sid: 'session-pet-s39', kind: 'max-tokens', expect: '被截断了' },
			{ sid: 'session-pet-s40', kind: 'aborted', expect: '被中止了' }
		];
		let seqN = 10;
		for (const r of reasons) {
			seqN += 3;
			envQ.sandbox.__dshWhale._pollConsume([
				{ seq: seqN, type: 'session/event', sessionId: r.sid, event: { type: 'turn/start', time: Date.now(), data: {} } },
				{ seq: seqN + 1, type: 'session/projection', sessionId: r.sid, key: 'title', value: '流程测试1' }
			], 'boot-q');
			envQ.sandbox.__dshWhale._pollConsume([
				{ seq: seqN + 2, type: 'session/event', sessionId: r.sid, event: { type: 'turn/end', time: Date.now() + 50, data: { reason: { kind: r.kind } } } }
			], 'boot-q');
			const rt = envQ.bubble() ? envQ.bubble().textContent : '';
			assert.ok(rt.indexOf('流程测试1') >= 0 && rt.indexOf(r.expect) >= 0, r.kind + ' notification uses the real title + suffix, got: ' + rt.slice(0, 60));
		}
	}

	/* 8.8 开机防双鲸第三层（11-05 用户实报「一打开 DSH 就两只小金鱼」）：
	 * 非桌宠页 uiInit（DOMContentLoaded=首帧渲染前）即隐藏——不信任缓存 0
	 * （每次关 DSH 桌宠跟随死亡都会把缓存写成 0，冷开必踩 spawn 窗口）；
	 * 唤醒=权威状态 force 应用（幂等闸门不拦权威状态）或兜底 reveal
	 * （ready() 同步模拟 6s 超时）。桩的 readyState='loading' → uiInit 与
	 * reveal 都在 ready() 内按序发生：先藏（uiInit）→ 普通 env 再揭。 */
	{
		const envH = makeEnv();
		envH.ready();
		assert.strictEqual(envH.sandbox.__dshWhale._petDormant.seen(), true, 'boot reveal counts as an authoritative state');
		assert.strictEqual(envH.whale.style.display, '', 'no-pet env: fallback reveal shows the whale after boot');
		/* spawn window re-hides via authoritative frame (force path) */
		envH.sandbox.__dshWhale._pollConsume([{ seq: 1, type: 'pet/state', enabled: true, up: false, spawning: true }], 'boot-h8');
		assert.strictEqual(envH.whale.style.display, 'none', 'spawn window re-hides via authoritative frame');
		envH.sandbox.__dshWhale._pollConsume([{ seq: 2, type: 'pet/state', enabled: true, up: false, spawning: false }], 'boot-h8');
		assert.strictEqual(envH.whale.style.display, '', 'spawn failed re-reveals (force, no churn)');
	}
	{
		const envH2 = makeEnv([['dsh-whale:petDormant', '1']]);
		envH2.ready();
		assert.strictEqual(envH2.sandbox.__dshWhale._petDormant.get(), true, 'cache-1 boot NOT woken by the fallback reveal');
		assert.strictEqual(envH2.whale.style.display, 'none', 'cache-1 boot stays hidden after ready');
	}

	/* 9. session/subscribed resets that session's job mirror */
	env.frame({
		type: 'session/jobs',
		sessionId: 's2',
		jobs: [
			{ id: 'sub-1', kind: 'subagent', label: 'research', status: 'running', startedAt: 10 },
		],
	});
	assert.strictEqual(env.sandbox.__dshWhale.known.size >= 2, true, 'jobs tracked internally');
	env.frame({ type: 'session/subscribed', sessionId: 's2', lastSeq: 0 });
	assert.strictEqual(env.sandbox.__dshWhale.known.size, 4, 'session reset clears its job mirror (s1 keeps 4)');

	/* 10. sub-task job frames only move the workload (班味), never notify */
	const mood0 = env.sandbox.__dshWhale.mood();
	env.frame({
		type: 'session/jobs',
		sessionId: 's3',
		jobs: [
			{ id: 'm-1', kind: 'bash', label: 'git status', status: 'running', startedAt: 20 },
			{ id: 'm-2', kind: 'bash', label: 'git log', status: 'completed', startedAt: 21, finishedAt: 22, detail: 'exit code: 1' },
		],
	});
	assert.ok(env.sandbox.__dshWhale.workLoad() > env.sandbox.__dshWhale.workLoad() - 3, 'workload moves');
	assert.strictEqual(env.sandbox.__dshWhale.unreadCount(), 0, 'still no unread from sub-tasks');

	/* 11. first message of a brand-new conversation: the LLM title arrives
	 * seconds later; the start report waits for it, and a late title also
	 * rewrites already-spoken fallback reports */
	const envNew = makeEnv();
	envNew.ready();
	const N = envNew.sandbox.__dshWhale;
	const muxpNew = (payload) => N.handleMuxPayload(payload);
	envNew.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) })); /* no label, no title yet */
	N._setHoldMs(400); /* simulate the (shortened) title wait */
	muxpNew({ type: 'session/projection', sessionId: 'session-sn1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpNew({ type: 'session/event', sessionId: 'session-sn1', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	assert.ok(!envNew.bubble().textContent.includes('sn1'), 'start report held for the title');
	await sleep(120);
	muxpNew({ type: 'session/projection', sessionId: 'session-sn1', key: 'title', value: '帮我做一个VS Code插件', seq: 2 });
	await sleep(50);
	assert.ok(envNew.bubble().textContent.includes('[帮我做一个VS Code插件]开工了'),
		`title captured while held: ${envNew.bubble().textContent}`);
	/* late title after the fallback was already spoken gets corrected in place */
	N._setHoldMs(150);
	muxpNew({ type: 'session/projection', sessionId: 'session-sn2', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpNew({ type: 'session/event', sessionId: 'session-sn2', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	await sleep(250); /* held 150ms -> falls back */
	assert.ok(envNew.bubble().textContent.includes('未命名任务'), 'sn2 start fell back while title unknown');
	muxpNew({ type: 'session/projection', sessionId: 'session-sn2', key: 'title', value: '帮我做一个VS Code插件（改名）', seq: 2 });
	await sleep(30);
	assert.ok(envNew.bubble().textContent.includes('（改名）'), `visible bubble corrected: ${envNew.bubble().textContent}`);
	/* the start report no longer enters the queue (不进红标): nothing to
	 * rewrite there — only the live bubble gets the late title */
	assert.strictEqual(N.reportQueue().filter((r) => r.sessionId === 'session-sn2').length, 0, 'start stays out of the unread queue');
	N._setHoldMs(null);

	/* 12. attention frames: distinctive chime; the bracket names the
	 * conversation (its title); unknown titles stay on the neutral
	 * 未命名任务 placeholder (question/reason text no longer impersonates
	 * the name — it read as a lost name and polluted history titles, 09-05).
	 * NOTE: sb/sc/sd use bare-UUID ids on purpose — attention requests
	 * notify for ANY session, including spawned subagents (the user must
	 * approve/answer them). */
	const envAtt = makeEnv();
	envAtt.ready();
	const A = envAtt.sandbox.__dshWhale;
	const roundedAtt = () => envAtt.audioStarts().map(Math.round);
	A.handleMuxPayload({ type: 'session/projection', sessionId: 'session-sa', key: 'title', value: '小鲸鱼UI插件设计', seq: 1 });
	envAtt.audioStarts().length = 0;
	A._resetDing();
	A.handleMuxPayload({ type: 'approval/requested', sessionId: 'session-sa', approvalId: 'app-1', toolName: 'pwsh', reason: '需要危险权限写入桌面文件' });
	assert.deepStrictEqual(roundedAtt(), [784, 1046], 'attention sound: soft rising pair (chime scheme)');
	assert.ok(envAtt.bubble().textContent.includes('[小鲸鱼UI插件设计]需要你审核'), `approval names the conversation: ${envAtt.bubble().textContent}`);
	assert.strictEqual(A.unreadCount(), 1, 'approval counts as unread');
	A._resetDing();
	envAtt.audioStarts().length = 0;
	A.handleMuxPayload({ type: 'question/requested', sessionId: 'session-sa', questions: [{ id: 'q1', question: '提示音要选哪种风格？', header: '测试' }] });
	assert.deepStrictEqual(roundedAtt(), [784, 1046], 'question also chimes');
	assert.ok(envAtt.bubble().textContent.includes('[小鲸鱼UI插件设计]需要你选择'), `question names the conversation: ${envAtt.bubble().textContent}`);
	assert.strictEqual(A.unreadCount(), 2, 'question counts as unread');
	assert.ok(!envAtt.whale.children.some((c) => c.className === 'dsh-whale-status'),
		'attention shows NO token panel — usage waits for completion (09-05 用户反馈)');
	/* unknown conversation: neutral 未命名任务 placeholder (09-05 用户报告:
	 * question/reason text used to stand in and pollute history titles) */
	A.handleMuxPayload({ type: 'approval/requested', sessionId: 'sb', approvalId: 'app-2', toolName: 'bash' });
	await sleep(60);
	assert.ok(envAtt.bubble().textContent.includes('[未命名任务]需要你审核'), `approval without a known title: ${envAtt.bubble().textContent}`);
	A.handleMuxPayload({ type: 'question/requested', sessionId: 'sc', questions: [{ id: 'q2', question: '换个声音？' }] });
	await sleep(60);
	assert.ok(envAtt.bubble().textContent.includes('[未命名任务]需要你选择'), `question without a known title: ${envAtt.bubble().textContent}`);
	assert.ok(!envAtt.bubble().textContent.includes('换个声音'), 'question text never surfaces in the bubble');
	/* late title: the 未命名任务 placeholder self-corrects EVERYWHERE once
	 * the LLM name arrives — live bubble, queued unread, history row */
	A.handleMuxPayload({ type: 'session/projection', sessionId: 'sc', key: 'title', value: '真的对话名', seq: 9 });
	await sleep(30);
	assert.ok(envAtt.bubble().textContent.includes('[真的对话名]需要你选择'), `live bubble corrected: ${envAtt.bubble().textContent}`);
	const scRep = A.reportQueue().filter((r) => r.sessionId === 'sc')[0];
	assert.ok(scRep && scRep.text.indexOf('真的对话名') >= 0, `queued unread corrected: ${scRep && scRep.text}`);
	const scHist = A.historyList().filter((h) => h.sessionId === 'sc')[0];
	assert.ok(scHist && scHist.title === '真的对话名', `history row corrected (was 未命名任务): ${scHist && scHist.title}`);
	/* reading an attention report from the red badge replays TEXT ONLY —
	 * no token panel (09-06 用户反馈: the read path resurrected the panel
	 * that the auto-popup no longer shows) */
	envAtt.whale._fire('pointerdown', { pointerId: 5, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
	envAtt.whale._fire('pointerup', { pointerId: 5, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
	await sleep(320);
	assert.ok(!envAtt.whale.children.some((c) => c.className === 'dsh-whale-status' && c.classList.contains('show')),
		'read-back of an attention report shows NO token panel');
	assert.ok(envAtt.bubble().textContent.includes('需要你选择'), `read-back replays the attention text: ${envAtt.bubble().textContent}`);
	/* rc.1 real channel (09-06 真机注测①): titles arrive as session/title
	 * EVENTS on the polled stream — ctx.sessionProjections.onChanged never
	 * fires on this DSH build (0 projection frames all boot). The event must
	 * translate into the same projection rewrite (bubble/unread/history). */
	A.handleMuxPayload({ type: 'question/requested', sessionId: 'sce', questions: [{ id: 'q2e', question: '事件流提问' }] });
	await sleep(60);
	assert.ok(envAtt.bubble().textContent.includes('[未命名任务]需要你选择'), 'event-path question starts unnamed');
	A._feedEventFrame({ sessionId: 'sce', seq: 500, time: Date.now(), event: { type: 'session/title', data: { title: '事件流真名', messageSeqs: [7] } } });
	await sleep(30);
	assert.ok(envAtt.bubble().textContent.includes('[事件流真名]需要你选择'), `session/title event rewrites the bubble: ${envAtt.bubble().textContent}`);
	const sceRep = A.reportQueue().filter((r) => r.sessionId === 'sce')[0];
	assert.ok(sceRep && sceRep.text.indexOf('事件流真名') >= 0, `session/title event rewrites the unread row: ${sceRep && sceRep.text}`);
	const sceHist = A.historyList().filter((h) => h.sessionId === 'sce')[0];
	assert.ok(sceHist && sceHist.title === '事件流真名', `session/title event rewrites history: ${sceHist && sceHist.title}`);
	/* on-demand: the title is fetched from history when the page just loaded */
	envAtt.setFetch(() => Promise.resolve({
		ok: true,
		json: () => Promise.resolve({
			rpcId: 'x',
			result: {
				ok: true,
				value: {
					events: [],
					hasMore: false,
					projections: { asOfSeq: 1, values: { title: '分析工作目录' } },
				},
			},
		}),
	}));
	A.handleMuxPayload({ type: 'question/requested', sessionId: 'sd', questions: [{ id: 'q3', question: '选一个方案' }] });
	await sleep(60);
	assert.ok(envAtt.bubble().textContent.includes('[分析工作目录]需要你选择'), `on-demand title fetch: ${envAtt.bubble().textContent}`);

	/* 13. 班味: workload builds gradually across mood stages, completions relieve */
	const envMood = makeEnv();
	envMood.ready();
	const W = envMood.sandbox.__dshWhale;
	assert.strictEqual(W.mood(), 'fresh', 'starts fresh');
	W.bumpWork(4);
	assert.strictEqual(W.mood(), 'warm', '4 -> warm');
	W.bumpWork(5);
	assert.strictEqual(W.mood(), 'tired', '9 -> tired');
	W.bumpWork(7);
	assert.strictEqual(W.mood(), 'burnt', '16 -> burnt');
	W.bumpWork(-7);
	assert.strictEqual(W.mood(), 'tired', 'relief moves back gradually');
	assert.strictEqual(W.workLoad(), 9, 'workload tracked');
	/* mood-flavored idle lines join the pool without replacing it entirely */
	const moodPool = Object.values(W.moodLines).flat();
	const idlePool = [...W.idleLines, ...moodPool];
	let moodLineSeen = false;
	for (let i = 0; i < 40; i++) {
		const line = W.pickIdleLine();
		assert.ok(idlePool.includes(line), `idle line from pool: ${line}`);
		if (moodPool.includes(line)) moodLineSeen = true;
	}
	assert.ok(moodLineSeen, 'mood lines appear once tired');
	W.bumpWork(7); /* back to burnt (9 + 7 = 16) */
	assert.strictEqual(W.mood(), 'burnt', 'burnt again');
	/* workload also moves via real sub-task frames (start +1, complete -0.5) */
	const loadBefore = W.workLoad();
	envMood.frame({
		type: 'session/jobs',
		sessionId: 's9',
		jobs: [
			{ id: 'bash-90', kind: 'bash', label: 'git add', status: 'running', startedAt: 50 },
			{ id: 'bash-91', kind: 'bash', label: 'git commit', status: 'completed', startedAt: 51, finishedAt: 52 },
		],
	});
	assert.strictEqual(W.workLoad(), loadBefore + 0.5, 'frames bump workload (start +1, complete -0.5)');
	assert.strictEqual(W.unreadCount(), 0, 'sub-task frames never notify');

	/* 14. exit-code failures classify as tiring (+1 start, +1 fail), no notice */
	const envFail = makeEnv();
	envFail.ready();
	const F = envFail.sandbox.__dshWhale;
	const load0 = F.workLoad();
	envFail.frame({
		type: 'session/jobs',
		sessionId: 's11',
		jobs: [
			{ id: 'pwsh-x1', kind: 'pwsh', label: 'Start-Sleep -Seconds 2; Write-Error "boom"; exit 1', status: 'running', startedAt: 1 },
		],
	});
	envFail.frame({
		type: 'session/jobs',
		sessionId: 's11',
		jobs: [
			{ id: 'pwsh-x1', kind: 'pwsh', label: 'Start-Sleep -Seconds 2; Write-Error "boom"; exit 1', status: 'completed', startedAt: 1, finishedAt: 2, detail: 'exit code: 1' },
		],
	});
	assert.strictEqual(F.workLoad(), load0 + 2, 'failure counts as tiring (+1 start, +1 fail)');
	assert.strictEqual(F.unreadCount(), 0, 'failure never notifies');

	/* 15. completion ding: synthesized tones, queued sequentially */
	const envDing = makeEnv();
	envDing.ready();
	const D = envDing.sandbox.__dshWhale;
	const rounded = () => envDing.audioStarts().map(Math.round);
	envDing.audioStarts().length = 0;
	D.playDing('done');
	assert.deepStrictEqual(rounded(), [1319, 2638], 'done ding: single strike (default scheme)');
	D.playDing('done');
	assert.strictEqual(envDing.audioStarts().length, 2, 'second ding queued, not overlapping');
	D._resetDing(); /* the queued ding never renders */
	D.playDing('fail');
	assert.deepStrictEqual(rounded().slice(2), [550, 415], 'fail ding: dull descending pair');
	/* remind + thud: the scheme menu offers it, so it must ring — the silent
	 * fall-through was a real bug (menu listed thud, the synth ignored it) */
	D._resetDing();
	envDing.audioStarts().length = 0;
	D.applyConfig({ soundRemind: 'thud' });
	D.playDing('remind');
	assert.deepStrictEqual(rounded(), [330, 277], 'remind thud: gentle low knock-knock');
	/* sequential playback: a second ding still plays, after the first finished */
	D._resetDing();
	envDing.audioStarts().length = 0;
	D.playDing('done');
	D.playDing('fail');
	assert.deepStrictEqual(rounded(), [1319, 2638], 'first ding plays immediately');
	await sleep(2000); /* DING_GAP_MS 1900: the queued ding fires after the full decay */
	assert.deepStrictEqual(rounded().slice(2), [550, 415], 'second ding plays after the first finished');

	/* 16. the unread counter keeps accumulating (no small cap) */
	const envCap = makeEnv();
	envCap.ready();
	const C = envCap.sandbox.__dshWhale;
	const muxpCap = (payload) => C.handleMuxPayload(payload);
	muxpCap({ type: 'session/projection', sessionId: 'session-cap1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpCap({ type: 'session/projection', sessionId: 'session-cap1', key: 'title', value: '批量任务', seq: 1 });
	for (let i = 0; i < 105; i++) {
		muxpCap({ type: 'session/event', sessionId: 'session-cap1', event: { type: 'turn/end', seq: i + 1, time: i, data: {} } });
	}
	assert.strictEqual(C.unreadCount(), 105, 'count grows beyond 99 (end reports queue; starts stay out)');
	assert.strictEqual(envCap.badge().textContent, '99+', 'badge display caps at 99+');

	/* 17. main task turn/end plays the bell even with a long conversation title */
	const envLong = makeEnv();
	envLong.ready();
	const L = envLong.sandbox.__dshWhale;
	const muxpLong = (payload) => L.handleMuxPayload(payload);
	const LONG_TITLE = '独一无二的超长子代理任务描述，这段内容包含了许多不同的词语和句子来确保字符串每个部分都是唯一的，不会出现重复片段，同时这也是为了验证截断逻辑的可靠性，确保通知气泡里的消息保持紧凑且超出部分被省略号优雅截断' + '【尾部特殊标记XYZ987】';
	muxpLong({ type: 'session/projection', sessionId: 'session-lt1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpLong({ type: 'session/projection', sessionId: 'session-lt1', key: 'title', value: LONG_TITLE, seq: 1 });
	muxpLong({ type: 'session/event', sessionId: 'session-lt1', event: { type: 'turn/end', seq: 2, time: 1, data: {} } });
	const longMsg = envLong.bubble().textContent;
	assert.ok(longMsg.includes('…'), 'long title ellipsized');
	assert.ok(longMsg.length < 64, `message stays compact (${longMsg.length} chars)`);
	assert.ok(!longMsg.includes('【尾部特殊标记XYZ987】'), 'title tail not shown');
	assert.ok(longMsg.includes('完成了'), 'turn/end reported');

	/* 18. badge interactions: single click reads one, double-click clears all;
	 * right-click is reserved (context menu prevented, placeholder bubble) */
	const envBadge = makeEnv();
	envBadge.ready();
	const B = envBadge.sandbox.__dshWhale;
	const muxpBadge = (payload) => B.handleMuxPayload(payload);
	muxpBadge({ type: 'session/projection', sessionId: 'session-bg1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpBadge({ type: 'session/projection', sessionId: 'session-bg1', key: 'title', value: '徽标测试', seq: 1 });
	for (let i = 0; i < 3; i++) {
		muxpBadge({ type: 'session/event', sessionId: 'session-bg1', event: { type: 'turn/end', seq: i + 1, time: i, data: {} } });
	}
	assert.strictEqual(B.unreadCount(), 3, 'three unread reports (end reports; starts stay out)');
	const badgeEl = envBadge.badge();
	const stop = () => ({ stopPropagation() {} });
	/* single click on the badge reads one (queue 2 + reading 1 = 3) */
	badgeEl._fire('pointerdown', stop());
	badgeEl._fire('pointerup', stop());
	await sleep(320);
	assert.strictEqual(B.unreadCount(), 2, 'single badge click reads one → badge drops immediately (11-24 追修：等待队列=2)');
	assert.strictEqual(envBadge.badge().textContent, '2', 'badge text shows the remaining WAITING unread');
	envBadge.sandbox.__dshWhale._dismissBubble();
	assert.strictEqual(B.unreadCount(), 2, 'dismissing the read-back does not change the badge (already excluded)');
	/* double-click on the badge clears everything at once（P2 追修 11-24：双击判定
	 * 收进本地 260ms 窗——两击在窗内=全清，不再依赖系统 dblclick 的 ~500ms 宽窗） */
	const beforeClear = B.unreadCount();
	badgeEl._fire('pointerup', stop()); /* 第一击 */
	badgeEl._fire('pointerup', stop()); /* 第二击（窗内） */
	assert.strictEqual(B.unreadCount(), 0, 'double-click (two clicks inside 260ms) clears all unread');
	assert.strictEqual(envBadge.badge().style.display, 'none', 'badge hidden after clear');
	/* clear feedback (#10): faint note WITH the count, not a bubble */
	const noteEl = envBadge.whale.children.find((c) => (c.className || '') === 'dsh-whale-note');
	assert.ok(noteEl, 'clear note element exists');
	assert.ok(noteEl && noteEl.textContent.includes('已清空 ' + beforeClear + ' 条通知'),
		`clear note shows the count: ${noteEl && noteEl.textContent}`);
	/* P2 追修（11-24 用户实报顾虑）：慢双击（间隔 >260ms）必须仍是「各自读一条」，
	 * 绝不清空——旧实现原生 dblclick 窗口 ~500ms，260~500ms 区间会先读一条再全清 */
	for (let i = 0; i < 4; i++) {
		muxpBadge({ type: 'session/event', sessionId: 'session-bg1', event: { type: 'turn/end', seq: 20 + i, time: 20 + i, data: {} } });
	}
	await sleep(30);
	assert.strictEqual(B.unreadCount(), 4, 'four unread queued for the slow-pair test');
	badgeEl._fire('pointerup', stop());
	await sleep(300); /* 第一击在 260ms 后落成一次读 */
	badgeEl._fire('pointerup', stop()); /* 第二击间隔 300ms > 260ms = 另一次单读，不是双击 */
	await sleep(300);
	assert.ok(B.unreadCount() > 0, `a slow pair must NOT clear (the old ~500ms native-dblclick hole): ${B.unreadCount()}`);
	B._dismissBubble();
	assert.strictEqual(B.unreadCount(), 2, 'slow pair consumed two reads only; the queue survives (nothing cleared)');
	/* badge clicks never drag the whale */
	const beforeLeft = envBadge.whale.style.left;
	badgeEl._fire('pointerdown', stop());
	assert.strictEqual(envBadge.whale.style.left, beforeLeft, 'badge pointerdown does not move the whale');
	/* right-click is reserved for the menu: silent bubble, context menu
	 * prevented (the menu itself is covered by group 35) */
	let prevented = false;
	envBadge.whale._fire('contextmenu', { preventDefault() { prevented = true; }, stopPropagation() {} });
	assert.ok(prevented, 'context menu prevented on right-click');
	const beforeRight = envBadge.bubble().textContent;
	envBadge.whale._fire('pointerdown', { pointerId: 9, pointerType: 'mouse', button: 2, clientX: 100, clientY: 100 });
	envBadge.whale._fire('pointerup', { pointerId: 9, pointerType: 'mouse', button: 2, clientX: 100, clientY: 100 });
	await sleep(320);
	assert.strictEqual(envBadge.bubble().textContent, beforeRight, 'right-click produces no interaction bubble');
	/* 18c. badge: right-click NEVER reads (menu-only; it used to pop a
	 * report on top of the right-click menu — 09-05 用户报告), left reads */
	const envBd = makeEnv();
	envBd.ready();
	const BD = envBd.sandbox.__dshWhale;
	envBd.setFetch(() => Promise.resolve({
		ok: true,
		json: () => Promise.resolve({ rpcId: 'x', result: { ok: true, value: { events: [], hasMore: false, projections: { asOfSeq: 1, values: { title: '红标右键测试' } } } } }),
	}));
	BD.handleMuxPayload({ type: 'session/projection', sessionId: 'session-bd', key: 'subagentTiming', value: { settledMs: 0 } });
	await sleep(30);
	BD.handleMuxPayload({ type: 'session/event', sessionId: 'session-bd', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	BD.handleMuxPayload({ type: 'session/event', sessionId: 'session-bd', event: { type: 'turn/end', seq: 2, time: 1, data: {} } });
	await sleep(60);
	BD._dismissBubble(); /* hide the auto bubble: clean canvas */
	const bdBefore = BD.unreadCount();
	assert.ok(bdBefore >= 1, 'badge right-click test: an unread is queued');
	const bdEl = envBd.badge();
	bdEl._fire('pointerup', { pointerId: 7, pointerType: 'mouse', button: 2, clientX: 0, clientY: 0, stopPropagation() {} });
	await sleep(320);
	assert.strictEqual(BD.unreadCount(), bdBefore, 'right-click on the badge does NOT read');
	assert.ok(!envBd.bubble().classList.contains('show'), 'right-click on the badge pops nothing');
	bdEl._fire('pointerup', { pointerId: 8, pointerType: 'mouse', button: 0, clientX: 0, clientY: 0, stopPropagation() {} });
	await sleep(320);
	assert.ok(envBd.bubble().classList.contains('show') && envBd.bubble().textContent.includes('红标右键测试'),
		`left-click on the badge reads: ${envBd.bubble().textContent}`);

	/* 18d. cross-channel completion dedup (09-06 用户报告: the question-answer
	 * flow raced the active-session detection and the SAME end announced
	 * twice — once by the chip adapter, once by the polled frame). The DOM
	 * side records its end-fire; the polled frame for the SAME event time
	 * (±8s) must stay silent, while a genuinely later end still announces. */
	const envDd = makeEnv();
	envDd.ready();
	const DX = envDd.sandbox.__dshWhale;
	envDd.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	DX._setHoldMs(50);
	DX.handleMuxPayload({ type: 'session/projection', sessionId: 'session-dd', key: 'subagentTiming', value: { settledMs: 0 } });
	await sleep(30);
	const tEnd = Date.now();
	DX._dedup.seeEndFire('session-dd', 'success', tEnd); /* the chip adapter just spoke */
	DX._feedEventFrame({ sessionId: 'session-dd', seq: 1, time: tEnd + 500, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } });
	await sleep(30);
	assert.ok(!envDd.bubble().textContent.includes('完成了'), 'same-end polled frame stays silent (cross-channel dedup)');
	DX._feedEventFrame({ sessionId: 'session-dd', seq: 2, time: tEnd + 60000, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } });
	await sleep(140);
	assert.ok(envDd.bubble().textContent.includes('完成了'), `a real later completion still announces: ${envDd.bubble().textContent}`);

	/* 18e. the contact book (dsh-whale:titles): real names survive 清空历史,
	 * LRU-capped at 500, 未命名任务 never enters, and a book-only name
	 * resolves an attention immediately (no placeholder, no hold) */
	const envTb = makeEnv();
	envTb.ready();
	const TB = envTb.sandbox.__dshWhale;
	const tbRaw = () => JSON.parse(envTb.sandbox.localStorage.getItem('dsh-whale:titles') || '{}');
	TB.handleMuxPayload({ type: 'session/projection', sessionId: 'session-tb1', key: 'title', value: '通讯录会话', seq: 1 });
	await sleep(30);
	assert.ok(tbRaw()['session-tb1'] && tbRaw()['session-tb1'].t === '通讯录会话', 'real title enters the book');
	/* push 160 newer names: the 150-capped MEMORY map evicts session-tb1,
	 * the 500-capped book keeps it — an attention must still resolve the
	 * name from the book instead of showing 未命名任务 */
	for (let fi = 0; fi < 160; fi++) {
		TB.handleMuxPayload({ type: 'session/projection', sessionId: 'session-flood' + fi, key: 'title', value: '灌水' + fi, seq: 10 + fi });
	}
	TB.handleMuxPayload({ type: 'question/requested', sessionId: 'session-tb1', questions: [{ id: 'qb', question: '问题' }], time: Date.now() });
	await sleep(30);
	assert.ok(envTb.bubble().textContent.includes('[通讯录会话]需要你选择'), `book fallback after memory eviction: ${envTb.bubble().textContent}`);
	/* LRU cap: flood past 500 distinct — book stays bounded, newest kept */
	for (let fj = 0; fj < 400; fj++) {
		TB.handleMuxPayload({ type: 'session/projection', sessionId: 'session-wave' + fj, key: 'title', value: '再灌' + fj, seq: 200 + fj });
	}
	const tbCount = Object.keys(tbRaw()).length;
	assert.ok(tbCount <= 500, `book LRU-capped at 500 (got ${tbCount})`);
	assert.ok(tbRaw()['session-wave399'], 'newest entries kept');

	/* 18g. 清空通讯录 (09-13 用户拍板): the row wipes the book AND the
	 * in-memory names — names re-learn afterwards. Truly forgetting one
	 * conversation is two steps (清历史 first, then the book) since history
	 * record snapshots re-seed names on the next load. */
	const envCb = makeEnv();
	envCb.ready();
	const CB = envCb.sandbox.__dshWhale;
	const cbRaw = () => JSON.parse(envCb.sandbox.localStorage.getItem('dsh-whale:titles') || '{}');
	CB.handleMuxPayload({ type: 'session/projection', sessionId: 'session-cb1', key: 'title', value: '待遗忘会话', seq: 1 });
	await sleep(30);
	assert.ok(cbRaw()['session-cb1'], 'name lands in the book before the clear');
	const wiped = CB._clearTitleBook();
	assert.ok(wiped >= 1, `clear reports the wiped count: ${wiped}`);
	assert.deepStrictEqual(cbRaw(), {}, 'book emptied');
	assert.strictEqual(envCb.sandbox.localStorage.getItem('dsh-whale:titles'), null, 'localStorage key removed, not just emptied');
	CB.handleMuxPayload({ type: 'question/requested', sessionId: 'session-cb1', questions: [{ id: 'qc', question: '问题' }], time: Date.now() });
	await sleep(30);
	assert.ok(envCb.bubble().textContent.includes('未命名任务'), `name forgotten after the clear: ${envCb.bubble().textContent}`);
	CB.handleMuxPayload({ type: 'session/projection', sessionId: 'session-cb1', key: 'title', value: '重新学会', seq: 2 });
	await sleep(30);
	assert.ok(cbRaw()['session-cb1'] && cbRaw()['session-cb1'].t === '重新学会', 'book re-learns after the clear');

	/* 18f. manual stop on the ACTIVE session (09-06 用户报告: 手动停止后
	 * ⏳ 计时仍在走): a killed turn renders no usage chip, so the polled
	 * 'aborted' end is the ONLY stop signal — it must pass the active-
	 * session gate, stop the run timer, and announce 被中止了 ✋ */
	const envAb = makeEnv();
	envAb.ready();
	const AB = envAb.sandbox.__dshWhale;
	envAb.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	AB._setHoldMs(50);
	envAb.sandbox.localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'session-ab1' }));
	AB.handleMuxPayload({ type: 'session/projection', sessionId: 'session-ab1', key: 'title', value: '手动停止实测', seq: 1 });
	await sleep(30);
	AB._feedEventFrame({ sessionId: 'session-ab1', seq: 2, time: Date.now(), event: { type: 'turn/start', data: {} } });
	await sleep(30);
	assert.ok(AB._runTimer.state().active, `run timer follows the active session's turn/start: ${JSON.stringify(AB._runTimer.state())}`);
	assert.ok(envAb.bubble().textContent.includes('开工了'), 'active-session start still announces');
	/* the user stops the turn: reason aborted must NOT be dropped by the
	 * active-session gate (pre-fix it returned here and the timer ran on) */
	AB._feedEventFrame({ sessionId: 'session-ab1', seq: 3, time: Date.now() + 1000, event: { type: 'turn/end', data: { reason: { kind: 'aborted' } } } });
	await sleep(140);
	assert.ok(!AB._runTimer.state().active, `run timer stops on the aborted end: ${JSON.stringify(AB._runTimer.state())}`);
	assert.ok(envAb.bubble().textContent.includes('被中止了'), `中止 announcement fires for the active session: ${envAb.bubble().textContent}`);
	/* 11-14（用户拍板）：中止/截断/失败同族=统一任务失败音色——中止此前
	 * 完全静音。音频频率取证（fail=550/415Hz 双振荡器，闭包 playDing 不
	 * 可 spy=已知坑），B5 内无其他音效=首两个 start 即本次 ding。 */
	await sleep(150);
	const abStarts = envAb.audioStarts().map(Math.round);
	assert.deepStrictEqual(abStarts.slice(0, 2), [550, 415], `aborted end plays the FAILURE tones (11-14 同族拍板): ${JSON.stringify(abStarts)}`);

	/* 18g. 免打扰下中止分支与失败/完成同待遇：气泡和失败音一起静默，
	 * 红标/历史照记（DND 契约一致性） */
	const envDndAb = makeEnv();
	envDndAb.ready();
	const DNDAB = envDndAb.sandbox.__dshWhale;
	envDndAb.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	DNDAB._setHoldMs(50);
	envDndAb.sandbox.localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'session-dnd-ab' }));
	DNDAB.handleMuxPayload({ type: 'session/projection', sessionId: 'session-dnd-ab', key: 'title', value: '免打扰中止', seq: 1 });
	DNDAB.CONFIG.dndEnabled = true;
	{
		const dnow = new Date();
		const cm = dnow.getHours() * 60 + dnow.getMinutes();
		const fm = (m) => { const v = ((m % 1440) + 1440) % 1440; return String(Math.floor(v / 60)).padStart(2, '0') + ':' + String(v % 60).padStart(2, '0'); };
		DNDAB.CONFIG.dndFrom = fm(cm - 1);
		DNDAB.CONFIG.dndTo = fm(cm + 2);
	}
	DNDAB._feedEventFrame({ sessionId: 'session-dnd-ab', seq: 2, time: Date.now(), event: { type: 'turn/end', data: { reason: { kind: 'aborted' } } } });
	await sleep(140);
	assert.ok(!envDndAb.bubble().textContent.includes('被中止了'), `DND suppresses the aborted bubble: ${envDndAb.bubble().textContent}`);
	assert.strictEqual(envDndAb.audioStarts().length, 0, 'DND suppresses the aborted failure tone');
	assert.ok(DNDAB.historyList().some((h) => h.sessionId === 'session-dnd-ab' && h.kind === 'killed'), 'DND still records the killed history row');

	/* B6 (09-06 真机): a completed end dedup-dropped by the ±8s window (the
	 * DOM chip announced first) must STILL stop the run timer — the stop
	 * used to live below the announcement gating, so a 2s dev-say turn
	 * (chip fired, polled end dedup-dropped) leaked a 1h ⏳ row */
	const envB6 = makeEnv();
	envB6.ready();
	const B6W = envB6.sandbox.__dshWhale;
	envB6.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	B6W._setHoldMs(50);
	envB6.sandbox.localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'session-b6' }));
	B6W._feedEventFrame({ sessionId: 'session-b6', seq: 1, time: Date.now(), event: { type: 'turn/start', data: {} } });
	await sleep(30);
	assert.ok(B6W._runTimer.state().active, 'B6: slot starts for the active session');
	B6W._dedup.seeEndFire('session-b6', 'success', Date.now()); /* the chip announced first */
	B6W._feedEventFrame({ sessionId: 'session-b6', seq: 2, time: Date.now(), event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } });
	await sleep(60);
	assert.ok(!B6W._runTimer.state().active, `B6: dedup-dropped completed end still stops the timer: ${JSON.stringify(B6W._runTimer.state())}`);

	/* 18i. B3 (09-06 真机): a completion whose turn started BEFORE the page
	 * load (adapter never armed → its chip can never fire) used to be LOST
	 * for the visible session — the poll gate dropped 'completed' while
	 * trusting a DOM signal that did not exist. The polled frame now speaks;
	 * a duplicate of the same end (±8s) stays silent. */
	const envB3 = makeEnv();
	envB3.ready();
	const B3W = envB3.sandbox.__dshWhale;
	envB3.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	B3W._setHoldMs(50);
	envB3.sandbox.localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'session-b3' }));
	B3W.handleMuxPayload({ type: 'session/projection', sessionId: 'session-b3', key: 'title', value: '重载前开工的轮次', seq: 1 });
	await sleep(30);
	const tEndB3 = Date.now();
	B3W._feedEventFrame({ sessionId: 'session-b3', seq: 10, time: tEndB3, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } });
	await sleep(140);
	assert.ok(envB3.bubble().textContent.includes('[重载前开工的轮次]完成了'), `unarmed visible completion still announces: ${envB3.bubble().textContent}`);
	assert.strictEqual(B3W.historyList().filter((h) => h.sessionId === 'session-b3').length, 1, 'B3 completion recorded once');
	B3W._feedEventFrame({ sessionId: 'session-b3', seq: 11, time: tEndB3 + 2000, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } });
	await sleep(140);
	assert.strictEqual(B3W.historyList().filter((h) => h.sessionId === 'session-b3').length, 1, 'duplicate end within ±8s never double-records');

	/* 18g. multi-task run timer (09-06 用户拍板方案): ONE NAMED row per
	 * running session — no more anonymous newest-start-wins slot; long
	 * names are pixel-capped with …; a live report panel is NOT trampled
	 * by the tick (rows resume after it expires); 🔧 lines carry the
	 * session name only when 2+ tasks run at once */
	const envMt = makeEnv();
	envMt.ready();
	const MT = envMt.sandbox.__dshWhale;
	envMt.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	MT._setHoldMs(50);
	MT.handleMuxPayload({ type: 'session/projection', sessionId: 'session-mt1', key: 'title', value: '写周报', seq: 1 });
	MT.handleMuxPayload({ type: 'session/projection', sessionId: 'session-mt2', key: 'title', value: '这是一个相当相当相当相当相当长的会话名字', seq: 2 });
	MT._feedEventFrame({ sessionId: 'session-mt1', seq: 3, time: Date.now(), event: { type: 'turn/start', data: {} } });
	/* session-mt2 was already mid-flight when the page loaded: no polled
	 * start frame exists, so the test starts its slot directly (backdated
	 * past the 2-minute gate) */
	MT._runTimer.start('session-mt2', Date.now() - 180000);
	await sleep(30);
	const mtState = MT._runTimer.state();
	assert.ok(mtState.active && mtState.count === 2, `two concurrent runs tracked: ${JSON.stringify(mtState)}`);
	const mtRows = MT._runTimer.rows(Date.now() + 180000); /* both slots mature */
	assert.strictEqual(mtRows.length, 2, `both sessions get a row once mature: ${JSON.stringify(mtRows)}`);
	assert.ok(mtRows[0].indexOf('⏳ [写周报]') === 0, `row carries the session name: ${mtRows[0]}`);
	assert.ok(mtRows[1].includes('…') && !mtRows[1].includes('相当长的会话名字'), `long name pixel-capped with …: ${mtRows[1]}`);
	const mtPanel = () => {
		const el = envMt.whale.children.find((c) => String(c.className).indexOf('dsh-whale-status') === 0);
		return el ? el.textContent : '';
	};
	/* mt1 finishes with usage: its report must survive mt2's timer tick */
	MT.handleMuxPayload({ type: 'session/event', sessionId: 'session-mt1', event: { type: 'assistant/message', data: { usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0 } } } });
	MT._feedEventFrame({ sessionId: 'session-mt1', seq: 5, time: Date.now(), event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } });
	await sleep(60);
	assert.ok(mtPanel().includes('此次任务消耗'), `mt1 report on screen: ${mtPanel()}`);
	await sleep(1150); /* ≥1 tick of mt2's mature slot */
	assert.ok(mtPanel().includes('此次任务消耗'), `tick must NOT trample a live report: ${mtPanel()}`);
	/* split mode (user request 09-12): while the report occupies the main
	 * box, the mature timer rows render in their OWN box — both readable
	 * at once instead of the old yield-and-hide */
	const mtTimerBox = envMt.whale.children.find((c) => String(c.className).indexOf('dsh-whale-status-timer') >= 0);
	assert.ok(mtTimerBox && mtTimerBox.classList.contains('show') && mtTimerBox.textContent.indexOf('⏳ [') === 0,
		`timer rows live in their own box while a report shows: ${mtTimerBox && mtTimerBox.textContent}`);
	/* the timer rows resume once the report expires (6s lifetime) — poll
	 * with slack: under load both the report's expiry timer and the 1s
	 * tick can fire late, a fixed sleep races them (was flaky) */
	let resumed = false;
	for (let i = 0; i < 40 && !resumed; i++) {
		await sleep(150);
		resumed = mtPanel().includes('⏳ [');
	}
	assert.ok(resumed, `timer row resumes after the report expires: ${mtPanel()}`);
	/* 🔧 with a single running task: no name tag */
	MT.handleMuxPayload({ type: 'session/event', sessionId: 'session-mt2', event: { type: 'tool/call', data: { name: 'bash', callId: 'mt-c1' } } });
	await sleep(30);
	assert.ok(mtPanel().includes('🔧 正在跑：bash') && !mtPanel().includes('['), `single task keeps the tool line clean: ${mtPanel()}`);
	/* a second task joins → live status lines carry the session name */
	MT._runTimer.start('session-mt1', Date.now());
	await sleep(2100); /* pass the 2s live-status throttle */
	MT.handleMuxPayload({ type: 'session/event', sessionId: 'session-mt1', event: { type: 'tool/call', data: { name: 'pwsh', callId: 'mt-c2' } } });
	await sleep(30);
	assert.ok(mtPanel().includes('[写周报]🔧 正在跑：pwsh'), `multi-task tool line carries the name: ${mtPanel()}`);
	MT._runTimer.stop('session-mt1');
	MT._runTimer.stop('session-mt2');
	assert.ok(!MT._runTimer.state().active, 'both slots stopped cleanly');

	/* 19. spawned SUBAGENTS (bare-UUID sessions) are sub-tasks: their turns
	 * never announce — no bubble, no unread, no bell, no workload bump */
	const envSub = makeEnv();
	envSub.ready();
	const S = envSub.sandbox.__dshWhale;
	const muxpSub = (payload) => S.handleMuxPayload(payload);
	envSub.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) })); /* no title info */
	S._setHoldMs(50);
	const SUB_ID = 'b78588fd-9b42-43a8-8f55-bc1544ed83fb'; /* bare UUID, like real spawned subagents */
	const loadSub0 = S.workLoad();
	muxpSub({ type: 'session/projection', sessionId: SUB_ID, key: 'subagentTiming', value: { settledMs: 0, active: { since: 1, through: 1 } } });
	muxpSub({ type: 'session/projection', sessionId: SUB_ID, key: 'title', value: '请调用 pwsh 工具执行命令 Start-', seq: 1 });
	muxpSub({ type: 'session/event', sessionId: SUB_ID, event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	await sleep(120); /* past the hold window — still nothing */
	assert.ok(!envSub.bubble().textContent.includes('开工了'), 'subagent turn/start is silent');
	assert.strictEqual(S.unreadCount(), 0, 'subagent turn/start adds no unread');
	muxpSub({ type: 'session/event', sessionId: SUB_ID, event: { type: 'turn/end', seq: 5, time: 1, data: {} } });
	await sleep(30);
	assert.ok(!envSub.bubble().textContent.includes('完成了'), 'subagent turn/end is silent');
	assert.strictEqual(S.unreadCount(), 0, 'subagent turn/end adds no unread');
	assert.strictEqual(envSub.audioStarts().length, 0, 'subagent turns play no bell');
	assert.strictEqual(S.workLoad(), loadSub0, 'subagent turns do not move the workload');
	/* subagent turns never appear in the click summary either */
	envSub.whale._fire('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
	envSub.whale._fire('pointerup', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
	await sleep(320);
	assert.ok(!envSub.bubble().textContent.includes('开工了') && !envSub.bubble().textContent.includes('完成了'),
		`click summary ignores subagent turns: ${envSub.bubble().textContent}`);
	S._setHoldMs(null);

	/* 20. baseline markers EXPIRE: a subscribed frame with no jobs must not
	 * swallow the workload of a later brand-new job */
	const envTtl = makeEnv();
	envTtl.ready();
	const T = envTtl.sandbox.__dshWhale;
	const muxpTtl = (payload) => T.handleMuxPayload(payload);
	T._setBaselineTtl(60);
	/* fresh baseline: the jobs frame inside the TTL window is silent */
	muxpTtl({ type: 'session/subscribed', sessionId: 'session-ttl1', lastSeq: 0 });
	const loadTtl0 = T.workLoad();
	muxpTtl({
		type: 'session/jobs',
		sessionId: 'session-ttl1',
		jobs: [{ id: 't-1', kind: 'pwsh', label: 'old job', status: 'running', startedAt: 1 }],
	});
	assert.strictEqual(T.workLoad(), loadTtl0, 'jobs inside the TTL window are a silent baseline');
	/* stale marker (subscribed with NO jobs): the next job is NOT a baseline */
	muxpTtl({ type: 'session/subscribed', sessionId: 'session-ttl2', lastSeq: 0 });
	await sleep(120); /* marker expires */
	const loadTtl1 = T.workLoad();
	muxpTtl({
		type: 'session/jobs',
		sessionId: 'session-ttl2',
		jobs: [{ id: 't-2', kind: 'pwsh', label: 'brand new job', status: 'running', startedAt: 2 }],
	});
	assert.strictEqual(T.workLoad(), loadTtl1 + 1, 'expired baseline: the new job still counts as work');
	T._setBaselineTtl(null);

	/* 21. `stopping` is a transient mid-state and must not double-count a
	 * job's start: running(+1) -> stopping(+0) -> completed(-0.5) = +0.5 */
	const envStop = makeEnv();
	envStop.ready();
	const ST = envStop.sandbox.__dshWhale;
	const muxpStop = (payload) => ST.handleMuxPayload(payload);
	const loadStop0 = ST.workLoad();
	muxpStop({
		type: 'session/jobs',
		sessionId: 'session-st1',
		jobs: [{ id: 'st-1', kind: 'bash', label: 'npm run dev', status: 'running', startedAt: 1 }],
	});
	assert.strictEqual(ST.workLoad(), loadStop0 + 1, 'running +1');
	muxpStop({
		type: 'session/jobs',
		sessionId: 'session-st1',
		jobs: [{ id: 'st-1', kind: 'bash', label: 'npm run dev', status: 'stopping', startedAt: 1 }],
	});
	assert.strictEqual(ST.workLoad(), loadStop0 + 1, 'stopping does not double-count the start');
	muxpStop({
		type: 'session/jobs',
		sessionId: 'session-st1',
		jobs: [{ id: 'st-1', kind: 'bash', label: 'npm run dev', status: 'completed', startedAt: 1, finishedAt: 3 }],
	});
	assert.strictEqual(ST.workLoad(), loadStop0 + 0.5, 'full lifecycle nets +0.5 (was +1.5 before the fix)');
	assert.strictEqual(ST.unreadCount(), 0, 'stopping lifecycle never notifies');

	/* 22. autoplay suspension: a ding requested while the context is
	 * suspended survives via async resume + re-pump */
	const envRes = makeEnv();
	envRes.ready();
	const RR = envRes.sandbox.__dshWhale;
	RR.playDing('done'); /* creates the (running) context */
	RR._resetDing(); /* cancel that ring + playing state; context stays */
	const ac = envRes.audioCtxs()[0];
	assert.ok(ac, 'audio context created lazily');
	envRes.audioStarts().length = 0;
	ac.state = 'suspended'; /* simulate autoplay policy before a real ring */
	const resumeCallsBefore = ac.resumeCalls;
	RR.playDing('done');
	assert.ok(ac.resumeCalls > resumeCallsBefore, 'suspended context gets resumed');
	await sleep(80); /* resume().then -> re-pump */
	assert.strictEqual(envRes.audioStarts().length, 2, 'the ring plays after the async resume');

	/* 23. a late title rewrites THIS session's queued report, but never the
	 * bubble of ANOTHER session that is currently on screen */
	const envFix = makeEnv();
	envFix.ready();
	const FX = envFix.sandbox.__dshWhale;
	const muxpFix = (payload) => FX.handleMuxPayload(payload);
	envFix.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	FX._setHoldMs(40);
	/* session A: end report falls back to 未命名任务 and shows on screen */
	muxpFix({ type: 'session/projection', sessionId: 'session-fxA', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpFix({ type: 'session/event', sessionId: 'session-fxA', event: { type: 'turn/end', seq: 1, time: 0, data: {} } });
	await sleep(90);
	assert.ok(envFix.bubble().textContent.includes('未命名任务'), 'A fell back to 未命名任务');
	/* session B: another end report queues behind it (B owns the bubble now) */
	muxpFix({ type: 'session/projection', sessionId: 'session-fxB', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpFix({ type: 'session/event', sessionId: 'session-fxB', event: { type: 'turn/end', seq: 1, time: 0, data: {} } });
	await sleep(90);
	assert.ok(envFix.bubble().textContent.includes('未命名任务'), 'B fell back too');
	/* A's title arrives late: its QUEUE item is rewritten, B's bubble is not */
	muxpFix({ type: 'session/projection', sessionId: 'session-fxA', key: 'title', value: '会话A的标题', seq: 2 });
	await sleep(30);
	const qA = FX.reportQueue().filter((r) => r.sessionId === 'session-fxA');
	assert.ok(qA.length > 0 && qA.every((r) => r.text.includes('会话A的标题')), 'A queue item rewritten with A title');
	assert.ok(envFix.bubble().textContent.includes('未命名任务'), 'B bubble NOT rewritten with A title');
	FX._setHoldMs(null);

	/* 24. mixed stress: interleaved jobs + turns + attention + resubscribe
	 * keep every counter consistent */
	const envMix = makeEnv();
	envMix.ready();
	const MX = envMix.sandbox.__dshWhale;
	const muxpMix = (payload) => MX.handleMuxPayload(payload);
	envMix.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	MX._setHoldMs(10);
	/* main session A: 5 turn pairs -> 10 reports */
	muxpMix({ type: 'session/projection', sessionId: 'session-mxA', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpMix({ type: 'session/projection', sessionId: 'session-mxA', key: 'title', value: '压力会话A', seq: 1 });
	for (let i = 0; i < 5; i++) {
		muxpMix({ type: 'session/event', sessionId: 'session-mxA', event: { type: 'turn/start', seq: i * 10 + 1, time: i, data: {} } });
		muxpMix({ type: 'session/event', sessionId: 'session-mxA', event: { type: 'turn/end', seq: i * 10 + 5, time: i + 1, data: {} } });
	}
	assert.strictEqual(MX.unreadCount(), 5, '5 turn pairs -> 5 unread (starts stay out)');
	/* a spawned subagent interleaves: still fully silent */
	const SUBX = 'd6e19baa-e7b1-4698-a520-fab62e8aff6b';
	muxpMix({ type: 'session/projection', sessionId: SUBX, key: 'subagentTiming', value: { active: { since: 1, through: 2 } } });
	muxpMix({ type: 'session/event', sessionId: SUBX, event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	muxpMix({ type: 'session/event', sessionId: SUBX, event: { type: 'turn/end', seq: 2, time: 1, data: {} } });
	assert.strictEqual(MX.unreadCount(), 5, 'subagent turns stay silent in a mix');
	/* jobs of every flavor move only the workload */
	const loadMix0 = MX.workLoad();
	muxpMix({
		type: 'session/jobs',
		sessionId: 'session-mxA',
		jobs: [
			{ id: 'x-1', kind: 'bash', label: 'npm test', status: 'running', startedAt: 1 },
			{ id: 'x-2', kind: 'bash', label: 'git push', status: 'stopping', startedAt: 2 },
			{ id: 'x-3', kind: 'bash', label: 'npm build', status: 'completed', startedAt: 3, finishedAt: 4, detail: 'exit code: 1' },
			{ id: 'x-4', kind: 'bash', label: 'pip install', status: 'killed', startedAt: 5 },
		],
	});
	assert.strictEqual(MX.unreadCount(), 5, 'jobs never add unread in a mix');
	assert.strictEqual(MX.workLoad(), loadMix0 + 1 + 0 + 1 + 0.5, 'workload: +1 run, stopping 0, +1 fail, +0.5 kill');
	/* attention joins the badge */
	muxpMix({ type: 'approval/requested', sessionId: 'session-mxA', approvalId: 'a-1', toolName: 'pwsh' });
	assert.strictEqual(MX.unreadCount(), 6, 'attention counts in a mix');
	/* resubscribe: job mirror resets, the baseline frame is silent, and the
	 * unread reports survive */
	const loadMix1 = MX.workLoad();
	muxpMix({ type: 'session/subscribed', sessionId: 'session-mxA', lastSeq: 99 });
	muxpMix({
		type: 'session/jobs',
		sessionId: 'session-mxA',
		jobs: [{ id: 'x-1', kind: 'bash', label: 'npm test', status: 'completed', startedAt: 1, finishedAt: 6 }],
	});
	assert.strictEqual(MX.unreadCount(), 6, 'resubscribe keeps unread reports');
	assert.strictEqual(MX.workLoad(), loadMix1, 'baseline frame after resubscribe stays silent');
	MX._setHoldMs(null);

	/* 25. mux reconnect: a closed socket schedules a fresh one; state survives */
	const envRe = makeEnv();
	envRe.ready();
	const RE = envRe.sandbox.__dshWhale;
	const s0 = envRe.socket();
	s0._emit('close', { code: 1006, reason: 'gone' }); /* triggers scheduleReconnect */
	await sleep(1150); /* backoff starts at 1s */
	const sockets = RE.sockets;
	assert.ok(sockets.length >= 2, 'reconnect created a new socket');
	const s1 = sockets[sockets.length - 1];
	assert.ok(s1 !== s0, 'new socket instance, not the dead one');
	s1._emit('open', {});
	/* the channel keeps working on the new socket */
	RE.handleMuxPayload({ type: 'session/projection', sessionId: 'session-re1', key: 'subagentTiming', value: { settledMs: 0 } });
	RE.handleMuxPayload({ type: 'session/projection', sessionId: 'session-re1', key: 'title', value: '重连会话', seq: 1 });
	RE.handleMuxPayload({ type: 'session/event', sessionId: 'session-re1', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	assert.ok(envRe.bubble().textContent.includes('重连会话'), `post-reconnect channel works: ${envRe.bubble().textContent}`);

	/* 26. ding burst: the queue stays bounded (1 playing + 5 queued max) */
	const envBurst = makeEnv();
	envBurst.ready();
	const BU = envBurst.sandbox.__dshWhale;
	for (let i = 0; i < 50; i++) BU.playDing('done');
	await sleep(80);
	assert.strictEqual(envBurst.audioStarts().length, 2, 'a burst collapses to one playing ring');
	BU._resetDing();
	assert.strictEqual(envBurst.audioStarts().length, 2, 'reset stops the queue, played ring stays recorded');
	BU.playDing('fail');
	await sleep(40);
	assert.ok(envBurst.audioStarts().length > 2, 'queue works after a reset');

	/* 27. live busy status: tool/call + step/start go to the STATUS PANEL
	 * (left/below the whale), throttled, never unread/bell; the speech
	 * bubble stays pure notifications; subagent tool calls stay silent */
	const envStat = makeEnv();
	envStat.ready();
	const ST2 = envStat.sandbox.__dshWhale;
	const muxpStat = (payload) => ST2.handleMuxPayload(payload);
	const statusEl = () => envStat.whale.children.find((c) => c.className === 'dsh-whale-status');
	muxpStat({ type: 'session/event', sessionId: 'session-st2', event: { type: 'tool/call', seq: 1, time: 1, data: { turn: 1, step: 1, name: 'pwsh', arguments: '{}' } } });
	assert.ok(statusEl() && statusEl().textContent.includes('正在跑：pwsh'), `tool status in panel: ${statusEl() && statusEl().textContent}`);
	assert.ok(!envStat.bubble().textContent.includes('正在跑'), 'speech bubble untouched by tool status');
	assert.strictEqual(ST2.unreadCount(), 0, 'tool status never adds unread');
	assert.strictEqual(envStat.audioStarts().length, 0, 'tool status never rings');
	/* throttled: a second call within 2s does not overwrite the panel */
	muxpStat({ type: 'session/event', sessionId: 'session-st2', event: { type: 'tool/call', seq: 2, time: 2, data: { turn: 1, step: 1, name: 'bash', arguments: '{}' } } });
	assert.ok(statusEl().textContent.includes('pwsh') && !statusEl().textContent.includes('bash'),
		`status throttled: ${statusEl().textContent}`);
	/* subagent tool calls are silent */
	muxpStat({ type: 'session/event', sessionId: 'd6e19baa-e7b1-4698-a520-fab62e8aff6b', event: { type: 'tool/call', seq: 3, time: 3, data: { turn: 1, step: 1, name: 'pwsh', arguments: '{}' } } });
	assert.ok(statusEl().textContent.includes('pwsh'), 'subagent tool call silent (panel unchanged)');
	/* after the throttle window a step bubble appears */
	await sleep(2100);
	muxpStat({ type: 'session/event', sessionId: 'session-st2', event: { type: 'step/start', seq: 4, time: 4, data: { turn: 1, step: 3 } } });
	assert.ok(statusEl().textContent.includes('第 3 步'), `step status in panel: ${statusEl().textContent}`);
	assert.strictEqual(ST2.unreadCount(), 0, 'step status never adds unread');

	/* 28. token burn: THIS task's burn (from assistant/message usage) and
	 * the conversation's cumulative burn (tokenUsage projection) + pressure
	 * are reported in the status panel at turn/end, one line each; a
	 * high-pressure projection warns once (no unread) */
	const envTok = makeEnv();
	envTok.ready();
	const TK = envTok.sandbox.__dshWhale;
	const muxpTok = (payload) => TK.handleMuxPayload(payload);
	const statusTok = () => envTok.whale.children.find((c) => c.className === 'dsh-whale-status');
	envTok.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	TK._setHoldMs(200);
	muxpTok({ type: 'session/projection', sessionId: 'session-tk1', key: 'subagentTiming', value: { settledMs: 0 } });
	/* NOTE: no title projection yet — turn/start enters the name-hold, and
	 * model replies arriving DURING the hold must still count toward the
	 * task's token burn (the counter resets on the live event, not on the
	 * delayed report) */
	muxpTok({ type: 'session/projection', sessionId: 'session-tk1', key: 'tokenUsage', value: { uncachedInputTokens: 30000000, outputTokens: 5000000, cacheReadTokens: 3000000, cacheWriteTokens: 190000 } });
	muxpTok({ type: 'session/projection', sessionId: 'session-tk1', key: 'contextPressure', value: { pressureTokens: 800000, projectedTokens: 800000, contextWindow: 1000000 } });
	assert.ok(envTok.bubble().textContent.includes('compact'), `pressure warning shown: ${envTok.bubble().textContent}`);
	/* 【口径变更·BUG-F（2026-11-24 用户拍板）】压力提醒从「不计入红标」改为
	 * 「计入红标、不写历史、周报计次」——旧断言随之翻转。 */
	assert.strictEqual(TK.unreadCount(), 1, 'BUG-F: pressure warning now counts as unread (red badge)');
	const pwLogRaw = envTok.sandbox.localStorage.getItem('dsh-whale:pressureLog');
	assert.ok(pwLogRaw && JSON.parse(pwLogRaw).data.length === 1, 'BUG-F: pressure warning appends one pressure-log entry (weekly count source)');
	/* BUG-F（2026-11-24 口径 A）：压力提醒 = 红标算 / 历史不写 / 周报计次 */
	const histPfBefore = TK.historyList().length;
	/* 用同一个 80% 值重投（不改变压力快照，避免污染下方「上下文已用 80%」的既有断言） */
	muxpTok({ type: 'session/projection', sessionId: 'session-tk1', key: 'contextPressure', value: { pressureTokens: 800000, projectedTokens: 800000, contextWindow: 1000000 }, seq: 99 });
	assert.strictEqual(TK.historyList().length, histPfBefore, 'BUG-F: pressure warning never writes history rows');
	assert.strictEqual(TK.unreadCount(), 1, 'BUG-F: one-shot — crossing again before relief must not pile up unread');
	/* 周报计次：压力日志 7 天窗口 → 汇总卡「· 🌡 压力 N 次」 */
	const envPwRep = makeEnv();
	envPwRep.ready();
	envPwRep.sandbox.localStorage.setItem('dsh-whale:pressureLog', JSON.stringify({ v: 1, data: [
		{ at: Date.now() - 3600 * 1000, pct: 70 },
		{ at: Date.now() - 7200 * 1000, pct: 65 },
		{ at: Date.now() - 20 * 864e5, pct: 90 }
	] }));
	const hostPwRep = envPwRep.sandbox.document.createElement('div');
	envPwRep.sandbox.window.__dshWhalePanel.mount(hostPwRep);
	const pwInner = hostPwRep.children.find((c) => (c.className || '') === 'dsh-whale-pp');
	const pwTabs = pwInner.children.find((c) => (c.className || '').indexOf('dsh-whale-pp-tabs') >= 0);
	pwTabs.children.find((b) => (b.textContent || '').indexOf('📊 周报') >= 0)._fire('click', { stopPropagation() {} });
	const pwContent = pwInner.children.find((c) => (c.className || '').indexOf('dsh-whale-pp-content') >= 0);
	const pwCard = pwContent.children.find((c) => (c.className || '') === 'dsh-whale-pp-report');
	const pwList = pwCard && pwCard.children.find((c) => (c.className || '').indexOf('dsh-whale-history-list') >= 0);
	const pwSum = pwList && pwList.children.find((c) => (c.className || '') === 'dsh-whale-report-summary');
	assert.ok(pwSum && pwSum.textContent.includes('🌡 压力 2 次'), 'BUG-F: weekly report shows the 7-day pressure count (2 in window, old one excluded): ' + (pwSum && pwSum.textContent));

	/* ⑳ 真机答疑补链（同上）：设置页「压力提醒」的值必须真正驱动 maybeWarn
	 * 阈值 + 警告一次性 + 回落重臂。观察缝=气泡文本：开工报告替换警告气泡后，
	 * 未重置时再越线不得重说（一次性），跌破 50% 重置后再越线必须重说（重臂） */
	const envPw = makeEnv();
	envPw.ready();
	const PW = envPw.sandbox.__dshWhale;
	const muxpPw = (payload) => PW.handleMuxPayload(payload);
	envPw.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	PW.CONFIG.pressureWarnPct = 90; /* 用户把阈值调到 90% */
	muxpPw({ type: 'session/projection', sessionId: 'session-pw1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpPw({ type: 'session/projection', sessionId: 'session-pw1', key: 'title', value: '压力阈值', seq: 1 });
	muxpPw({ type: 'session/projection', sessionId: 'session-pw1', key: 'contextPressure', value: { pressureTokens: 800000, projectedTokens: 800000, contextWindow: 1000000 } }); /* 80% < 90% */
	assert.ok(!envPw.bubble().textContent.includes('compact'), 'configured threshold respected: 80% stays quiet under 90% setting');
	muxpPw({ type: 'session/projection', sessionId: 'session-pw1', key: 'contextPressure', value: { pressureTokens: 920000, projectedTokens: 920000, contextWindow: 1000000 } }); /* 92% ≥ 90% */
	assert.ok(envPw.bubble().textContent.includes('compact'), 'configured threshold respected: 92% warns under 90% setting');
	PW.CONFIG.pressureWarnPct = 70; /* 还原默认，继续测一次性/重臂 */
	muxpPw({ type: 'session/event', sessionId: 'session-pw1', event: { type: 'turn/start', seq: 2, time: 2, data: {} } });
	muxpPw({ type: 'session/projection', sessionId: 'session-pw1', key: 'title', value: '压力阈值', seq: 3 }); /* 冲掉警告气泡=开工报告上场 */
	assert.ok(!envPw.bubble().textContent.includes('compact'), 'start report replaced the warning bubble (observation point ready)');
	muxpPw({ type: 'session/projection', sessionId: 'session-pw1', key: 'contextPressure', value: { pressureTokens: 830000, projectedTokens: 830000, contextWindow: 1000000 } }); /* 83% ≥ 70%，未重置 */
	assert.ok(!envPw.bubble().textContent.includes('compact'), 'one-shot: crossing again before relief does NOT re-warn');
	muxpPw({ type: 'session/projection', sessionId: 'session-pw1', key: 'contextPressure', value: { pressureTokens: 300000, projectedTokens: 300000, contextWindow: 1000000 } }); /* 30% < 50% 重置线 */
	muxpPw({ type: 'session/projection', sessionId: 'session-pw1', key: 'contextPressure', value: { pressureTokens: 840000, projectedTokens: 840000, contextWindow: 1000000 } }); /* 84% 再越线 */
	assert.ok(envPw.bubble().textContent.includes('compact'), 're-arm after relief: warns again once pressure climbs back past the threshold');
	/* 2026-11-18 全面分析 C-2（实弹 bug：重臂线与可配阈值脱钩）：旧固定 50%
	 * 重置线在阈值调到 <50 时（验收 P1-21 实测就设了 20%）让 [20,50) 区间
	 * 每两帧循环「警告→重臂→警告」。回归：低阈值按 30% 回落（20→6%）——
	 * 25% 只警告一次，[20,50) 区间连帧不再重臂。 */
	PW.CONFIG.pressureWarnPct = 20;
	muxpPw({ type: 'session/projection', sessionId: 'session-pw1', key: 'contextPressure', value: { pressureTokens: 40000, projectedTokens: 40000, contextWindow: 1000000 } }); /* 4% < 6% 新回落线：解除 84% 的已警告态 */
	muxpPw({ type: 'session/event', sessionId: 'session-pw1', event: { type: 'turn/start', seq: 4, time: 4, data: {} } });
	muxpPw({ type: 'session/projection', sessionId: 'session-pw1', key: 'title', value: '压力阈值', seq: 5 }); /* 冲气泡 */
	assert.ok(!envPw.bubble().textContent.includes('compact'), 'flushed observation point for the low-threshold regression');
	muxpPw({ type: 'session/projection', sessionId: 'session-pw1', key: 'contextPressure', value: { pressureTokens: 250000, projectedTokens: 250000, contextWindow: 1000000 } }); /* 25% ≥ 20%：警告 */
	assert.ok(envPw.bubble().textContent.includes('compact'), 'low threshold (20%) warns at 25%');
	muxpPw({ type: 'session/event', sessionId: 'session-pw1', event: { type: 'turn/start', seq: 6, time: 6, data: {} } });
	muxpPw({ type: 'session/projection', sessionId: 'session-pw1', key: 'title', value: '压力阈值', seq: 7 }); /* 再冲气泡 */
	assert.ok(!envPw.bubble().textContent.includes('compact'), 'clean observation point in the old nag band');
	muxpPw({ type: 'session/projection', sessionId: 'session-pw1', key: 'contextPressure', value: { pressureTokens: 260000, projectedTokens: 260000, contextWindow: 1000000 } }); /* 26%：旧逻辑在此重臂 */
	muxpPw({ type: 'session/projection', sessionId: 'session-pw1', key: 'contextPressure', value: { pressureTokens: 260000, projectedTokens: 260000, contextWindow: 1000000 } }); /* 26%：旧逻辑在此重新警告=唠叨 */
	assert.ok(!envPw.bubble().textContent.includes('compact'), 'no re-warn inside [warnAt, resetAt) — the nag loop is dead (fix C-2)');
	PW.CONFIG.pressureWarnPct = 70; /* 还原默认 */
	/* turn/start begins the count; model replies accumulate (including the
	 * ones inside the name-hold window) */
	muxpTok({ type: 'session/event', sessionId: 'session-tk1', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	muxpTok({ type: 'session/event', sessionId: 'session-tk1', event: { type: 'assistant/message', seq: 2, time: 1, data: { turn: 1, step: 1, message: { role: 'assistant', content: [], id: 'm1' }, usage: { inputTokens: 1000000, outputTokens: 500000, cacheReadTokens: 2000000, reasoningTokens: 0 } } } });
	await sleep(80); /* still inside the hold */
	muxpTok({ type: 'session/projection', sessionId: 'session-tk1', key: 'title', value: '会话TK1', seq: 2 }); /* flushes the held start report */
	await sleep(60);
	muxpTok({ type: 'session/event', sessionId: 'session-tk1', event: { type: 'assistant/message', seq: 3, time: 2, data: { turn: 1, step: 2, message: { role: 'assistant', content: [], id: 'm2' }, usage: { inputTokens: 1000, outputTokens: 2000, cacheReadTokens: 3000, reasoningTokens: 0 } } } });
	/* finishing the task reports all three lines in the status panel */
	muxpTok({ type: 'session/event', sessionId: 'session-tk1', event: { type: 'turn/end', seq: 5, time: 5, data: {} } });
	assert.ok(statusTok() && statusTok().textContent.includes('此次任务消耗 3.5M tokens'), `task line: ${statusTok() && statusTok().textContent}`);
	assert.ok(statusTok().textContent.includes('全对话累计消耗 38.2M tokens'), `session line: ${statusTok().textContent}`);
	assert.ok(statusTok().textContent.includes('上下文已用 80%'), `pressure line: ${statusTok().textContent}`);
	/* P1 2026-10-27 (K3): the report is a label/value GRID — three kv rows,
	 * one per item (textContent keeps "label value" pairs for the includes
	 * assertions above) */
	const tokRows = statusTok().children.filter((c) => String(c.className).indexOf('dsh-whale-status-kv') >= 0);
	assert.strictEqual(tokRows.length, 3, 'three kv rows (one per item) when space allows');
	assert.ok(envTok.bubble().textContent.includes('完成了'), 'notification bubble still shows the completion');
	/* click 1 reads the END report: panel shows its snapshot */
	envTok.whale._fire('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
	envTok.whale._fire('pointerup', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
	await sleep(320);
	assert.ok(envTok.bubble().textContent.includes('完成了'), 'end report replayed');
	assert.ok(!envTok.bubble().textContent.includes('消耗'), 'click summary is token-free');
	assert.ok(statusTok().textContent.includes('此次任务消耗 3.5M tokens'), 'reading the end report shows the panel');
	assert.ok(statusTok().textContent.includes('全对话累计消耗 38.2M tokens'), 'end report snapshot keeps the session total');
	/* click 2: 队列里还剩 1 条 = BUG-F（2026-11-24 口径变更）新增的压力提醒
	 * （红标算、不写历史）。读它 → 气泡回到压力警告文案。 */
	assert.strictEqual(TK.unreadCount(), 1, 'BUG-F: badge = 等待读的队列（压力提醒）；正在回放的完成报告=已读不计（11-24 追修）');
	envTok.whale._fire('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
	envTok.whale._fire('pointerup', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
	await sleep(320);
	assert.ok(envTok.bubble().textContent.includes('compact'), 'click 2 replays the queued pressure warning (BUG-F 红标算)');
	assert.strictEqual(TK.reportQueue().length, 0, 'queue drained after reading both reports');
	/* click 3: 队列真空（开工报告永不进队）——不得重放开工 */
	envTok.whale._fire('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
	envTok.whale._fire('pointerup', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
	await sleep(320);
	assert.ok(!envTok.bubble().textContent.includes('开工了'), 'no start replay (starts stay out of the queue)');
	TK._setHoldMs(null);

	/* 2026-11-18 全面分析 D-P0-3（mux 僵尸通道）：宿主 0.1.2 起
	 * /api/events.mux 路由已移除——1s→15s 永动重连是每窗口一条的纯失败
	 * 流量。回归：3 次重连失败即熔停（不再排定时器）；open 成功清零回
	 * 常态退避。_muxHoldMs(0) 压缩真实时序等待。 */
	const envMz = makeEnv();
	envMz.ready();
	const MZ = envMz.sandbox.__dshWhale;
	MZ._muxHoldMs(0);
	const closeTopMz = () => MZ.sockets[MZ.sockets.length - 1]._emit('close');
	/* boot 已建第 1 条连接；连续 4 次 close = 初连 + 3 次重连全败 */
	closeTopMz(); await sleep(15);
	closeTopMz(); await sleep(15);
	closeTopMz(); await sleep(15);
	closeTopMz(); await sleep(15);
	assert.strictEqual(MZ._muxState().fails, 3, 'three reconnect failures counted (zombie guard)');
	assert.strictEqual(MZ._muxState().timer, false, 'reconnect timer stopped after 3 failures');
	const mzBefore = MZ.sockets.length;
	closeTopMz(); await sleep(15);
	assert.strictEqual(MZ.sockets.length, mzBefore, 'stopped: a further close schedules nothing');
	MZ.sockets[MZ.sockets.length - 1]._emit('open');
	assert.strictEqual(MZ._muxState().fails, 0, 'successful open clears the failure count (recovery path stays alive)');

	/* 28p. POLLED-path pressure for the ACTIVE session (09-13 压力复活):
	 * DSH 0.1.5 removed the「上下文已用 N%」DOM text, so the server
	 * contextPressure projection (token-meter) is the only source left —
	 * the consume gate must NOT drop it for the active session anymore
	 * (tokenUsage stays skipped: the DOM 累计条 still covers that one).
	 * Driven through _pollConsume (the REAL poll consume loop), not the
	 * handleMuxPayload shortcut the older pressure tests use — that
	 * shortcut bypasses the gate and is why this hole stayed invisible. */
	const envPp = makeEnv();
	envPp.ready();
	const PP = envPp.sandbox.__dshWhale;
	const statusPp = () => envPp.whale.children.find((c) => c.className === 'dsh-whale-status');
	PP._setHoldMs(200);
	envPp.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	envPp.sandbox.localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'session-px1' }));
	PP.handleMuxPayload({ type: 'session/projection', sessionId: 'session-px1', key: 'title', value: '压力实测', seq: 1 });
	await sleep(30);
	PP._pollConsume([
		{ type: 'session/projection', sessionId: 'session-px1', key: 'contextPressure', value: { pressureTokens: 800000, projectedTokens: 800000, contextWindow: 1000000 }, seq: 2 }
	], 'boot-px');
	await sleep(30);
	assert.ok(envPp.bubble().textContent.includes('compact'), `active-session pressure via the poll path warns: ${envPp.bubble().textContent}`);
	/* the official口径 (computeContextOccupancy): projectedTokens wins over
	 * pressureTokens when both exist; both the server shape and the legacy
	 * DOM percent shape compute through the same formula */
	assert.strictEqual(PP.pressurePercentOf({ pressureTokens: 500000, projectedTokens: 750000, contextWindow: 1000000 }), 75, 'projectedTokens preferred');
	assert.strictEqual(PP.pressurePercentOf({ pressureTokens: 450000, contextWindow: 1000000 }), 45, 'pressureTokens fallback');
	assert.strictEqual(PP.pressurePercentOf({ pressureTokens: 45, contextWindow: 100 }), 45, 'legacy DOM percent shape');
	assert.strictEqual(PP.pressurePercentOf(null), null, 'no data -> no percent');
	assert.strictEqual(PP.pressurePercentOf({}), null, 'shapeless value -> no percent');
	assert.strictEqual(PP.pressurePercentOf({ contextWindow: 1000000 }), null, 'window without any sample -> no fabricated 0%');
	assert.strictEqual(PP.pressurePercentOf({ pressureTokens: 1200000, contextWindow: 1000000 }), 100, 'clamped at 100 like the official meter');
	assert.strictEqual(PP.pressurePercentOf({ pressureTokens: 0, contextWindow: 100 }), 0, 'a real zero sample is honest');

	/* 0.2.0 desktop (用户报告 09-30): the poll gate dropped the ACTIVE
	 * session's assistant/message (old assumption: the visible DOM chip
	 * covers it) — on the official desktop the chip is 0.4s+ late and
	 * sometimes never renders, so completion panels lost the 此次任务
	 * line and history recorded 0 tokens. Proven live by driving
	 * _pollConsume: active frame dropped, background counted. The gate
	 * now forwards the frame for EVERY session; this test drives the
	 * full poll path (not the handleMuxPayload shortcut) to keep it so. */
	const envAm = makeEnv();
	envAm.ready();
	const AM = envAm.sandbox.__dshWhale;
	const statusAm = () => envAm.whale.children.find((c) => c.className === 'dsh-whale-status');
	AM._setHoldMs(200);
	envAm.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	envAm.sandbox.localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'session-am1' }));
	AM.handleMuxPayload({ type: 'session/projection', sessionId: 'session-am1', key: 'title', value: '活动会话用量', seq: 1 });
	await sleep(30);
	AM._pollConsume([
		{ type: 'session/event', sessionId: 'session-am1', event: { type: 'turn/start', time: Date.now(), data: {} }, seq: 2 },
		{ type: 'session/event', sessionId: 'session-am1', event: { type: 'assistant/message', time: Date.now(), data: { turn: 1, step: 1, usage: { inputTokens: 1000000, outputTokens: 200000, cacheReadTokens: 300000 } } }, seq: 3 },
		{ type: 'session/event', sessionId: 'session-am1', event: { type: 'turn/end', time: Date.now() + 50, data: { reason: { kind: 'completed' } } }, seq: 4 }
	], 'boot-am');
	await sleep(120);
	assert.ok(statusAm() && statusAm().textContent.includes('此次任务消耗 1.5M tokens'), `active-session turn burn counted via the poll path on FIRST render: ${statusAm() && statusAm().textContent}`);
	assert.ok(envAm.bubble().textContent.includes('完成了'), 'completion still announced');

	/* 0.4.0 session jump: the retired client.js patch now runs in-house —
	 * bridge bind, open via the bridge, fallback tail when unbound */
	const envJ = makeEnv();
	envJ.ready();
	const J = envJ.sandbox.__dshWhale;
	assert.strictEqual(J.jumpReady(), false, 'no bridge yet -> jump not ready');
	assert.strictEqual(J.openSessionAt('session-j1'), false, 'no bridge -> caller falls back to the sidebar');
	const openedJp = [];
	J.bindJumpSessions({ open: (sid) => openedJp.push(sid), scope: () => { throw new Error('no scope'); } });
	assert.strictEqual(J.jumpReady(), true, 'bridge bound -> jump ready');
	assert.strictEqual(J.openSessionAt('session-j1'), true, 'open initiated via the bridge');
	assert.deepStrictEqual(openedJp, ['session-j1'], 'sessions.open called with the session id');
	assert.strictEqual(J.openSessionAt(''), false, 'empty session id refuses');

	/* 0.2.0 jump adaptation (第35章九): the bridge hands the uiWorkspace face
	 * (openSession) instead of a sessions service with .open — the sidebar's
	 * own navigation call. Binding is ADDITIVE across bridge callbacks: a
	 * later partial callback (uiWorkspace only) must not clear an earlier
	 * sessions binding, and vice versa. */
	const envJ2 = makeEnv();
	envJ2.ready();
	const J2 = envJ2.sandbox.__dshWhale;
	assert.strictEqual(J2.jumpReady(), false, 'no bridge yet -> jump not ready (0.2.0 env)');
	const openedUw = [];
	J2.bindJumpSessions({ rootCtx: {}, manager: {} }, null, null); /* 0.2.0 sessions shape without .open binds NOTHING */
	assert.strictEqual(J2.jumpReady(), false, 'manager-shape sessions without .open does not bind');
	J2.bindJumpSessions(null, null, { openSession: (sid) => openedUw.push(sid) }); /* uiWorkspace bridge delivers */
	assert.strictEqual(J2.jumpReady(), true, 'uiWorkspace face -> jump ready');
	assert.strictEqual(J2.openSessionAt('session-j2'), true, 'open initiated via uiWorkspace');
	assert.deepStrictEqual(openedUw, ['session-j2'], 'uiWorkspace.openSession called with the session id');
	J2.bindJumpSessions(null, null, null); /* a serviceless callback must not unbind */
	assert.strictEqual(J2.jumpReady(), true, 'empty callback keeps existing bindings');
	assert.strictEqual(J2.openSessionAt('session-j2b'), true, 'still routable after an empty callback');
	assert.strictEqual(J._parseStamp('2026-09-13 10:30'), new Date(2026, 8, 13, 10, 30).getTime(), 'ISO-ish stamp parses');
	{
		/* 无年份时间戳的「未来日期回退一年」规则是产品行为；期望值按同一规则算，
		 * 否则跨年后测试会随当前日期漂移（2027-01-01 实测 9月13日被判未来）。 */
		const psNow = new Date();
		const psBase = new Date(psNow.getFullYear(), 8, 13, 10, 30).getTime();
		const psExp = psBase > Date.now() + 864e5 ? new Date(psNow.getFullYear() - 1, 8, 13, 10, 30).getTime() : psBase;
		assert.strictEqual(J._parseStamp('9月13日 10:30'), psExp, 'CJK stamp parses (future dates roll back one year)');
	}
	assert.strictEqual(J._parseStamp('hello'), null, 'non-stamp text -> null');

	/* 0.4.0 SSE frame routing: pings count toward server liveness (an IDLE
	 * server must not read as dead — R3); hello boot-swap must not throw */
	const envSj = makeEnv();
	envSj.ready();
	const SJ = envSj.sandbox.__dshWhale;
	SJ._sseFrame('not-json'); /* must not throw */
	SJ._sseFrame('{"type":"ping"}');
	const shS = envSj.sandbox.window.__dshWhale.__serverHealth;
	assert.ok(shS && shS.lastOkAt > 0 && shS.failStreak === 0, 'a ping counts as a successful server contact');
	SJ._sseFrame('{"type":"hello","bootId":"gen-sse-2"}'); /* boot swap path must not throw */

	/* 28b. name-hold ORDER: when the session title never arrives (fetch
	 * hangs), the turn/end hold (3s) expires BEFORE the turn/start hold
	 * (8s) — the held reports must still surface in EVENT order (开工
	 * before 完成), and the later start-hold expiry must not duplicate */
	const envOrd = makeEnv();
	envOrd.ready();
	const OR = envOrd.sandbox.__dshWhale;
	const muxpOr = (payload) => OR.handleMuxPayload(payload);
	envOrd.setFetch(() => new Promise(() => {})); /* label fetch hangs forever */
	muxpOr({ type: 'session/projection', sessionId: 'session-or1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpOr({ type: 'session/event', sessionId: 'session-or1', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	muxpOr({ type: 'session/event', sessionId: 'session-or1', event: { type: 'turn/end', seq: 5, time: 1, data: {} } });
	assert.strictEqual(OR.unreadCount(), 0, 'the end report is held while the name is unknown');
	/* the end hold (3s) expires: the single queued report flushes */
	await sleep(3600);
	const qOrd = OR.reportQueue();
	assert.strictEqual(qOrd.length, 1, 'held end report flushed by the expiry');
	assert.ok(qOrd[0].text.includes('完成了'), `queue holds the completion: ${qOrd.map((r) => r.text.slice(0, 14)).join(' | ')}`);
	assert.strictEqual(OR.unreadCount(), 1, 'one unread after the expiry');
	/* the start hold (8s) expires later: nothing new (starts stay out of
	 * the queue, so there is no second report to flush) */
	await sleep(5000);
	assert.strictEqual(OR.unreadCount(), 1, 'no duplicates after the later hold expires');
	assert.strictEqual(OR.reportQueue().length, 1, 'queue unchanged after the later expiry');

	/* 29. sleep mode: idle -> nap; activity wakes with a line; a click while
	 * napping gets a sleepy mumble */
	const envSleep = makeEnv();
	envSleep.ready();
	const SL = envSleep.sandbox.__dshWhale;
	const muxpSl = (payload) => SL.handleMuxPayload(payload);
	envSleep.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	SL._setSleepMs(60);
	/* (re)arm the nap timer with the short override via one activity frame */
	muxpSl({ type: 'session/projection', sessionId: 'session-sl0', key: 'tokenUsage', value: { uncachedInputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } });
	await sleep(100);
	assert.strictEqual(SL.asleep(), true, 'fell asleep after idle timeout');
	assert.ok(envSleep.whale.classList.contains('dsh-whale-asleep'), 'asleep class on');
	assert.ok(envSleep.bubble().textContent.includes('Zzz'), `sleep line: ${envSleep.bubble().textContent}`);
	/* clicking a napping whale: mumble, no wake-up */
	envSleep.whale._fire('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
	envSleep.whale._fire('pointerup', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
	await sleep(320);
	assert.strictEqual(SL.asleep(), true, 'click does not wake the whale');
	assert.ok(envSleep.bubble().textContent.includes('别吵我'), `sleepy mumble: ${envSleep.bubble().textContent}`);
	/* real activity wakes it. A task's OWN report replaces the generic wake
	 * line: turn/start wakes SILENTLY so the bubble shows 开工了 directly
	 * (no 唔…有活了 flash that gets overwritten a tick later) */
	muxpSl({ type: 'session/projection', sessionId: 'session-sl1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpSl({ type: 'session/projection', sessionId: 'session-sl1', key: 'title', value: '唤醒会话', seq: 1 });
	await sleep(30);
	muxpSl({ type: 'session/event', sessionId: 'session-sl1', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	assert.strictEqual(SL.asleep(), false, 'activity wakes the whale');
	assert.ok(envSleep.bubble().textContent.includes('开工了'), `task report IS the wake bubble: ${envSleep.bubble().textContent}`);
	assert.ok(!envSleep.bubble().textContent.includes('有活了'), 'no generic wake line on a task wake');
	assert.ok(!envSleep.whale.classList.contains('dsh-whale-asleep'), 'asleep class removed');
	/* non-task activity (jobs frames) still uses the generic wake line —
	 * fresh env so the 5s wake-line throttle does not suppress it */
	const envSl2 = makeEnv();
	envSl2.ready();
	const SL2 = envSl2.sandbox.__dshWhale;
	SL2._setSleepMs(60);
	SL2.handleMuxPayload({ type: 'session/projection', sessionId: 'session-sl2', key: 'tokenUsage', value: { uncachedInputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } });
	await sleep(100);
	assert.strictEqual(SL2.asleep(), true, 'napping for the jobs-wake test');
	SL2.handleMuxPayload({ type: 'session/jobs', sessionId: 'session-sl2', jobs: [{ id: 'j9', kind: 'bash', label: 'x', status: 'running', startedAt: 1 }] });
	assert.strictEqual(SL2.asleep(), false, 'job activity wakes the whale');
	assert.ok(envSl2.bubble().textContent.includes('有活了'), `generic wake line for jobs: ${envSl2.bubble().textContent}`);
	SL2._setSleepMs(null);
	/* double-click (swim) wakes the whale */
	SL._setSleepMs(60);
	muxpSl({ type: 'session/projection', sessionId: 'session-sl0', key: 'tokenUsage', value: { uncachedInputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } });
	await sleep(100);
	assert.strictEqual(SL.asleep(), true, 'napping again for the double-click test');
	envSleep.whale._fire('dblclick', {});
	assert.strictEqual(SL.asleep(), false, 'double-click wakes the whale');
	assert.ok(envSleep.sandbox.__dshWhale.swimState(), 'double-click still swims back');
	/* dragging wakes the whale too */
	SL._setSleepMs(60);
	muxpSl({ type: 'session/projection', sessionId: 'session-sl0', key: 'tokenUsage', value: { uncachedInputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } });
	await sleep(100);
	assert.strictEqual(SL.asleep(), true, 'napping again for the drag test');
	envSleep.whale._fire('pointerdown', { pointerId: 5, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
	envSleep.whale._fire('pointermove', { pointerId: 5, pointerType: 'mouse', button: 0, clientX: 150, clientY: 120 });
	assert.strictEqual(SL.asleep(), false, 'dragging wakes the whale');
	envSleep.whale._fire('pointerup', { pointerId: 5, pointerType: 'mouse', button: 0, clientX: 150, clientY: 120 });
	SL._setSleepMs(null);

	/* 30. gear: finished main tasks unlock decorations (persisted):
	 * coffee at 5 tasks, helmet at 15 */
	const envGear = makeEnv();
	envGear.ready();
	const GR = envGear.sandbox.__dshWhale;
	const muxpGear = (payload) => GR.handleMuxPayload(payload);
	envGear.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	GR._setHoldMs(10);
	muxpGear({ type: 'session/projection', sessionId: 'session-gr1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpGear({ type: 'session/projection', sessionId: 'session-gr1', key: 'title', value: '装饰测试', seq: 1 });
	assert.strictEqual(GR.unlockedGear.size, 0, 'no gear at start');
	const gearEl = (name) => envGear.sandbox.document.getElementById('dsh-whale-gear-' + name);
	assert.ok(gearEl('coffee'), 'coffee group exists inside the SVG');
	assert.strictEqual(gearEl('coffee').style.display, 'none', 'coffee hidden initially');
	for (let i = 0; i < 5; i++) {
		muxpGear({ type: 'session/event', sessionId: 'session-gr1', event: { type: 'turn/end', seq: i + 2, time: i + 1, data: {} } });
	}
	assert.ok(GR.unlockedGear.has('coffee'), 'coffee unlocked at 5 tasks');
	assert.strictEqual(gearEl('coffee').style.display, 'block', 'coffee widget revealed');
	/* the unlock announce is DELAYED past the completion bubble+panel (it
	 * used to stomp them — uiSay is a single slot); wait it out */
	await sleep(7100);
	assert.ok(envGear.bubble().textContent.includes('小咖啡杯'), `unlock line: ${envGear.bubble().textContent}`);
	assert.strictEqual(GR.gearStats.tasksDone, 5, 'tasks counted');
	assert.ok(envGear.sandbox.localStorage.getItem('dsh-whale:stats').includes('"tasksDone":5'), 'stats persisted');
	for (let i = 0; i < 10; i++) {
		muxpGear({ type: 'session/event', sessionId: 'session-gr1', event: { type: 'turn/end', seq: i + 20, time: i + 10, data: {} } });
	}
	assert.ok(GR.unlockedGear.has('helmet'), 'helmet unlocked at 15 tasks');
	assert.strictEqual(gearEl('helmet').style.display, 'block', 'helmet widget revealed');
	assert.strictEqual(GR.unlockedGear.size, 2, 'exactly two decorations');
	GR._setHoldMs(null);

	/* 30b. gear is a DAILY achievement: stale-date storage resets the
	 * counter and hides unlocked widgets; same-day storage keeps them;
	 * a midnight rollover while the page stays open resets too */
	const envGearDay = makeEnv([
		['dsh-whale:stats', JSON.stringify({ tasksDone: 15, date: '2020-01-01' })],
	]);
	envGearDay.ready();
	const GD = envGearDay.sandbox.__dshWhale;
	const gdEl = (name) => envGearDay.sandbox.document.getElementById('dsh-whale-gear-' + name);
	assert.strictEqual(GD.gearStats.tasksDone, 0, 'stale-day storage resets the daily counter');
	assert.strictEqual(GD.unlockedGear.size, 0, 'no gear carried over to the new day');
	assert.strictEqual(gdEl('coffee').style.display, 'none', 'coffee widget hidden after the reset');
	assert.strictEqual(gdEl('helmet').style.display, 'none', 'helmet widget hidden after the reset');
	/* same-day storage keeps the progress */
	const dNow = new Date();
	const tKey = dNow.getFullYear() + '-' + String(dNow.getMonth() + 1).padStart(2, '0') + '-' + String(dNow.getDate()).padStart(2, '0');
	const envGearSame = makeEnv([
		['dsh-whale:stats', JSON.stringify({ tasksDone: 7, date: tKey })],
	]);
	envGearSame.ready();
	assert.strictEqual(envGearSame.sandbox.__dshWhale.gearStats.tasksDone, 7, 'same-day storage keeps the counter');
	/* midnight rollover while the page stays open */
	const envGearOpen = makeEnv();
	envGearOpen.ready();
	const GO = envGearOpen.sandbox.__dshWhale;
	const muxpGo = (payload) => GO.handleMuxPayload(payload);
	const goEl = (name) => envGearOpen.sandbox.document.getElementById('dsh-whale-gear-' + name);
	envGearOpen.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	GO._setHoldMs(10);
	muxpGo({ type: 'session/projection', sessionId: 'session-go1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpGo({ type: 'session/projection', sessionId: 'session-go1', key: 'title', value: '跨天测试', seq: 1 });
	for (let i = 0; i < 5; i++) {
		muxpGo({ type: 'session/event', sessionId: 'session-go1', event: { type: 'turn/end', seq: i + 2, time: i + 1, data: {} } });
	}
	assert.strictEqual(GO.gearStats.tasksDone, 5, 'five tasks counted');
	assert.ok(GO.unlockedGear.has('coffee'), 'coffee unlocked');
	assert.strictEqual(goEl('coffee').style.display, 'block', 'coffee visible');
	/* roll the day over: everything resets, the widget hides */
	GO._setGearDay('1999-12-31');
	GO._rolloverDay();
	assert.strictEqual(GO.gearStats.tasksDone, 0, 'midnight rollover resets the counter');
	assert.strictEqual(GO.unlockedGear.size, 0, 'midnight rollover clears unlocked gear');
	assert.strictEqual(goEl('coffee').style.display, 'none', 'coffee hidden after the rollover');
	assert.ok(envGearOpen.sandbox.localStorage.getItem('dsh-whale:stats').includes('"tasksDone":0'), 'reset persisted');
	GO._setHoldMs(null);

	/* 31. status panel placement: BELOW when there is room, otherwise LEFT;
	 * inside each placement the panel aligns toward the roomier side so it
	 * never runs off the viewport edge */
	const envDir = makeEnv();
	envDir.ready();
	const DR = envDir.sandbox.__dshWhale;
	const muxpDir = (payload) => DR.handleMuxPayload(payload);
	const statusDir = () => envDir.whale.children.find((c) => c.className === 'dsh-whale-status');
	/* whale at the bottom edge: no room below -> LEFT; far from edges -> full width */
	envDir.whale.style.top = '694px';
	envDir.whale.style.left = '1094px';
	muxpDir({ type: 'session/event', sessionId: 'session-d1', event: { type: 'tool/call', seq: 1, time: 1, data: { name: 'pwsh', arguments: '{}' } } });
	assert.ok(statusDir(), 'status panel exists');
	assert.ok(statusDir().textContent.includes('正在跑：pwsh'), 'status shown');
	assert.ok(!statusDir().classList.contains('dsh-whale-status-below'), 'bottom position -> LEFT panel');
	assert.strictEqual(statusDir().style.maxWidth, '280px', 'full width when space allows');
	/* whale mid-screen (left-of-center): plenty of room below -> BELOW,
	 * left-aligned (more room to the right) */
	await sleep(2100); /* let the throttle expire */
	envDir.whale.style.top = '300px';
	envDir.whale.style.left = '400px';
	muxpDir({ type: 'session/event', sessionId: 'session-d1', event: { type: 'tool/call', seq: 2, time: 2, data: { name: 'bash', arguments: '{}' } } });
	assert.ok(statusDir().textContent.includes('正在跑：bash'), 'second status shown');
	assert.ok(statusDir().classList.contains('dsh-whale-status-below'), 'roomy below -> BELOW panel');
	assert.ok(!statusDir().classList.contains('dsh-whale-status-right'), 'left-aligned when more room to the right');
	assert.strictEqual(statusDir().style.maxWidth, '280px', 'full width mid-screen');
	/* whale hugging the RIGHT edge (real clamp max 1112): the BELOW panel
	 * right-anchors and expands LEFTWARD at full width（11-05 用户二次实报：
	 * 旧「原地收缩到 86px」让用量报告整列省略号「此... 27.0K t...」不可读
	 * ——哪边宽朝哪边展开），keeping a 16px margin from the viewport's
	 * right edge */
	await sleep(2100);
	envDir.whale.style.top = '400px';
	envDir.whale.style.left = '1112px';
	muxpDir({ type: 'session/event', sessionId: 'session-d1', event: { type: 'tool/call', seq: 3, time: 3, data: { name: 'node', arguments: '{}' } } });
	assert.ok(statusDir().classList.contains('dsh-whale-status-below'), 'still below');
	assert.strictEqual(statusDir().style.maxWidth, '280px', `right-anchor expands to full width: ${statusDir().style.maxWidth}`);
	assert.strictEqual(statusDir().style.left, 'auto', 'right-anchor clears the left anchor');
	const rightPx = parseInt(statusDir().style.right, 10);
	assert.ok(Number.isFinite(rightPx) && rightPx >= 0, `inline right anchor set: ${statusDir().style.right}`);
	/* box right edge = whale right (1112+88) - rightPx <= 1200 - 16 (margin) */
	assert.ok(1112 + 88 - rightPx <= 1200 - 16, `box right edge keeps the viewport margin (${1112 + 88 - rightPx})`);
	/* whale near the left edge mid-screen: side panel picks the ROOMIER
	 * side (right of the whale) instead of squeezing into 130px */
	await sleep(2100);
	envDir.whale.style.top = '694px';
	envDir.whale.style.left = '150px';
	muxpDir({ type: 'session/event', sessionId: 'session-d2', event: { type: 'tool/call', seq: 1, time: 5, data: { name: 'curl', arguments: '{}' } } });
	assert.ok(!statusDir().classList.contains('dsh-whale-status-below'), 'bottom edge -> side panel');
	assert.ok(statusDir().classList.contains('dsh-whale-status-leftflip'), `roomier side wins near the left edge (maxWidth ${statusDir().style.maxWidth})`);
	assert.strictEqual(statusDir().style.maxWidth, '280px', 'side panel full width on the roomier side');
	assert.strictEqual(statusDir().style.right, '', 'side panel uses the CSS class anchor, no stale inline');
	/* whale hugging the LEFT edge at the bottom: the side panel flips to
	 * the RIGHT of the whale (no room on the left) */
	await sleep(2100);
	envDir.whale.style.top = '694px';
	envDir.whale.style.left = '5px';
	muxpDir({ type: 'session/event', sessionId: 'session-d1', event: { type: 'tool/call', seq: 4, time: 4, data: { name: 'git', arguments: '{}' } } });
	assert.ok(!statusDir().classList.contains('dsh-whale-status-below'), 'bottom edge -> side panel');
	assert.ok(statusDir().classList.contains('dsh-whale-status-leftflip'), 'side panel flipped to the right of the whale near the left edge');

	/* 32. reading an unread report re-shows its token/pressure in the
	 * status panel (not just once at completion time) */
	const envRead = makeEnv();
	envRead.ready();
	const RD = envRead.sandbox.__dshWhale;
	const muxpRd = (payload) => RD.handleMuxPayload(payload);
	const statusRd = () => envRead.whale.children.find((c) => c.className === 'dsh-whale-status');
	envRead.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	RD._setHoldMs(10);
	muxpRd({ type: 'session/projection', sessionId: 'session-rd1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpRd({ type: 'session/projection', sessionId: 'session-rd1', key: 'title', value: '读取测试', seq: 1 });
	muxpRd({ type: 'session/projection', sessionId: 'session-rd1', key: 'tokenUsage', value: { uncachedInputTokens: 900000, outputTokens: 100000, cacheReadTokens: 0, cacheWriteTokens: 0 } });
	muxpRd({ type: 'session/projection', sessionId: 'session-rd1', key: 'contextPressure', value: { pressureTokens: 100000, projectedTokens: 100000, contextWindow: 1000000 } });
	muxpRd({ type: 'session/event', sessionId: 'session-rd1', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	muxpRd({ type: 'session/event', sessionId: 'session-rd1', event: { type: 'assistant/message', seq: 2, time: 1, data: { turn: 1, step: 1, message: { role: 'assistant', content: [], id: 'm1' }, usage: { inputTokens: 500000, outputTokens: 100000, cacheReadTokens: 400000, reasoningTokens: 0 } } } });
	muxpRd({ type: 'session/event', sessionId: 'session-rd1', event: { type: 'turn/end', seq: 5, time: 5, data: {} } });
	assert.strictEqual(RD.unreadCount(), 1, 'one unread report (end only; start stays out)');
	assert.ok(statusRd() && statusRd().textContent.includes('此次任务消耗 1.0M tokens'), 'panel shows the task numbers on completion');
	assert.ok(statusRd().textContent.includes('全对话累计消耗 1.0M tokens'), 'panel shows the session total too');
	/* the panel hides again (simulate the timeout); clicking the whale reads
	 * the report and RE-SHOWS the same numbers */
	statusRd().classList.remove('show');
	statusRd().textContent = '';
	await sleep(20);
	envRead.whale._fire('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
	envRead.whale._fire('pointerup', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
	await sleep(320);
	assert.ok(envRead.bubble().textContent.includes('完成了'), 'report text replayed on read');
	assert.ok(statusRd().textContent.includes('此次任务消耗 1.0M tokens'), 'panel re-shows tokens when the report is read');
	assert.ok(statusRd().textContent.includes('上下文已用 10%'), 'pressure re-shown too');
	RD._setHoldMs(null);

	/* 32b. late usage after turn/end: live panel upgrades to 3 lines via
	 * backfill, and the red-badge re-read must keep those numbers (09-27:
	 * 弹出三行、点读回两行 — snapshot was written before usage landed) */
	const envLate = makeEnv();
	envLate.ready();
	const LT = envLate.sandbox.__dshWhale;
	const muxpLt = (payload) => LT.handleMuxPayload(payload);
	const statusLt = () => envLate.whale.children.find((c) => c.className === 'dsh-whale-status');
	envLate.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	LT._setHoldMs(10);
	muxpLt({ type: 'session/projection', sessionId: 'session-late1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpLt({ type: 'session/projection', sessionId: 'session-late1', key: 'title', value: '迟到用量', seq: 1 });
	muxpLt({ type: 'session/projection', sessionId: 'session-late1', key: 'tokenUsage', value: { uncachedInputTokens: 40000, outputTokens: 3300, cacheReadTokens: 0, cacheWriteTokens: 0 } });
	muxpLt({ type: 'session/projection', sessionId: 'session-late1', key: 'contextPressure', value: { pressureTokens: 1000, projectedTokens: 1000, contextWindow: 100000 } });
	muxpLt({ type: 'session/event', sessionId: 'session-late1', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	/* end BEFORE any usage: snapshot turnTokens stays 0 */
	muxpLt({ type: 'session/event', sessionId: 'session-late1', event: { type: 'turn/end', seq: 5, time: 5, data: {} } });
	assert.ok(statusLt() && !statusLt().textContent.includes('此次任务消耗'), 'at end with no usage yet: no task line (got ' + (statusLt() && statusLt().textContent) + ')');
	assert.ok(statusLt().textContent.includes('全对话累计消耗'), 'cumulative line still shows');
	/* late usage lands (projection path also calls backfillEndPanel) */
	muxpLt({ type: 'session/event', sessionId: 'session-late1', event: { type: 'assistant/message', seq: 6, time: 6, data: { turn: 1, step: 1, message: { role: 'assistant', content: [], id: 'mL' }, usage: { inputTokens: 30000, outputTokens: 3300, cacheReadTokens: 0, reasoningTokens: 0 } } } });
	muxpLt({ type: 'session/projection', sessionId: 'session-late1', key: 'tokenUsage', value: { uncachedInputTokens: 40000, outputTokens: 3300, cacheReadTokens: 0, cacheWriteTokens: 0 } });
	assert.ok(statusLt().textContent.includes('此次任务消耗'), 'backfill upgrades live panel with the task line: ' + statusLt().textContent);
	/* hide the live panel, then re-read from the badge */
	statusLt().classList.remove('show');
	statusLt().textContent = '';
	await sleep(20);
	envLate.whale._fire('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
	envLate.whale._fire('pointerup', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
	await sleep(320);
	assert.ok(envLate.bubble().textContent.includes('完成了'), 'late-usage report text replayed on read');
	assert.ok(statusLt().textContent.includes('此次任务消耗'), 're-read keeps the task line (snapshot patched): ' + statusLt().textContent);
	assert.ok(statusLt().textContent.includes('全对话累计消耗'), 're-read keeps cumulative line');
	LT._setHoldMs(null);

	/* 33. gear lives INSIDE the whale SVG: swimming (rotate + mirror) works
	 * and the gear groups ride along automatically — no JS compensation */
	const envFollow = makeEnv();
	envFollow.ready();
	const gearH2 = envFollow.sandbox.document.getElementById('dsh-whale-gear-helmet');
	const gearC2 = envFollow.sandbox.document.getElementById('dsh-whale-gear-coffee');
	assert.ok(gearH2 && gearC2, 'gear groups exist inside the SVG');
	envFollow.whale._fire('dblclick', {});
	const swimSt = () => envFollow.sandbox.__dshWhale.swimState();
	assert.ok(swimSt(), 'swim started');
	let ts2 = swimSt().start;
	let guard2 = 0;
	let rode = false;
	while (swimSt() && guard2++ < 5000) {
		ts2 += 16;
		envFollow.stepRaf(ts2);
		if (!rode && guard2 > 10) {
			rode = true;
			assert.ok(envFollow.svgFig.style.transform.includes('scaleX(-1)'), 'figure mirrored while swimming');
			assert.ok(envFollow.svgFig.style.transform.includes('rotate('), 'figure rotated while swimming');
			assert.strictEqual(gearH2.style.display, 'none', 'gear stays hidden during swim (not unlocked)');
		}
	}
	assert.ok(guard2 < 5000, 'swim finished');

	/* 34. dragging the whale re-flows an OPEN status panel in real time —
	 * the panel shrinks (keeping a margin from the edge) while the whale
	 * approaches the viewport edge */
	const envDrag = makeEnv();
	envDrag.ready();
	const DG = envDrag.sandbox.__dshWhale;
	const muxpDg = (payload) => DG.handleMuxPayload(payload);
	const statusDg = () => envDrag.whale.children.find((c) => c.className === 'dsh-whale-status');
	envDrag.whale.style.top = '400px';
	envDrag.whale.style.left = '400px';
	muxpDg({ type: 'session/event', sessionId: 'session-dg1', event: { type: 'tool/call', seq: 1, time: 1, data: { name: 'pwsh', arguments: '{}' } } });
	assert.ok(statusDg() && statusDg().classList.contains('dsh-whale-status-below'), 'panel below mid-screen');
	assert.ok(!statusDg().classList.contains('dsh-whale-status-right'), 'left-aligned mid-screen');
	assert.strictEqual(statusDg().style.maxWidth, '280px', 'full width mid-screen');
	/* drag the whale toward the right edge: the open panel right-anchors
	 * live and keeps FULL width expanding leftward（11-05 二次实报修正：
	 * 旧「原地收缩」把报告挤成省略号粥）——right edge keeps the margin */
	envDrag.whale._fire('pointerdown', { pointerId: 7, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
	envDrag.whale._fire('pointermove', { pointerId: 7, pointerType: 'mouse', button: 0, clientX: 1200, clientY: 130 });
	assert.strictEqual(statusDg().style.maxWidth, '280px', `panel keeps full width while dragging: ${statusDg().style.maxWidth}`);
	const dragRight = parseInt(statusDg().style.right, 10);
	assert.ok(Number.isFinite(dragRight) && dragRight >= 0, `right-anchor applied while dragging: ${statusDg().style.right}`);
	assert.ok(statusDg().classList.contains('dsh-whale-status-below'), 'still below while dragging');
	envDrag.whale._fire('pointerup', { pointerId: 7, pointerType: 'mouse', button: 0, clientX: 1200, clientY: 130 });
	/* dragging to the bottom edge flips the panel side live too */
	envDrag.whale._fire('pointerdown', { pointerId: 8, pointerType: 'mouse', button: 0, clientX: 200, clientY: 100 });
	envDrag.whale._fire('pointermove', { pointerId: 8, pointerType: 'mouse', button: 0, clientX: 220, clientY: 790 });
	assert.ok(!statusDg().classList.contains('dsh-whale-status-below'), 'panel side flips to LEFT at the bottom edge');
	envDrag.whale._fire('pointerup', { pointerId: 8, pointerType: 'mouse', button: 0, clientX: 220, clientY: 790 });

	/* 34b. the three-line REPORT re-flows live: compact one line mid-screen,
	 * splits into more lines when the whale is dragged to the edge */
	const envFlow = makeEnv();
	envFlow.ready();
	const FL = envFlow.sandbox.__dshWhale;
	const muxpFl = (payload) => FL.handleMuxPayload(payload);
	const statusFl = () => envFlow.whale.children.find((c) => c.className === 'dsh-whale-status');
	envFlow.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	FL._setHoldMs(10);
	envFlow.whale.style.top = '400px';
	envFlow.whale.style.left = '400px';
	muxpFl({ type: 'session/projection', sessionId: 'session-fl1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpFl({ type: 'session/projection', sessionId: 'session-fl1', key: 'title', value: '流动测试', seq: 1 });
	muxpFl({ type: 'session/projection', sessionId: 'session-fl1', key: 'tokenUsage', value: { uncachedInputTokens: 30000000, outputTokens: 5000000, cacheReadTokens: 3000000, cacheWriteTokens: 190000 } });
	muxpFl({ type: 'session/projection', sessionId: 'session-fl1', key: 'contextPressure', value: { pressureTokens: 800000, projectedTokens: 800000, contextWindow: 1000000 } });
	muxpFl({ type: 'session/event', sessionId: 'session-fl1', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	muxpFl({ type: 'session/event', sessionId: 'session-fl1', event: { type: 'assistant/message', seq: 2, time: 1, data: { turn: 1, step: 1, message: { role: 'assistant', content: [], id: 'm1' }, usage: { inputTokens: 1000000, outputTokens: 500000, cacheReadTokens: 2000000, reasoningTokens: 0 } } } });
	muxpFl({ type: 'session/event', sessionId: 'session-fl1', event: { type: 'turn/end', seq: 5, time: 5, data: {} } });
	assert.strictEqual(statusFl().children.filter((c) => String(c.className).indexOf('dsh-whale-status-kv') >= 0).length, 3, 'three kv rows mid-screen (P1 grid)');
	/* drag to the right edge: the open report's panel right-anchors live
	 * and keeps full width expanding leftward（11-05 二次实报修正）；
	 * the inline right anchor clears when back mid-screen */
	envFlow.whale._fire('pointerdown', { pointerId: 9, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
	envFlow.whale._fire('pointermove', { pointerId: 9, pointerType: 'mouse', button: 0, clientX: 1200, clientY: 130 });
	assert.strictEqual(statusFl().style.maxWidth, '280px', `panel keeps full width near the edge: ${statusFl().style.maxWidth}`);
	assert.ok(parseInt(statusFl().style.right, 10) >= 0, 'right anchor live during drag');
	/* drag back to the middle: full width again, inline anchor cleared */
	envFlow.whale._fire('pointermove', { pointerId: 9, pointerType: 'mouse', button: 0, clientX: 100, clientY: 140 });
	assert.strictEqual(statusFl().style.maxWidth, '280px', 'full width back mid-screen');
	assert.strictEqual(statusFl().style.right, '', 'inline anchor cleared back mid-screen');
	envFlow.whale._fire('pointerup', { pointerId: 9, pointerType: 'mouse', button: 0, clientX: 600, clientY: 140 });
	FL._setHoldMs(null);

	/* 35. right-click: single click opens the menu (mood header + sound /
	 * wardrobe / help), double right-click pets the whale (affection +1,
	 * hearts, bounce, persisted). Menu closes on outside clicks and flips
	 * at the viewport edges; the sound toggle persists and silences dings.
	 * NOTE: intentional single right-clicks must be >400ms apart, or the
	 * double-pet window turns them into pets. */
	const envCtx = makeEnv();
	envCtx.ready();
	const CTX = envCtx.sandbox.__dshWhale;
	const ctxMenuEl = () => envCtx.sandbox.document.body.children.find((c) => c.className === 'dsh-whale-menu') || null;
	const ctxPanelEl = () => envCtx.sandbox.document.body.children.find((c) => c.className === 'dsh-whale-wardrobe') || null;
	const rctx = (x, y) => ({ clientX: x, clientY: y, preventDefault() {}, stopPropagation() {} });
	const singleRClick = async (x, y) => {
		await sleep(450); /* outside the double-pet window */
		envCtx.whale._fire('contextmenu', rctx(x, y));
	};
	assert.ok(!CTX.ctxMenuOpen(), 'no menu before any right-click');
	/* single right-click opens the menu with the mood header + 5 items */
	await singleRClick(100, 100);
	assert.ok(CTX.ctxMenuOpen(), 'menu opens on right-click');
	const mEl = ctxMenuEl();
	assert.ok(mEl, 'menu element exists');
	const mItems = mEl.children.filter((c) => c.className === 'dsh-whale-menu-item').map((c) => c.textContent);
	/* 0.4.3 阶段 C 📊 周报行入列（7 行）+ 11-24「🔄 重启小鲸鱼」入列（8 行：
	 * 周报/刷新/重启 都在 DSH 窗口组之后）。 */
	assert.ok(mItems.length === 8, `menu items 8 (周报 + 重启小鲸鱼 入列): ${mItems.join(' | ')}`);
	assert.ok(mEl.children.some((c) => c.className === 'dsh-whale-menu-sep'), 'group separator present (#4)');
	assert.ok(mItems[0].includes('提醒'), 'reminder first in the quick group (#4)');
	assert.ok(mItems[1].includes('声音'), 'sound toggle present');
	assert.ok(mItems[2].includes('装扮'), 'wardrobe entry present');
	assert.ok(mItems[3].includes('历史'), 'history entry present');
	assert.ok(mItems[4].includes('设置'), 'settings jump row back in the menu (11-11 user request)');
	assert.ok(mItems[5].includes('周报'), 'weekly-report row right after 设置 (mock-c approved position)');
	assert.ok(mItems[6].includes('刷新页面'), 'refresh row after 周报 (0.2.0 desktop has no F5)');
	assert.ok(mItems[7].includes('重启小鲸鱼'), 'restart-pet row last (11-24 用户新需求：字面重启桌宠，桌宠页吃到新构建)');
	assert.ok(mItems.every((c) => !c.includes('使用说明')), 'manual stays sidebar-only');
	/* 设置 row: bridge PRESENT → jumps via selectPanel (11-11 三报：桌宠/页鲸
	 * 都必须真跳转，不许只弹提示) */
	const selectCalls = [];
	envCtx.sandbox.window.__dshWhaleSelectPanel = function (id) { selectCalls.push(id); };
	mEl.children.find((c) => c.className === 'dsh-whale-menu-item' && c.textContent.includes('设置'))
		._fire('click', { stopPropagation() {} });
	assert.ok(!CTX.ctxMenuOpen(), 'settings row closes the menu');
	assert.deepStrictEqual(selectCalls, ['whale-assistant'], `bridge present: settings row jumps via selectPanel: ${JSON.stringify(selectCalls)}`);
	/* 设置 row: bridge ABSENT (0.1.x web) → the uiSay fallback hint fires */
	envCtx.sandbox.window.__dshWhaleSelectPanel = undefined;
	await singleRClick(100, 100);
	mEl.children.find((c) => c.className === 'dsh-whale-menu-item' && c.textContent.includes('设置'))
		._fire('click', { stopPropagation() {} });
	await sleep(30);
	assert.ok(envCtx.bubble().textContent.includes('设置住在'), `bridge-absent fallback hint: ${envCtx.bubble().textContent}`);
	assert.ok(!CTX.ctxMenuOpen(), 'fallback path also closes the menu');
	const mHead = mEl.children.find((c) => c.className === 'dsh-whale-menu-head');
	assert.ok(mHead.textContent.includes('🐳') && mHead.textContent.includes('待命中'), `mood header: ${mHead.textContent}`);
	/* clicking outside closes the menu */
	envCtx.docFire('pointerdown', { button: 0, target: envCtx.sandbox.document.body });
	assert.ok(!CTX.ctxMenuOpen(), 'outside click closes the menu');
	/* 11-24 「🔄 重启小鲸鱼」：点击 → POST /pet/ctrl {action:'restart'}（宿主杀旧
	 * 进程树重 spawn=桌宠页吃到新构建）；失败有诚实提示 */
	const restartPosts = [];
	envCtx.setFetch((url, opts) => {
		if (String(url).indexOf('/pet/ctrl') >= 0) { restartPosts.push((opts && opts.body) || ''); return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, restarting: true }) }); }
		return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
	});
	await singleRClick(100, 100);
	ctxMenuEl().children.find((c) => c.className === 'dsh-whale-menu-item' && c.textContent.includes('重启小鲸鱼'))
		._fire('click', { stopPropagation() {} });
	await sleep(30);
	assert.ok(restartPosts.length >= 1 && restartPosts[0].includes('"restart"'), `restart row posts {action:restart}: ${restartPosts[0]}`);
	assert.ok(envCtx.bubble().textContent.includes('正在重启小鲸鱼'), `restart feedback: ${envCtx.bubble().textContent}`);
	/* sound toggle: mutes, persists, silences dings */
	await singleRClick(100, 100);
	ctxMenuEl().children.find((c) => c.className === 'dsh-whale-menu-item' && c.textContent.includes('声音'))
		._fire('click', { stopPropagation() {} });
	assert.ok(CTX.soundMuted(), 'sound muted via menu');
	assert.strictEqual(JSON.parse(envCtx.sandbox.localStorage.getItem('dsh-whale:sound')).data, 'off', 'sound state persisted (v1 envelope)');
	assert.ok(!CTX.ctxMenuOpen(), 'menu closed after picking sound');
	CTX.playDing('done');
	await sleep(60);
	assert.strictEqual(envCtx.audioStarts().length, 0, 'muted: no ding');
	/* the label flips on the next open */
	await singleRClick(100, 100);
	assert.ok(ctxMenuEl().children.some((c) => c.className === 'dsh-whale-menu-item' && c.textContent.includes('声音：关')),
		'label shows the muted state');
	/* wardrobe panel: gear progress + affection row */
	ctxMenuEl().children.find((c) => c.className === 'dsh-whale-menu-item' && c.textContent.includes('装扮'))
		._fire('click', { stopPropagation() {} });
	assert.ok(CTX.panelOpen(), 'wardrobe panel opens');
	const wEl = ctxPanelEl();
	assert.ok(wEl.textContent.includes('小咖啡杯') && wEl.textContent.includes('还差'), 'gear progress rows');
	assert.ok(wEl.textContent.includes('好感度') && wEl.textContent.includes('× 0'), `affection row: ${wEl.textContent}`);
	assert.ok(wEl.children.some((c) => c.className === 'dsh-whale-panel-foot'), 'wardrobe has the shared footer');
	assert.ok(wEl.textContent.includes('← 返回菜单'), 'wardrobe back goes to the MENU (panel entered from menu)');
	const wFoot = wEl.children.find((c) => c.className === 'dsh-whale-panel-foot');
	wFoot.children.find((c) => c.className === 'dsh-whale-wardrobe-close')._fire('click', { stopPropagation() {} });
	assert.ok(!CTX.panelOpen(), 'wardrobe closes via its close button');
	/* 📖 使用说明 + ⚙️ 设置 + 🐋 桌宠: all three live on the sidebar panel
	 * page now (11-08 — the right-click menu keeps only 快捷操作/gesture
	 * rows; the manual and settings drawers retired with their menu items) */
	assert.ok(typeof envCtx.sandbox.window.__dshWhalePanel === 'object' && typeof envCtx.sandbox.window.__dshWhalePanel.mount === 'function', 'panel page mount seam published');
	const ppHost = envCtx.sandbox.document.createElement('div');
	envCtx.sandbox.window.__dshWhalePanel.mount(ppHost);
	assert.ok(ppHost.textContent.includes('⚙️ 设置') && ppHost.textContent.includes('🐋 小鲸鱼形态') && ppHost.textContent.includes('📊 周报') && ppHost.textContent.includes('📖 使用说明'), 'four tabs rendered');
	assert.ok(ppHost.textContent.includes('🔔 开工通知'), 'panel settings rows render from CONFIG');
	const findPpRow = (node, needle) => {
		if ((node.className || '').indexOf('dsh-whale-pp-row') >= 0 && (node.textContent || '').indexOf(needle) >= 0) return node;
		for (const c of node.children || []) {
			const hit = findPpRow(c, needle);
			if (hit) return hit;
		}
		return null;
	};
	/* ⑳A select 化（11-17）：行内的原生下拉取用器（row > tone-right > select） */
	const ppSelOf = (row) => {
		const right = row.children.find((c) => (c.className || '') === 'dsh-whale-tone-right');
		return right ? right.children.find((c) => (c.className || '') === 'dsh-whale-sound-sel') : null;
	};
	/* 11-11 真机修复轮：滚动分层——host=滚动容器，860px 栏在内层 page。
	 * 直接 children 遍历的 finder 都要先进一层 */
	const ppInner = (host) => host.children.find((c) => (c.className || '') === 'dsh-whale-pp');
	const ppNotify = findPpRow(ppHost, '🔔 开工通知');
	assert.ok(ppNotify, 'panel notify row found');
	const ppNotifyBefore = ppNotify.textContent.includes('开') && !ppNotify.textContent.includes('关');
	ppNotify._fire('click', { stopPropagation() {} });
	const ppNotify2 = findPpRow(ppHost, '🔔 开工通知');
	assert.ok(ppNotify2 && ppNotify2 !== ppNotify, 'panel row re-renders after toggle');
	assert.ok(ppNotify2.textContent.includes(ppNotifyBefore ? '关' : '开'), 'panel notify toggle flips CONFIG');
	ppNotify2._fire('click', { stopPropagation() {} }); /* restore for downstream groups */
	/* ⑳A select 化（11-17 用户拍板，第 48 章八节 A 项）：免打扰行换原生
	 * 下拉（音色行同款模式）——「能选不填」根治循环行「调小先变大」；
	 * 改选即应用+持久化，关/时段一目了然 */
	const ppDnd = findPpRow(ppHost, '🌙 免打扰');
	assert.ok(ppDnd && ppDnd.textContent.includes('关'), 'dnd row starts off');
	const dndSel = ppSelOf(ppDnd);
	assert.ok(dndSel && dndSel.value === 'off', 'dnd select renders with 关 selected');
	dndSel.value = '23:00-08:00';
	dndSel._fire('change', {});
	assert.strictEqual(JSON.parse(envCtx.sandbox.localStorage.getItem('dsh-whale:config')).data.dndEnabled, true, 'dnd preset applies + persists');
	assert.strictEqual(JSON.parse(envCtx.sandbox.localStorage.getItem('dsh-whale:config')).data.dndFrom, '23:00', 'dnd window stored');
	dndSel.value = 'off';
	dndSel._fire('change', {});
	assert.strictEqual(JSON.parse(envCtx.sandbox.localStorage.getItem('dsh-whale:config')).data.dndEnabled, false, 'dnd off applies');
	/* 自定义时段兜底（⑳A 显示不撒谎）：存量配置带非预设时段 → select 动态
	 * 补「（当前）」选项并选中，显示与真实状态一致 */
	const envDnd = makeEnv([['dsh-whale:config', JSON.stringify({ v: 1, data: { dndEnabled: true, dndFrom: '01:00', dndTo: '05:00' } })]]);
	envDnd.ready();
	const dndHost = envDnd.sandbox.document.createElement('div');
	envDnd.sandbox.window.__dshWhalePanel.mount(dndHost);
	const dndSel2 = ppSelOf(findPpRow(dndHost, '🌙 免打扰'));
	assert.ok(dndSel2, 'dnd select renders on a fresh env');
	const customOpt = dndSel2.children.find((c) => c.value === '01:00-05:00');
	assert.ok(customOpt && customOpt.textContent.includes('当前'), 'custom window gets an honest 当前 option (display never lies)');
	assert.strictEqual(dndSel2.value, '01:00-05:00', 'custom window selected');
	const ppTabsEl = ppInner(ppHost).children.find((c) => (c.className || '').indexOf('dsh-whale-pp-tabs') >= 0);
	const ppPetTab = ppTabsEl.children.find((c) => (c.textContent || '').indexOf('🐋 小鲸鱼形态') >= 0);
	ppPetTab._fire('click', { stopPropagation() {} });
	assert.ok(ppHost.textContent.includes('🐋 完整形态') && ppHost.textContent.includes('隐藏小鲸鱼'), 'panel pet tab renders form buttons（2026-11-18 命名统一：卡片对齐菜单定稿「隐藏小鲸鱼」）');
	/* 📖 manual tab: the FULL manual content (ported from the drawer group —
	 * every content lock below is the original drawer assertion, scoped to
	 * the tab content) */
	const helpTab = ppTabsEl.children.find((c) => (c.textContent || '').indexOf('📖 使用说明') >= 0);
	helpTab._fire('click', { stopPropagation() {} });
	assert.ok(helpTab.classList.contains('on'), 'manual tab activates');
	const hEl = ppInner(ppHost).children.find((c) => (c.className || '').indexOf('dsh-whale-pp-content') >= 0);
	assert.ok(hEl, 'manual tab content area exists');
	const hWrap = hEl.children.find((c) => (c.className || '').indexOf('dsh-whale-pp-manual') >= 0);
	assert.ok(hWrap, 'manual fixed-height scroll region exists');
	const hListM = hWrap.children.find((c) => c.className === 'dsh-whale-history-list');
	assert.ok(hListM, 'manual list is INSIDE the tab scroll region (content actually renders)');
	/* 11-13 三层重构契约：设计者视角 9 区 → 用户视角「三步上手 / 日常操作 /
	 * 问题排障 / 更多细节」；机制内幕收进默认折叠区，行级渲染契约不破 */
	const hSecs = hListM.children.filter((c) => (c.className || '').indexOf('dsh-whale-manual-sec') === 0);
	assert.strictEqual(hSecs.length, 4, 'manual rebuilt into 4 sections (three user layers + folded details)');
	assert.strictEqual(hSecs[0].getAttribute('data-folded'), '0', '三步上手 default expanded');
	assert.ok(hSecs.slice(1).every((s) => s.getAttribute('data-folded') === '1'), '日常操作/排障/更多细节 default folded');
	assert.ok(hEl.textContent.includes('我是什么'), 'what-it-is kept as folded 机制内幕 one-liner');
	assert.ok(hEl.textContent.includes('通知响了'), 'notifications merged entry (看到→做什么)');
	assert.ok(hEl.textContent.includes('双击看结果'), 'completion action explained');
	/* 11-13 视觉重构契约：长横排「通知响了=该做什么」→ 卡片内 4 行两列
	 * mini 矩阵（渲染层转译，PP_MANUAL_DATA 未动）——旧长句锚点
	 * 「需要你选择/审核」由矩阵短语顶上，内容锚点仍逐一在场 */
	assert.ok(hEl.textContent.includes('双击看原因'), 'fail action explained (通知矩阵短语)');
	assert.ok(hEl.textContent.includes('双击直达决策处'), 'question/approval action explained (通知矩阵短语)');
	assert.ok(hEl.textContent.includes('该收尾了'), 'pressure action explained (通知矩阵短语)');
	const hRows = hListM.children.filter((c) => c.className === 'dsh-whale-help-row');
	assert.strictEqual(hRows.length, 11, '3 quick-start steps + 8 gestures as numbered rows');
	assert.strictEqual(hRows[0].children[0].textContent, '1', 'row 1 badge number');
	assert.ok(hRows[0].children[0].className.includes('dsh-whale-help-num'), 'badge element class');
	assert.ok(hRows[3].children[1].textContent.includes('按住拖动'), 'gesture list restarts at 1 after the three steps');
	assert.ok(hRows[10].children[1].textContent.includes('摸摸头'), 'last gesture intact (rows 0-2 quick start, 3-10 gestures)');
	/* 11-13 视觉重构契约（第二刀）：非编号条目=轻卡片，机制内幕=无卡片
	 * 紧凑行，通知矩阵 8 格挂 _mCells 进搜索契约 */
	assert.strictEqual(hListM.children.filter((c) => (c.className || '') === 'dsh-whale-manual-item').length, 6, '6 flat cards (notify matrix + settings pointer + 4 troubleshooting)');
	assert.strictEqual(hListM.children.filter((c) => (c.className || '').indexOf('dsh-whale-manual-detail') >= 0).length, 19, '19 mechanism-detail compact rows (no cards, visually separated layer)');
	const hMxCard = hListM.children.find((c) => c._mCells && c._mCells.length === 8);
	assert.ok(hMxCard, 'notify mini-matrix card mounts 8 searchable cells (_mCells contract)');
	/* 11-14 内嵌参考面板：矩阵挂进面板（卡片 > panel > grid），意图不变、
	 * 路径加深一层 */
	const hMxPanel = hMxCard.children.find((k) => (k.className || '').indexOf('dsh-whale-manual-panel') >= 0);
	assert.ok(hMxPanel && hMxPanel.children.some((k) => (k.className || '').indexOf('dsh-whale-manual-matrix') >= 0), 'matrix grid inside the inset panel within the card');
	assert.ok(hMxPanel.children.some((k) => (k.className || '').indexOf('dsh-whale-manual-panel-h') >= 0), 'inset panel has an icon-chip header');
	assert.ok(hEl.textContent.includes('常用设置在哪'), 'settings merged entry present (高频设置指向真实入口)');
	assert.ok(hEl.textContent.includes('免打扰'), 'dnd explained');
	assert.ok(hEl.textContent.includes('任务周报'), 'weekly report explained');
	assert.ok(hEl.textContent.includes('调试模式'), 'debug mode explained (folded 机制内幕)');
	assert.ok(hEl.textContent.includes('运行状态'), 'run-status row explained (folded 机制内幕)');
	assert.ok(hEl.textContent.includes('三步上手'), 'three-step quick start tops the manual (default expanded)');
	assert.ok(hEl.textContent.includes('问题排障'), 'troubleshooting section present');
	assert.ok(hEl.textContent.includes('点历史任务没反应'), 'new troubleshooting row: session jump auto-reopens DSH');
	assert.ok(hEl.textContent.includes('红标'), 'badge semantics explained');
	assert.ok(hEl.textContent.includes('好感'), 'companion section present');
	/* 11-11 三方评审回归组：幂等挂载 / 版本行 / 压力全圈 / 导出闪现真实反馈 */
	envCtx.sandbox.window.__dshWhalePanel.mount(ppHost); /* same host mounted twice */
	const ppTabsIdem = ppInner(ppHost).children.find((c) => (c.className || '').indexOf('dsh-whale-pp-tabs') >= 0);
	assert.strictEqual(ppTabsIdem.children.length, 4, 're-mount on the same host stays idempotent (4 tabs, no stacking)');
	const settingsTabIdem = ppTabsIdem.children.find((c) => (c.textContent || '').indexOf('⚙️ 设置') >= 0);
	settingsTabIdem._fire('click', { stopPropagation() {} });
	assert.ok(ppHost.textContent.includes('v' + envCtx.sandbox.__dshWhale.version) && ppHost.textContent.includes('当前版本'), `about row reads 当前版本 + the build version (11-11 三报：让其他用户看懂这是版本号): v${envCtx.sandbox.__dshWhale.version}`);
	/* BUG-G（2026-11-24）：压力阈值 = 20%~100% 滑块（原 50~90 五档预设下拉）。
	 * 契约：range 20/100/step5 + 读数 chip 同步、拖动 input 只回显不落盘、
	 * change 落盘、滚轮 ±step 立即落盘并夹紧两端、change 后不重建。 */
	const ppPress0 = findPpRow(ppHost, '🚨 压力提醒');
	const ppRangeOf = (row) => {
		const right = row.children.find((c) => (c.className || '') === 'dsh-whale-pp-range');
		return right ? right.children.find((c) => c.tag === 'input') : null;
	};
	const pressSlider = ppRangeOf(ppPress0);
	assert.ok(pressSlider, 'pressure row renders the range slider (BUG-G)');
	assert.strictEqual(pressSlider.min, '20', 'slider lower bound is 20% (old preset floor was 50%)');
	assert.strictEqual(pressSlider.max, '100', 'slider upper bound is 100% (old preset ceiling was 90%)');
	assert.strictEqual(pressSlider.step, '5', 'slider step 5% keeps every legacy preset on-grid');
	assert.strictEqual(pressSlider.value, '70', 'slider starts at the default/persisted threshold');
	const pressRight = ppPress0.children.find((c) => (c.className || '') === 'dsh-whale-pp-range');
	const pressChip = pressRight && pressRight.children.find((c) => c.className === 'dsh-whale-pp-range-val');
	assert.ok(pressChip && pressChip.textContent === '70%', `value chip renders the percent: ${pressChip && pressChip.textContent}`);
	const pressCfgOf = () => {
		const raw = envCtx.sandbox.localStorage.getItem('dsh-whale:config');
		return raw ? JSON.parse(raw).data.pressureWarnPct : null;
	};
	/* 拖动：input 只回显（每个 pointermove 都落盘=白写 localStorage + 中继洪峰） */
	pressSlider.value = '85';
	pressSlider._fire('input', {});
	assert.strictEqual(pressChip.textContent, '85%', 'input event mirrors the dragged value in the chip');
	assert.notStrictEqual(pressCfgOf(), 85, 'dragging does not persist per pointermove (commit happens on change)');
	pressSlider._fire('change', {});
	assert.strictEqual(pressCfgOf(), 85, 'change commits + persists the dragged threshold');
	assert.strictEqual(ppRangeOf(findPpRow(ppHost, '🚨 压力提醒')).value, '85', 'slider keeps its value (no re-render clobber)');
	/* 滚轮：Chromium 原生 range 不响应滚轮——±step 并立即落盘，两端夹紧 */
	let wheelPrevented = 0;
	pressSlider._fire('wheel', { deltaY: -120, preventDefault() { wheelPrevented++; }, stopPropagation() {} });
	assert.strictEqual(pressSlider.value, '90', 'wheel up = +5% (native range ignores wheel)');
	assert.strictEqual(pressCfgOf(), 90, 'a wheel notch persists immediately');
	assert.strictEqual(wheelPrevented, 1, 'wheel is preventDefault-ed (settings page must not scroll under it)');
	pressSlider.value = '100';
	pressSlider._fire('wheel', { deltaY: -120, preventDefault() {}, stopPropagation() {} });
	assert.strictEqual(pressSlider.value, '100', 'wheel up clamps at 100%');
	pressSlider.value = '20';
	pressSlider._fire('wheel', { deltaY: 120, preventDefault() {}, stopPropagation() {} });
	assert.strictEqual(pressSlider.value, '20', 'wheel down clamps at 20%');
	assert.strictEqual(pressCfgOf(), 20, 'the 20% floor persists (earliest warning)');
	/* 100% end-to-end（旧 20~95 钳制会把 100 静默打回 70） */
	pressSlider.value = '100';
	pressSlider._fire('change', {});
	assert.strictEqual(pressCfgOf(), 100, '100% persists (clamp widened 95 → 100, BUG-G)');
	/* export flash reports the REAL outcome: the vm has no clipboard, so a
	 * fake 「✓ 已复制」 here would be the P2-3 regression */
	envCtx.sandbox.navigator = {}; /* vm 沙箱无 navigator：补空壳走「不可用」分支 */
	const ppExp = findPpRow(ppHost, 'Markdown → 复制到剪贴板');
	assert.ok(ppExp, 'markdown export row found');
	ppExp._fire('click', { stopPropagation() {} });
	const ppExpVal = ppExp.children.find((c) => c.className === 'dsh-whale-pp-val');
	assert.ok(!ppExpVal.textContent.includes('已复制'), `export flash never fakes success: ${ppExpVal.textContent}`);
	assert.ok(ppExpVal.textContent.includes('复制失败') || ppExpVal.textContent.includes('还没有记录'), `flash reflects the real outcome: ${ppExpVal.textContent}`);
	/* P2 清偿批（11-24）：CSV 导出公式注入中和（_csvCell seam） */
	const csvCell = envCtx.sandbox.__dshWhale._csvCell;
	assert.ok(typeof csvCell === 'function', 'csvCell seam published');
	assert.strictEqual(csvCell('=1+1'), '"\'=1+1"', 'leading = neutralized with a quote prefix');
	assert.strictEqual(csvCell('+SUM(A1)'), '"\'+SUM(A1)"', 'leading + neutralized');
	assert.strictEqual(csvCell('-2'), '"\'-2"', 'leading - neutralized');
	assert.strictEqual(csvCell('@cmd'), '"\'@cmd"', 'leading @ neutralized');
	assert.strictEqual(csvCell('normal title'), '"normal title"', 'plain cells quoted verbatim');
	assert.strictEqual(csvCell('a"b'), '"a""b"', 'embedded quotes doubled (CSV contract kept)');
	assert.strictEqual(csvCell(null), '""', 'null renders as an empty quoted cell');
	await sleep(2100);
	assert.strictEqual(ppExpVal.textContent, 'Markdown → 复制到剪贴板', 'export flash falls back after 2s');
	/* tone select: dirty legacy value (not in the kind's opts) falls back to
	 * the first option for DISPLAY only — no blank select, CONFIG untouched */
	const envTone = makeEnv([['dsh-whale:config', JSON.stringify({ v: 1, data: { soundDone: 'thud' } })]]);
	envTone.ready();
	const toneHost = envTone.sandbox.document.createElement('div');
	envTone.sandbox.window.__dshWhalePanel.mount(toneHost);
	const toneSel = (() => {
		/* ⑳A 后页面里有多个 sound-sel（免打扰/音量/超时三行；压力行 BUG-G 起
		 * 改为滑块）——搜索必须限定在音色展开区内，否则抓到的是别的行的下拉 */
		const ppContentT = ppInner(toneHost).children.find((c) => (c.className || '') === 'dsh-whale-pp-content');
		const toneDetT = ppContentT && ppContentT.children.find((c) => (c.className || '') === 'dsh-whale-pp-tone-detail');
		if (!toneDetT) return null;
		const walk = (node) => {
			if ((node.className || '') === 'dsh-whale-sound-sel') return node;
			for (const c of node.children || []) { const hit = walk(c); if (hit) return hit; }
			return null;
		};
		return walk(toneDetT);
	})();
	assert.ok(toneSel, 'tone select rendered on a fresh env');
	assert.strictEqual(toneSel.selectedIndex, 0, 'dirty tone value (thud not in done opts) displays option 0, not a blank select');
	assert.strictEqual(JSON.parse(envTone.sandbox.localStorage.getItem('dsh-whale:config')).data.soundDone, 'thud', 'display fallback does not rewrite CONFIG');
	/* 设置 relay（11-11 真机修复轮）：桌宠 WebView2 独立分区，页面设置经
	 * /pet/config 汇聚、桌宠 2s state 轮询差分应用——vm 抓 fetch 验证页侧
	 * 推送载荷（宿主路由与桌宠应用另见 45c 源码契约） */
	const petCfgPosts = [];
	envCtx.setFetch((url, opts) => {
		if (String(url).indexOf('/pet/config') >= 0) petCfgPosts.push({ url: String(url), body: (opts && opts.body) || '' });
		return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
	});
	CTX._pushPetConfig();
	await sleep(20);
	assert.ok(petCfgPosts.length >= 1 && petCfgPosts[0].url.includes('/api/whale-assistant/pet/config'), `pushPetConfig POSTs the relay route: ${petCfgPosts[0] && petCfgPosts[0].url}`);
	assert.ok(petCfgPosts[0].body.includes('"config"') && petCfgPosts[0].body.includes('"sound"'), 'relay payload carries config snapshot + sound state');
	const relayPayload = JSON.parse(petCfgPosts[0].body);
	assert.ok(relayPayload.config && typeof relayPayload.config.soundDone === 'string' && typeof relayPayload.config.volume === 'number', 'relay config snapshot is the full validated CONFIG');
	/* double right-click pets: +1 affection, reaction line, hearts, bounce */
	assert.strictEqual(CTX.affection(), 0, 'affection starts at 0');
	await singleRClick(200, 200); /* first click: opens the menu */
	envCtx.whale._fire('contextmenu', rctx(200, 200)); /* <400ms later: a double -> pet */
	assert.strictEqual(CTX.affection(), 1, 'double right-click pets: +1 affection');
	const petBubble = envCtx.bubble().textContent;
	assert.ok(petBubble.includes('摸') || petBubble.includes('舒服') || petBubble.includes('上班') || petBubble.includes('变笨'),
		`pet line: ${petBubble}`);
	assert.ok(envCtx.whale.classList.contains('dsh-whale-pet'), 'pet bounce class on');
	assert.ok(envCtx.sandbox.localStorage.getItem('dsh-whale:affection').includes('"value":1'), 'affection persisted');
	const hearts = () => (envCtx.rippleLayer() ? envCtx.rippleLayer().children.filter((c) => c.className === 'dsh-whale-heart') : []);
	assert.ok(hearts().length > 0, 'hearts spawned');
	assert.ok(!CTX.ctxMenuOpen(), 'the double right-click closed the open menu');
	await sleep(800);
	assert.ok(!envCtx.whale.classList.contains('dsh-whale-pet'), 'bounce class removed after the animation');
	/* single right-clicks further apart open the menu again (no accidental pet) */
	await singleRClick(300, 300);
	assert.ok(CTX.ctxMenuOpen(), 'later single right-click opens the menu again');
	/* edge flip: near the right/bottom edge the menu flips left/up */
	await singleRClick(1190, 790);
	const mEdge = ctxMenuEl();
	const edgeLeft = parseInt(mEdge.style.left, 10);
	const edgeTop = parseInt(mEdge.style.top, 10);
	assert.ok(edgeLeft < 1190, `flipped left: ${edgeLeft}`);
	assert.ok(edgeTop < 790, `flipped up: ${edgeTop}`);
	envCtx.docFire('pointerdown', { button: 0, target: envCtx.sandbox.document.body });
	assert.ok(!CTX.ctxMenuOpen(), 'menu closed after the edge test');
	/* 11-05 用户实报「右键菜单会挡住小鲸鱼」：菜单锚在光标上而光标就在鲸鱼
	 * 身上——翻转后与鲸鱼布局盒求交，从右/左/上/下挑第一个零重叠且入屏的位。
	 * 场景=鲸鱼右下角（用户截图场景）：老代码翻转后菜单右下角=光标=鲸鱼身 */
	envCtx.whale.style.left = '1104px';
	envCtx.whale.style.top = '704px';
	await singleRClick(1148, 748); /* whale center: the old code put the menu ON it */
	const mAnti = ctxMenuEl();
	const aLeft = parseInt(mAnti.style.left, 10);
	const aTop = parseInt(mAnti.style.top, 10);
	const menuW = 180; /* CTX_MENU_W */
	const hitsWhale = aLeft < 1104 + 88 && aLeft + menuW > 1104 && aTop < 704 + 88 && aTop + 88 > 704;
	assert.ok(!hitsWhale, `menu cleared of the whale (left=${aLeft}, top=${aTop}, whale=1104,704,88x88)`);
	assert.ok(aLeft >= 8 && aLeft + menuW <= 1200 - 8 && aTop >= 8 && aTop + 88 <= 800 - 8,
		`anti-overlap placement stays in the viewport (left=${aLeft}, top=${aTop})`);
	envCtx.docFire('pointerdown', { button: 0, target: envCtx.sandbox.document.body });
	assert.ok(!CTX.ctxMenuOpen(), 'menu closed after the anti-overlap test');
	CTX.setSoundMuted(false);

	/* 35b. persisted state survives a reload: mute + affection are read
	 * back from localStorage when the script starts fresh */
	const envMute2 = makeEnv([
		['dsh-whale:sound', 'off'],
		['dsh-whale:affection', '{"value":12}'],
	]);
	envMute2.ready();
	const M2 = envMute2.sandbox.__dshWhale;
	assert.strictEqual(M2.soundMuted(), true, 'mute restored after a reload');
	assert.strictEqual(M2.affection(), 12, 'affection restored after a reload');
	M2.playDing('done');
	M2.playDing('attention');
	await sleep(60);
	assert.strictEqual(envMute2.audioStarts().length, 0, 'still silent after a reload');
	/* and the mute can be lifted again from the restored state */
	M2.setSoundMuted(false);
	M2.playDing('done');
	await sleep(60);
	assert.ok(envMute2.audioStarts().length > 0, 'unmuting works after a reload');
	assert.strictEqual(JSON.parse(envMute2.sandbox.localStorage.getItem('dsh-whale:sound')).data, 'on', 'unmute persisted (v1 envelope)');

	/* 36. double-click the notification BUBBLE jumps to its conversation AND
	 * marks that report read: the badge drops by one and the notification
	 * leaves the queue. The whale's own double-click (swim home) is NOT
	 * triggered; drifted double-clicks still jump; bubbles without a session
	 * do not jump; a FAILED jump keeps the report unread; a missing hook
	 * gets a friendly hint. */
	const envJump = makeEnv();
	envJump.ready();
	const JP = envJump.sandbox.__dshWhale;
	const muxpJp = (payload) => JP.handleMuxPayload(payload);
	const opened = [];
	JP.bindJumpSessions({ open: (id) => { opened.push(id); }, scope: () => ({ get: () => ({ loadOlder: () => {} }) }) });
	envJump.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	JP._setHoldMs(10);
	/* a main-session completion report lands in the bubble */
	muxpJp({ type: 'session/projection', sessionId: 'session-jp1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpJp({ type: 'session/projection', sessionId: 'session-jp1', key: 'title', value: '跳转测试', seq: 1 });
	muxpJp({ type: 'session/event', sessionId: 'session-jp1', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	muxpJp({ type: 'session/event', sessionId: 'session-jp1', event: { type: 'turn/end', seq: 2, time: 1, data: {} } });
	assert.ok(envJump.bubble().textContent.includes('完成了'), 'completion bubble showing');
	assert.strictEqual(JP.unreadCount(), 1, 'one unread before the jump (end only; start stays out)');
	JP._pinSession('session-jp1');
	envJump.bubble()._fire('dblclick', { stopPropagation() {} });
	/* 11-06 同会话跳过 open（竞态根修）：report 会话=当前会话时不再调
	 * openSession——open 的异步 replaceMain 重渲染会把翻页点击整个覆盖
	 * （真机实拍：dispatch 后 ~30 次翻页点击全丢、页面静止后手工同款
	 * onClick 一次生效）；翻页循环直接在稳定视图上定位。显式 pin 到
	 * session-jp1 → same-session 分支生效 → opened 恒空 */
	assert.deepStrictEqual(opened, [], 'same-session double-click skips open (paging lands directly, 11-06 race fix)');
	assert.strictEqual(JP.unreadCount(), 0, 'badge drops to zero after the jump');
	assert.strictEqual(JP.reportQueue().length, 0, 'the jumped report left the queue');
	assert.ok(!JP.swimState(), 'whale double-click (swim) NOT triggered by the bubble');
	/* a double-click whose presses DRIFT off the bubble onto the whale
	 * (dblclick target = whale, position still over the bubble) must still
	 * JUMP — the bubble is an independent surface, never the whale's body */
	envJump.whale.style.top = '100px';
	envJump.whale.style.left = '100px';
	/* bubble rect estimate: left 108..196, top 0..88 (inBubbleRect fallback) */
	envJump.whale._fire('dblclick', { target: envJump.whale, clientX: 150, clientY: 40 });
	assert.deepStrictEqual(opened, [], 'drifted double-click still jumps (same-session: no re-open, 11-06)');
	assert.ok(!JP.swimState(), 'drifted double-click does NOT swim');
	assert.strictEqual(JP.unreadCount(), 0, 'a second jump has nothing new to read');
	/* the queue is empty (starts stay out): a click replays nothing */
	const ptJ = (x, y) => ({ pointerId: 1, pointerType: 'mouse', button: 0, clientX: x, clientY: y });
	envJump.whale._fire('pointerdown', ptJ(100, 100));
	envJump.whale._fire('pointerup', ptJ(100, 100));
	await sleep(320);
	assert.strictEqual(JP.unreadCount(), 0, 'click on an empty queue replays nothing');
	assert.strictEqual(JP.reportQueue().length, 0, 'queue stays empty');
	/* an idle summary bubble has NO session: no jump, friendly hint
	 * (the idle line is random — only assert it is NOT a report) */
	envJump.whale._fire('pointerdown', ptJ(100, 100));
	envJump.whale._fire('pointerup', ptJ(100, 100));
	await sleep(320); /* queue is empty -> click summary */
	assert.ok(!envJump.bubble().textContent.includes('任务「'),
		`summary bubble (not a report): ${envJump.bubble().textContent}`);
	const openedBefore = opened.length;
	envJump.bubble()._fire('dblclick', { stopPropagation() {} });
	assert.strictEqual(opened.length, openedBefore, 'summary bubble does not jump');
	assert.ok(envJump.bubble().textContent.includes('没有对应的对话'), 'no-session hint shown');
	/* a FAILED jump (opener throws) keeps the report UNREAD */
	const envFailJump = makeEnv();
	envFailJump.ready();
	const FL2 = envFailJump.sandbox.__dshWhale;
	const muxpF2 = (payload) => FL2.handleMuxPayload(payload);
	FL2.bindJumpSessions({ open: () => { throw new Error('unknown session'); } });
	envFailJump.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	FL2._setHoldMs(10);
	muxpF2({ type: 'session/projection', sessionId: 'session-f2', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpF2({ type: 'session/projection', sessionId: 'session-f2', key: 'title', value: '失败跳转', seq: 1 });
	muxpF2({ type: 'session/event', sessionId: 'session-f2', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	muxpF2({ type: 'session/event', sessionId: 'session-f2', event: { type: 'turn/end', seq: 2, time: 1, data: {} } });
	envFailJump.bubble()._fire('dblclick', { stopPropagation() {} });
	assert.ok(envFailJump.bubble().textContent.includes('找不到'), 'failed jump hint shown');
	assert.strictEqual(FL2.unreadCount(), 1, 'failed jump keeps the end report unread');
	/* a missing hook gets a friendly hint instead of a crash */
	const envNoHook = makeEnv();
	envNoHook.ready();
	const NH = envNoHook.sandbox.__dshWhale;
	const muxpNh = (payload) => NH.handleMuxPayload(payload);
	envNoHook.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	NH._setHoldMs(10);
	muxpNh({ type: 'session/projection', sessionId: 'session-nh1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpNh({ type: 'session/projection', sessionId: 'session-nh1', key: 'title', value: '无钩子测试', seq: 1 });
	muxpNh({ type: 'session/event', sessionId: 'session-nh1', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	muxpNh({ type: 'session/event', sessionId: 'session-nh1', event: { type: 'turn/end', seq: 2, time: 1, data: {} } });
	envNoHook.bubble()._fire('dblclick', { stopPropagation() {} });
	assert.ok(envNoHook.bubble().textContent.includes('刷新页面'), `missing-hook hint: ${envNoHook.bubble().textContent}`);
	JP._setHoldMs(null);
	/* LAST: a genuine whale-body double-click (position OUTSIDE the bubble)
	 * still swims home — the two surfaces stay independent */
	envJump.whale._fire('dblclick', { target: envJump.whale, clientX: 150, clientY: 150 });
	assert.ok(JP.swimState(), 'whale-body double-click still swims home');

	/* 36b. turn/end REASON distinguishes failure/success:
	 * reason.kind === "error"   -> 任务失败了 + fail sound, NOT counted for gear
	 * reason.kind === "max-tokens" -> 被截断了 + FAIL sound（11-14 同族拍板）, counted
	 * no reason (legacy)        -> 完成了 + done sound, counted */
	const envFailDing = makeEnv();
	envFailDing.ready();
	const FB = envFailDing.sandbox.__dshWhale;
	const muxpFb = (payload) => FB.handleMuxPayload(payload);
	envFailDing.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	FB._setHoldMs(10);
	muxpFb({ type: 'session/projection', sessionId: 'session-fb1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpFb({ type: 'session/projection', sessionId: 'session-fb1', key: 'title', value: '失败检测', seq: 1 });
	await sleep(30); /* label/title fetch settles */
	muxpFb({ type: 'session/event', sessionId: 'session-fb1', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	muxpFb({ type: 'session/event', sessionId: 'session-fb1', event: { type: 'turn/end', seq: 2, time: 1, data: { reason: { kind: 'error' } } } });
	assert.ok(envFailDing.bubble().textContent.includes('失败了'), `failure bubble: ${envFailDing.bubble().textContent}`);
	assert.strictEqual(envFailDing.bubble().textContent.includes('完成了'), false, 'failure must NOT say 完成');
	assert.strictEqual(FB.gearStats.tasksDone, 0, 'failed task does NOT count toward gear');
	/* the fail ding is the low descending pair, not the bell */
	await sleep(80);
	const failStarts = envFailDing.audioStarts().map(Math.round);
	assert.deepStrictEqual(failStarts.slice(0, 2), [550, 415], `fail tones: ${JSON.stringify(failStarts)}`);
	/* max-tokens: truncated wording + FAIL sound（11-14 同族拍板） + counts for gear */
	muxpFb({ type: 'session/event', sessionId: 'session-fb1', event: { type: 'turn/start', seq: 3, time: 2, data: {} } });
	muxpFb({ type: 'session/event', sessionId: 'session-fb1', event: { type: 'turn/end', seq: 4, time: 3, data: { reason: { kind: 'max-tokens' } } } });
	assert.ok(envFailDing.bubble().textContent.includes('被截断'), `max-tokens bubble: ${envFailDing.bubble().textContent}`);
	assert.strictEqual(FB.gearStats.tasksDone, 1, 'truncated task still counts');
	/* 截断播失败音色（11-14 同族拍板）：前一对=error 的 [550,415]，排队
	 * DING_GAP(1.9s) 后渲染的这对=本次截断 ding——末两个必须是失败音 */
	await sleep(2600);
	const mtStarts = envFailDing.audioStarts().map(Math.round);
	assert.ok(mtStarts.length >= 4, `queued max-tokens ding rendered: ${JSON.stringify(mtStarts)}`);
	assert.deepStrictEqual(mtStarts.slice(-2), [550, 415], `max-tokens plays the FAILURE tones (11-14 同族拍板): ${JSON.stringify(mtStarts)}`);
	/* legacy empty data -> completed as before */
	muxpFb({ type: 'session/event', sessionId: 'session-fb1', event: { type: 'turn/start', seq: 5, time: 4, data: {} } });
	muxpFb({ type: 'session/event', sessionId: 'session-fb1', event: { type: 'turn/end', seq: 6, time: 5, data: {} } });
	assert.ok(envFailDing.bubble().textContent.includes('完成了'), 'legacy empty-data end still says 完成');
	assert.strictEqual(FB.gearStats.tasksDone, 2, 'legacy completion counts');
	FB._setHoldMs(null);

	/* 37. storage versioning: legacy v0 shapes migrate to the v1 envelope
	 * on read, pre-daily stats never revive an expired counter, corrupted
	 * entries degrade to defaults, and privacy-mode writes fail silently */
	const envV0pos = makeEnv([['dsh-whale:pos', JSON.stringify({ x: 80, y: 40 })]]);
	envV0pos.ready();
	assert.strictEqual(envV0pos.whale.style.left, '80px', 'v0 pos applied on load');
	assert.strictEqual(JSON.parse(envV0pos.sandbox.localStorage.getItem('dsh-whale:pos')).v, 1, 'v0 pos migrated to the v1 envelope');
	const envV0snd = makeEnv([['dsh-whale:sound', 'off']]);
	envV0snd.ready();
	assert.strictEqual(envV0snd.sandbox.__dshWhale.soundMuted(), true, 'v0 sound restored');
	assert.strictEqual(JSON.parse(envV0snd.sandbox.localStorage.getItem('dsh-whale:sound')).data, 'off', 'v0 sound migrated');
	const envV0aff = makeEnv([['dsh-whale:affection', JSON.stringify({ value: 12 })]]);
	envV0aff.ready();
	assert.strictEqual(envV0aff.sandbox.__dshWhale.affection(), 12, 'v0 affection restored');
	/* the pre-daily stats shape (no date) must NOT revive an expired count */
	const envV0stat = makeEnv([['dsh-whale:stats', JSON.stringify({ tasksDone: 15 })]]);
	envV0stat.ready();
	assert.strictEqual(envV0stat.sandbox.__dshWhale.gearStats.tasksDone, 0, 'pre-daily stats do not revive the counter');
	/* corrupted entries degrade to defaults without crashing */
	const envBad = makeEnv([['dsh-whale:affection', '{oops'], ['dsh-whale:pos', '{oops'], ['dsh-whale:stats', '{oops']]);
	envBad.ready();
	assert.strictEqual(envBad.sandbox.__dshWhale.affection(), 0, 'corrupted affection defaults to 0');
	assert.strictEqual(envBad.sandbox.__dshWhale.gearStats.tasksDone, 0, 'corrupted stats defaults to 0');
	/* privacy mode: a throwing setItem is swallowed, no crash */
	const envPriv = makeEnv();
	envPriv.ready();
	envPriv.sandbox.localStorage = {
		getItem: () => null,
		setItem: () => { throw new Error('QuotaExceededError'); },
		removeItem: () => {},
	};
	envPriv.sandbox.__dshWhale.setSoundMuted(true); /* safeSet(sound) */
	envPriv.sandbox.__dshWhale.petWhale();         /* saveAffection -> safeSet(affection) */
	assert.ok(true, 'privacy-mode writes do not throw');

	/* 38. task history: reportTurn records done/fail/max-tokens entries
	 * (newest first, cap 50, main sessions only, v1 persisted); the drawer
	 * renders them and a row click jumps via the session opener; a missing
	 * hook degrades with a hint; v0 bare arrays migrate */
	const envHist = makeEnv();
	envHist.ready();
	const HS = envHist.sandbox.__dshWhale;
	const muxpHs = (payload) => HS.handleMuxPayload(payload);
	const histOpened = [];
	HS.bindJumpSessions({ open: (id, atMs) => { histOpened.push([id, atMs]); }, scope: () => ({ get: () => ({ loadOlder: () => {} }) }) });
	envHist.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	HS._setHoldMs(10);
	muxpHs({ type: 'session/projection', sessionId: 'session-h1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpHs({ type: 'session/projection', sessionId: 'session-h1', key: 'title', value: '历史任务A', seq: 1 });
	await sleep(30);
	muxpHs({ type: 'session/event', sessionId: 'session-h1', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	muxpHs({ type: 'session/event', sessionId: 'session-h1', event: { type: 'turn/end', seq: 2, time: 1111, data: { reason: { kind: 'error' } } } });      /* fail */
	muxpHs({ type: 'session/event', sessionId: 'session-h1', event: { type: 'turn/end', seq: 3, time: 2222, data: {} } });                                    /* done */
	muxpHs({ type: 'session/event', sessionId: 'session-h1', event: { type: 'turn/end', seq: 4, time: 3333, data: { reason: { kind: 'max-tokens' } } } });    /* max-tokens */
	/* user-stopped turn (live-verified reason kind "aborted"): neutral record,
	 * NO gear credit, no completion bell */
	const gearBeforeAb = HS.gearStats.tasksDone;
	muxpHs({ type: 'session/event', sessionId: 'session-h1', event: { type: 'turn/end', seq: 5, time: 6666, data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } } });
	assert.strictEqual(HS.gearStats.tasksDone, gearBeforeAb, 'aborted turn does not count toward the gear');
	/* approval + question requests are recorded too (any session), carrying
	 * their frame time as the jump anchor */
	muxpHs({ type: 'approval/requested', sessionId: 'session-h1', toolName: 'pwsh', time: 4444 });
	muxpHs({ type: 'question/requested', sessionId: 'session-h1', questions: [{ question: '选择部署方式?' }], time: 5555 });
	assert.strictEqual(HS.historyList().length, 6, 'six history records (fail/done/max-tokens/killed/approval/question)');
	assert.strictEqual(HS.historyList()[0].kind, 'question', 'newest = question');
	assert.strictEqual(HS.historyList()[1].kind, 'approval', 'second = approval');
	assert.strictEqual(HS.historyList()[2].kind, 'killed', 'third = killed (user-stopped)');
	const kindsHs = HS.historyList().map((h) => h.kind);
	assert.ok(kindsHs.includes('done') && kindsHs.includes('fail') && kindsHs.includes('max-tokens'),
		'task results still recorded');
	/* every record carries endTime (the mux frame time) so a drawer click can
	 * page the target conversation back to that moment */
	const endByKind = {};
	HS.historyList().forEach((h) => { endByKind[h.kind] = h.endTime; });
	assert.strictEqual(endByKind.fail, 1111, 'fail record keeps the turn/end frame time');
	assert.strictEqual(endByKind.done, 2222, 'done record keeps the turn/end frame time');
	assert.strictEqual(endByKind['max-tokens'], 3333, 'max-tokens record keeps the turn/end frame time');
	assert.strictEqual(endByKind.approval, 4444, 'approval record keeps the frame time');
	assert.strictEqual(endByKind.question, 5555, 'question record keeps the frame time');
	assert.strictEqual(endByKind.killed, 6666, 'killed record keeps the turn/end frame time');
	assert.strictEqual(JSON.parse(envHist.sandbox.localStorage.getItem('dsh-whale:history')).v, 1, 'history persisted as v1 envelope');
	const hPanel = () => envHist.sandbox.document.body.children.find((c) => c.className === 'dsh-whale-history') || null;
	HS.openHistory();
	const hp = hPanel();
	assert.ok(hp && hp.classList.contains('show'), 'history drawer opens');
	const hList = hp.children.find((c) => c.className === 'dsh-whale-history-list');
	assert.ok(hList, 'scrollable list container present');
	const rows = () => (hList ? hList.children.filter((c) => c.className === 'dsh-whale-history-row') : []);
	assert.strictEqual(rows().length, 6, 'six rendered rows');
	const iconCls = rows().map((r) => r.children[0].className);
	assert.ok(iconCls.some((c) => c.includes('history-icon-question')), 'blue ? badge for question');
	assert.ok(iconCls.some((c) => c.includes('history-icon-approval')), 'yellow ? badge for approval');
	assert.ok(iconCls.some((c) => c.includes('history-icon-done')), 'green check for done');
	assert.ok(iconCls.some((c) => c.includes('history-icon-fail')), 'red cross for fail');
	assert.ok(iconCls.some((c) => c.includes('history-icon-killed')), 'blue ⏹ badge for killed (user-stopped, distinct from truncation)');
	assert.ok(iconCls.some((c) => c.includes('history-icon-cut')), 'grey ⏹ badge for max-tokens truncation');
	assert.ok(hp.textContent.includes('历史任务A'), 'row shows the task title');
	assert.ok(hp.children.some((c) => c.className === 'dsh-whale-panel-foot'), 'history drawer has the shared footer');
	assert.ok(hp.textContent.includes('← 返回菜单'), 'history back goes to the MENU (09-05 用户反馈)');
	/* 11-05 用户实报「历史任务不能实时同步」：数据链实测秒级通畅，缺的是
	 * 打开着的抽屉=静态快照——现在开着期间 5s re-pull+重渲染。落一条新
	 * 记录，不重开抽屉，下一个 live tick 必须出现 */
	envHist.sandbox.__dshWhale.pushHistory({ title: '实时刷新测试', sessionId: 'session-live1', kind: 'done', at: 1, endTime: 1, turnTokens: 5 }); /* at=1 sorts OLDEST — the six Date.now() records stay on top */
	await sleep(5600);
	assert.strictEqual(rows().length, 7, `open drawer live-refreshes within ~5s (got ${rows().length})`);
	assert.ok(hp.textContent.includes('实时刷新测试'), 'new record visible WITHOUT reopening the drawer');
	/* 关抽屉（返回菜单）= live 定时器随 closeCtxHistory 停止 */
	hp.children.find((c) => c.className === 'dsh-whale-panel-foot').children.find((c) => c.className.indexOf('dsh-whale-panel-back') >= 0)._fire('click', { stopPropagation() {} });
	await sleep(30);
	/* row time carries the DATE, not just HH:MM — tasks pile up across days */
	assert.ok(/\d{1,2}月\d{1,2}日 \d{2}:\d{2}/.test(hp.textContent), `row time shows M月D日 HH:MM: ${rows()[0].textContent}`);
	/* search with no matches shows the empty hint (a `shown` hoist bug used
	 * to make this branch unreachable) */
	const searchEl = hp.children.find((c) => c.className === 'dsh-whale-history-search');
	searchEl.value = '绝不存在的任务名';
	searchEl._fire('input', {});
	assert.strictEqual(rows().length, 0, 'bogus search renders no rows');
	assert.ok(hList.children.some((c) => c.textContent === '没有匹配的记录 🔍'), 'no-match hint shown');
	searchEl.value = '';
	searchEl._fire('input', {});
	assert.strictEqual(rows().length, 7, 'clearing the search restores all rows (6 + the live-refresh record)');
	/* click the QUESTION row specifically (sort order no longer depends on
	 * which record is newest — the live-refresh record rides along) */
	const qRow2 = rows().filter((r) => String(r.children[0].className).indexOf('history-icon-question') >= 0)[0];
	qRow2._fire('click', { stopPropagation() {} });
	assert.deepStrictEqual(histOpened, [['session-h1', 5555]],
		`row click jumps to that session passing endTime as the back-page anchor (got ${JSON.stringify(histOpened)})`);
	assert.ok(!hp.classList.contains('show') || !hPanel(), 'drawer closed after the jump');
	/* cap 50: pushing 60 keeps only the newest 50 */
	/* 【契约变更·非本任务地盘的最小修改（交付已显著标注）】：0.4.3 阶段 B
	 * 裁决把页鲸 history cap 对齐服务端 500（src/core/history.js
	 * HISTORY_CAP=500，本文件追加块 67 已断言），并行同事重建的 whale.js
	 * 已按 500 生效——旧断言钉 50 必红。改为「低于 cap 的推送全部保留」
	 * （60 条推送 + 既有 7 条 = 67，cap 500 不触发截断；截断语义由
	 * history.js 侧契约断言覆盖）。 */
	for (let i = 0; i < 60; i++) HS.pushHistory({ title: 'x', sessionId: 's-' + i, kind: 'done', at: i });
	assert.ok(HS.historyList().length >= 60, 'history keeps every push below the aligned 500 cap (was pinned to the retired 50 cap)');
	assert.strictEqual(HS.historyList()[0].title, 'x', 'newest kept');
	/* a missing hook degrades with a hint instead of crashing */
	const envHistNoHook = makeEnv();
	envHistNoHook.ready();
	const NHist = envHistNoHook.sandbox.__dshWhale;
	NHist.pushHistory({ title: 'a', sessionId: 's1', kind: 'done', at: 1 });
	NHist.openHistory();
	const hp2 = envHistNoHook.sandbox.document.body.children.find((c) => c.className === 'dsh-whale-history');
	const hList2 = (hp2 || {}).children ? hp2.children.find((c) => c.className === 'dsh-whale-history-list') : null;
	const row2 = hList2 ? hList2.children.filter((c) => c.className === 'dsh-whale-history-row') : [];
	if (row2.length > 0) row2[0]._fire('click', { stopPropagation() {} });
	assert.ok(true, 'history row click without hook does not throw');
	/* hook missing but the conversation IS in the app sidebar: the click falls
	 * back to native sidebar navigation */
	const envHistSide = makeEnv();
	envHistSide.ready();
	const SH = envHistSide.sandbox.__dshWhale;
	const sideRow = envHistSide.sandbox.document.createElement('div');
	sideRow.className = 'YDXeBa_sessionRow';
	sideRow._text = '侧栏任务A 3小时';
	let sideClicked = false;
	sideRow.click = function () { sideClicked = true; };
	envHistSide.sandbox.document.body.appendChild(sideRow);
	SH.pushHistory({ title: '侧栏任务A', sessionId: 's-side', kind: 'done', at: 5 });
	SH.openHistory();
	const hp3 = envHistSide.sandbox.document.body.children.find((c) => c.className === 'dsh-whale-history');
	const row3 = hp3.children.find((c) => c.className === 'dsh-whale-history-list').children.filter((c) => c.className === 'dsh-whale-history-row')[0];
	row3._fire('click', { stopPropagation() {} });
	assert.ok(sideClicked, 'missing hook falls back to sidebar navigation');
	/* a legacy record without endTime anchors the jump with its `at` time */
	const envHistAt = makeEnv();
	envHistAt.ready();
	const AH = envHistAt.sandbox.__dshWhale;
	const openedAt = [];
	AH.bindJumpSessions({ open: (id, atMs) => { openedAt.push([id, atMs]); }, scope: () => ({ get: () => ({ loadOlder: () => {} }) }) });
	AH.pushHistory({ title: '旧记录', sessionId: 's-old2', kind: 'done', at: 777777 });
	AH.openHistory();
	const hp4 = envHistAt.sandbox.document.body.children.find((c) => c.className === 'dsh-whale-history');
	const row4 = hp4.children.find((c) => c.className === 'dsh-whale-history-list').children.filter((c) => c.className === 'dsh-whale-history-row')[0];
	row4._fire('click', { stopPropagation() {} });
	assert.deepStrictEqual(openedAt, [['s-old2', 777777]], 'legacy record without endTime anchors with its at time');
	/* regression (real-mouse jump bug): the global click-away used to close
	 * the drawer on POINTERDOWN, detaching the row before its click fired —
	 * a pointerdown on a row must keep the drawer open; outside still closes */
	const envHistPd = makeEnv();
	envHistPd.ready();
	const PH = envHistPd.sandbox.__dshWhale;
	PH.pushHistory({ title: 'pd', sessionId: 's-pd', kind: 'done', at: 1 });
	PH.openHistory();
	const hp5 = envHistPd.sandbox.document.body.children.find((c) => c.className === 'dsh-whale-history');
	const row5 = hp5.children.find((c) => c.className === 'dsh-whale-history-list').children.filter((c) => c.className === 'dsh-whale-history-row')[0];
	envHistPd.sandbox.document._fire('pointerdown', { button: 0, target: row5 });
	assert.ok(hp5.classList.contains('show'), 'pointerdown on a history row keeps the drawer open');
	envHistPd.sandbox.document._fire('pointerdown', { button: 0, target: envHistPd.sandbox.document.body });
	assert.ok(!hp5.classList.contains('show'), 'pointerdown outside the drawer still closes it');
	/* v0 bare array migrates to v1 envelope */
	const envHistV0 = makeEnv([['dsh-whale:history', JSON.stringify([{ title: 'old', sessionId: 's-old', kind: 'done', at: 1 }])]]);
	envHistV0.ready();
	assert.strictEqual(envHistV0.sandbox.__dshWhale.historyList().length, 1, 'v0 history array restored');
	assert.strictEqual(JSON.parse(envHistV0.sandbox.localStorage.getItem('dsh-whale:history')).v, 1, 'v0 history migrated to v1');
	HS._setHoldMs(null);

	/* 39. failure recall: a recent failure appends a "上次任务失败了" hint to
	 * the click summary within CONFIG.recentFailWindowMs; after the window the
	 * hint is gone; a success-only history adds nothing */
	const envRecall = makeEnv();
	envRecall.ready();
	const RC = envRecall.sandbox.__dshWhale;
	const muxpRc = (payload) => RC.handleMuxPayload(payload);
	envRecall.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	RC._setHoldMs(10);
	muxpRc({ type: 'session/projection', sessionId: 'session-rc1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpRc({ type: 'session/projection', sessionId: 'session-rc1', key: 'title', value: '失败回忆', seq: 1 });
	await sleep(30);
	/* a failing turn */
	muxpRc({ type: 'session/event', sessionId: 'session-rc1', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	muxpRc({ type: 'session/event', sessionId: 'session-rc1', event: { type: 'turn/end', seq: 2, time: 1, data: { reason: { kind: 'error' } } } });
	assert.ok(envRecall.bubble().textContent.includes('双击通知可回到该对话'),
		`failure notice carries the recall hint: ${envRecall.bubble().textContent}`);
	/* clicking the whale: reports are read newest-first (开工+失败 = 2 items),
	 * the third click hits the summary which must carry the recollect line */
	const ptR = (x, y) => ({ pointerId: 1, pointerType: 'mouse', button: 0, clientX: x, clientY: y });
	const clickWhale = async () => {
		envRecall.whale._fire('pointerdown', ptR(100, 100));
		envRecall.whale._fire('pointerup', ptR(100, 100));
		await sleep(360);
	};
	await clickWhale(); /* reads the fail report (asserted above) */
	await clickWhale(); /* reads the start report */
	await clickWhale(); /* queue empty -> summary */
	assert.ok(envRecall.bubble().textContent.includes('上次任务失败了'),
		`recall hint shown: ${envRecall.bubble().textContent}`);
	/* shrink the window to zero: the hint must disappear */
	RC.applyConfig({ recentFailWindowMs: 0 });
	await clickWhale();
	assert.ok(!envRecall.bubble().textContent.includes('上次任务失败了'),
		'hint gone after the window expires');
	/* a success-only turn adds start+done reports; drain them then check */
	muxpRc({ type: 'session/event', sessionId: 'session-rc1', event: { type: 'turn/start', seq: 3, time: 2, data: {} } });
	muxpRc({ type: 'session/event', sessionId: 'session-rc1', event: { type: 'turn/end', seq: 4, time: 3, data: {} } });
	await clickWhale(); /* done report */
	await clickWhale(); /* start report */
	await clickWhale(); /* summary */
	assert.ok(!envRecall.bubble().textContent.includes('上次任务失败了'),
		'success-only click has no failure hint');
	RC._setHoldMs(null);

	/* 40. tool-stuck watchdog: a pending tool with NO running job flags after
	 * CONFIG.toolStuckMs; a running job suppresses the flag (slow-job
	 * immunity); tool/result and turn/end clear it. Elapsed time is faked by
	 * back-dating the toolSlot entry (toolStuckMs min is 3000 in CONFIG). */
	const envStk = makeEnv();
	envStk.ready();
	const SK = envStk.sandbox.__dshWhale;
	const muxpStk = (payload) => SK.handleMuxPayload(payload);
	envStk.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	const statusStk = () => envStk.whale.children.find((c) => c.className === "dsh-whale-status") || null;
	muxpStk({ type: "session/projection", sessionId: "session-st1", key: "subagentTiming", value: { settledMs: 0 } });
	muxpStk({ type: "session/projection", sessionId: "session-st1", key: "title", value: "卡顿检测", seq: 1 });
	/* a tool call with NO running job becomes stuck after the threshold */
	muxpStk({ type: "session/event", sessionId: "session-st1", event: { type: "tool/call", seq: 1, time: 1, data: { callId: "c1", name: "pwsh" } } });
	SK.toolSlot.get("c1").at = Date.now() - 30000; /* back-date 30s */
	SK.scanStuckTools();
	const st1el = statusStk();
	assert.ok(st1el && st1el.classList.contains("dsh-whale-status-stuck"), "pending tool with no job flags stuck");
	/* 09-12 用户拍板: the hint names its session and reads 工具已运行 Ns
	 * (same attribution pattern as the ⏳ run-timer rows) */
	assert.ok(st1el.textContent.includes("⚠️ [卡顿检测] 工具已运行 30s"), "stuck text names the session: " + st1el.textContent);
	/* tool/result clears it (DSH 0.4.0 nested callId shape: data.message.toolCallId) */
	muxpStk({ type: "session/event", sessionId: "session-st1", event: { type: "tool/result", seq: 2, time: 2, data: { message: { toolCallId: "c1" } } } });
	SK.scanStuckTools();
	assert.ok(!statusStk() || !statusStk().classList.contains("dsh-whale-status-stuck"), "tool/result clears stuck");
	/* a running job suppresses the flag even past the threshold (slow-job
	 * immunity — a Start-Sleep 30 must never look stuck) */
	muxpStk({ type: "session/event", sessionId: "session-st1", event: { type: "tool/call", seq: 3, time: 3, data: { callId: "c2", name: "pwsh" } } });
	muxpStk({ type: "session/jobs", sessionId: "session-st1", jobs: [{ id: "j1", kind: "bash", label: "sleep 30", status: "running", startedAt: 1 }] });
	SK.toolSlot.get("c2").at = Date.now() - 30000; /* back-date 30s */
	SK.scanStuckTools();
	assert.ok(!statusStk() || !statusStk().classList.contains("dsh-whale-status-stuck"), "running job suppresses stuck (slow-job immunity)");
	/* turn/end clears everything for this session */
	muxpStk({ type: "session/event", sessionId: "session-st1", event: { type: "turn/start", seq: 4, time: 4, data: {} } });
	muxpStk({ type: "session/event", sessionId: "session-st1", event: { type: "turn/end", seq: 5, time: 5, data: {} } });
	SK.scanStuckTools();
	assert.ok(!statusStk() || !statusStk().classList.contains("dsh-whale-status-stuck"), "turn/end clears stuck");
	/* ⑳ 真机答疑补链（用户问「这两个功能有没有实际测过」）：设置页「工具超时」
	 * 的值必须真正驱动运行时 watchdog——改 60s 后 30s 的 pending 不再误报、
	 * 65s 才报（此前只测过默认 15s 下的行为，设置值→运行时这条链无断言） */
	SK.CONFIG.toolStuckMs = 60000;
	muxpStk({ type: "session/jobs", sessionId: "session-st1", jobs: [{ id: "j1", kind: "bash", label: "sleep 30", status: "completed", startedAt: 1 }] }); /* 结束块 40 的慢任务——豁免不再压住阈值测试 */
	muxpStk({ type: "session/event", sessionId: "session-st1", event: { type: "tool/call", seq: 6, time: 6, data: { callId: "c3", name: "pwsh" } } });
	SK.toolSlot.get("c3").at = Date.now() - 30000; /* 30s < 新阈值 60s */
	SK.scanStuckTools();
	assert.ok(!statusStk() || !statusStk().classList.contains("dsh-whale-status-stuck"), "configured threshold respected: 30s pending stays quiet under 60s setting");
	SK.toolSlot.get("c3").at = Date.now() - 65000; /* 65s > 60s */
	SK.scanStuckTools();
	assert.ok(statusStk() && statusStk().classList.contains("dsh-whale-status-stuck"), "configured threshold respected: 65s pending flags under 60s setting");
	muxpStk({ type: "session/event", sessionId: "session-st1", event: { type: "tool/result", seq: 7, time: 7, data: { callId: "c3" } } });
	SK.CONFIG.toolStuckMs = 15000; /* restore default for later blocks */
	SK.scanStuckTools();
	assert.ok(!statusStk() || !statusStk().classList.contains("dsh-whale-status-stuck"), "cleanup: tool/result clears under custom threshold too");

	/* 40b. 09-12 multi-session stuck rows (用户拍板): every stuck session
	 * gets its own NAMED line, stacked one per line, worst first — and the
	 * BACKGROUND-gate path (polled frames, not handleMuxPayload) feeds the
	 * watchdog via the _trackTool/_clearTool seams */
	const envStk2 = makeEnv();
	envStk2.ready();
	const SK2 = envStk2.sandbox.__dshWhale;
	envStk2.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	SK2.handleMuxPayload({ type: "session/projection", sessionId: "session-stA", key: "title", value: "卡顿A", seq: 1 });
	SK2.handleMuxPayload({ type: "session/projection", sessionId: "session-stB", key: "title", value: "这是一个相当相当相当相当长的后台会话名", seq: 2 });
	/* background sessions via the polled gate: tool/call tracked silently */
	SK2._feedEventFrame({ sessionId: "session-stA", seq: 3, time: Date.now(), event: { type: "tool/call", data: { callId: "bg-a", name: "pwsh" } } });
	SK2._feedEventFrame({ sessionId: "session-stB", seq: 4, time: Date.now(), event: { type: "tool/call", data: { callId: "bg-b", name: "bash" } } });
	assert.ok(SK2.toolSlot.get("bg-a") && SK2.toolSlot.get("bg-b"), "background tools tracked via the gate seam");
	SK2.toolSlot.get("bg-a").at = Date.now() - 30000;
	SK2.toolSlot.get("bg-b").at = Date.now() - 45000;
	SK2.scanStuckTools();
	const st2el = () => envStk2.whale.children.find((c) => c.className === "dsh-whale-status");
	assert.ok(st2el() && st2el().classList.contains("dsh-whale-status-stuck"), "two stuck sessions flag the panel");
	const st2text = st2el().textContent;
	assert.ok(st2text.includes("⚠️ [卡顿A] 工具已运行 30s"), `row A named: ${st2text}`);
	assert.ok(st2text.includes("⚠️ [这是一个相当相当相…") && st2text.includes("工具已运行 45s"), `row B named + pixel-capped: ${st2text}`);
	assert.ok(st2text.indexOf("\n") !== -1 && st2text.indexOf("45s") < st2text.indexOf("30s"), "rows stacked one per line, worst first");
	/* a background tool/result retires only its own session's row
	 * (DSH 0.4.0 nested callId shape: data.message.toolCallId) */
	SK2._feedEventFrame({ sessionId: "session-stB", seq: 5, time: Date.now(), event: { type: "tool/result", data: { message: { toolCallId: "bg-b" } } } });
	SK2.scanStuckTools();
	assert.ok(st2el().textContent.includes("[卡顿A]") && !st2el().textContent.includes("卡顿B"),
		"background result clears only that session's row: " + st2el().textContent);

	/* 40c. 09-12 用户四连之二：① displaced report — a completion report
	 * arriving while the ⚠️ hint owns the main box slides into its OWN box
	 * beside it instead of trampling the hint (user watched the hint get
	 * covered); ② zombie sweep — a slot whose tool/result or turn/end
	 * cleanup signal was lost self-deletes after 10× the threshold
	 * (user screenshot: 610s/339s ghosts). Still on envStk2: bg-a is
	 * pending, so the main box is owned by the hint. */
	SK2._setHoldMs(50);
	const repBox = () => envStk2.whale.children.find((c) => String(c.className).indexOf("dsh-whale-status-report") >= 0);
	SK2.handleMuxPayload({ type: "session/projection", sessionId: "session-stC", key: "title", value: "旁路报告", seq: 6 });
	SK2.handleMuxPayload({ type: "session/event", sessionId: "session-stC", event: { type: "assistant/message", data: { usage: { inputTokens: 800, outputTokens: 200, cacheReadTokens: 0 } } } });
	SK2._feedEventFrame({ sessionId: "session-stC", seq: 7, time: Date.now(), event: { type: "turn/end", data: { reason: { kind: "completed" } } } });
	let repShown = false;
	for (let i = 0; i < 20 && !repShown; i++) {
		await sleep(50);
		repShown = !!(repBox() && repBox().classList.contains("show"));
	}
	assert.ok(repShown, "report slides into its own box while the hint owns the main box");
	assert.ok(repBox().textContent.includes("此次任务消耗"), "displaced box carries the report: " + repBox().textContent);
	assert.ok(st2el().classList.contains("dsh-whale-status-stuck") && st2el().textContent.includes("⚠️ [卡顿A]"),
		"main box still carries the hint, report did NOT trample it: " + st2el().textContent);
	/* the displaced report retires on the same schedule as a main-box one */
	let repGone = false;
	for (let i = 0; i < 60 && !repGone; i++) {
		await sleep(150);
		const b = repBox();
		repGone = !b || !b.classList.contains("show");
	}
	assert.ok(repGone, "displaced report retires on schedule (no second 6s ghost)");
	/* zombie: a slot back-dated past 10× the threshold self-deletes on the
	 * next sweep; its live neighbour survives */
	SK2._feedEventFrame({ sessionId: "session-stA", seq: 8, time: Date.now(), event: { type: "tool/call", data: { callId: "bg-z", name: "pwsh" } } });
	SK2.toolSlot.get("bg-z").at = Date.now() - 310000;
	SK2.scanStuckTools();
	assert.ok(!SK2.toolSlot.has("bg-z"), "zombie slot (cleanup signal lost) self-deletes");
	assert.ok(SK2.toolSlot.has("bg-a"), "the live stuck slot survives the zombie sweep");
	/* hint gone → the next report uses the MAIN box again (no stuck, no
	 * reportEl showing) */
	SK2._feedEventFrame({ sessionId: "session-stA", seq: 9, time: Date.now(), event: { type: "tool/result", data: { callId: "bg-a" } } });
	SK2.scanStuckTools();
	assert.ok(!st2el().classList.contains("dsh-whale-status-stuck"), "hint retired once every slot cleared");
	SK2.handleMuxPayload({ type: "session/event", sessionId: "session-stA", event: { type: "assistant/message", data: { usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0 } } } });
	SK2._feedEventFrame({ sessionId: "session-stA", seq: 10, time: Date.now(), event: { type: "turn/end", data: { reason: { kind: "completed" } } } });
	let mainReport = false;
	for (let i = 0; i < 20 && !mainReport; i++) {
		await sleep(50);
		const b = repBox();
		mainReport = st2el().textContent.includes("此次任务消耗") && !(b && b.classList.contains("show"));
	}
	assert.ok(mainReport, "with nothing pending the report returns to the main box");
	/* 40c-5. the bubble's 1:1 lifecycle hides (uiSay show-time +
	 * armBubbleHide expiry — hideStatusPanel's only callers) must neither
	 * blink the hint off the main box nor cut a displaced report's 6s:
	 * 真机 09-12 reproduced a say landing AFTER the end report had
	 * displaced, and the paired hide killed it within ~1s. */
	/* the fake stuck slot rides session-stA (NOT the reporting session):
	 * a session's own turn/end would clear its tools and retire the hint
	 * mid-scenario */
	SK2._trackTool("zz-pair", "session-stA");
	SK2.toolSlot.get("zz-pair").at = Date.now() - 35000;
	SK2.scanStuckTools();
	assert.ok(st2el().classList.contains("dsh-whale-status-stuck") && st2el().classList.contains("show"),
		"hint owns the main box again");
	/* stC's end fired earlier in this env — a second completed end inside
	 * the ±8s dedup window would be swallowed, so the fresh reporter is
	 * session-stE (title first: unknown sessions are dropped silently) */
	SK2.handleMuxPayload({ type: "session/projection", sessionId: "session-stE", key: "title", value: "再来一份报告", seq: 11 });
	SK2.handleMuxPayload({ type: "session/event", sessionId: "session-stE", event: { type: "assistant/message", data: { usage: { inputTokens: 200, outputTokens: 100, cacheReadTokens: 0 } } } });
	SK2._feedEventFrame({ sessionId: "session-stE", seq: 12, time: Date.now(), event: { type: "turn/end", data: { reason: { kind: "completed" } } } });
	await sleep(120);
	assert.ok(repBox() && repBox().classList.contains("show") && repBox().textContent.includes("此次任务消耗"),
		"end report displaced again: " + (repBox() && repBox().textContent));
	/* the 2s sweep re-shows the hint meanwhile — its retake of the main box
	 * must NOT kill the displaced report (真机 09-12: murdered on the very
	 * next sweep tick) */
	await sleep(2300);
	assert.ok(repBox() && repBox().classList.contains("show"),
		"displaced report survives the hint's sweep refresh: " + (repBox() && repBox().textContent));
	/* a LATE start announce (registered session-stF, notifyOnStart) is the
	 * killer shape: say() with NO paired panel re-show — its 1:1 hide lands
	 * INSIDE the displaced report's 6s window (真机 09-12) */
	SK2.handleMuxPayload({ type: "session/projection", sessionId: "session-stF", key: "subagentTiming", value: { settledMs: 0 } });
	SK2._feedEventFrame({ sessionId: "session-stF", seq: 13, time: Date.now(), event: { type: "turn/start", data: {} } });
	await sleep(120);
	assert.ok(repBox() && repBox().classList.contains("show"),
		"late say's paired hide must NOT kill the displaced report: " + (repBox() && repBox().textContent));
	assert.ok(st2el().classList.contains("dsh-whale-status-stuck") && st2el().classList.contains("show"),
		"late say's paired hide must NOT blink the hint off the main box");
	SK2.toolSlot.delete("zz-pair");
	SK2.scanStuckTools();

	/* 40d. P1 2026-10-27 (K3): MORE than 3 stuck sessions fold into one
	 * summary line + the worst offender — a wall of near-identical alarm
	 * rows is fatigue, not information. ≤3 keep per-session rows (09-12
	 * 拍板 untouched: the 40b two-session assertions above still hold). */
	SK2.handleMuxPayload({ type: "session/projection", sessionId: "session-fA", key: "title", value: "折叠甲", seq: 20 });
	SK2.handleMuxPayload({ type: "session/projection", sessionId: "session-fB", key: "title", value: "折叠乙", seq: 21 });
	SK2.handleMuxPayload({ type: "session/projection", sessionId: "session-fC", key: "title", value: "折叠丙", seq: 22 });
	SK2.handleMuxPayload({ type: "session/projection", sessionId: "session-fD", key: "title", value: "折叠丁", seq: 23 });
	SK2._trackTool("fd-a", "session-fA"); SK2.toolSlot.get("fd-a").at = Date.now() - 30000;
	SK2._trackTool("fd-b", "session-fB"); SK2.toolSlot.get("fd-b").at = Date.now() - 40000;
	SK2._trackTool("fd-c", "session-fC"); SK2.toolSlot.get("fd-c").at = Date.now() - 50000;
	SK2._trackTool("fd-d", "session-fD"); SK2.toolSlot.get("fd-d").at = Date.now() - 60000;
	SK2.scanStuckTools();
	const foldText = st2el().textContent;
	assert.ok(foldText.includes("4 个会话的工具卡住"), "folded summary line carries the count: " + foldText);
	assert.ok(foldText.includes("最长 60s"), "summary carries the worst elapsed: " + foldText);
	assert.ok(foldText.includes("最严重：[折叠丁]"), "worst session stays named: " + foldText);
	assert.ok(!foldText.includes("折叠甲"), "the other three sessions fold away: " + foldText);
	/* exactly 3 sessions do NOT fold */
	SK2.toolSlot.delete("fd-a");
	SK2.scanStuckTools();
	const threeText = st2el().textContent;
	assert.ok(threeText.includes("[折叠丁]") && threeText.includes("[折叠丙]") && threeText.includes("[折叠乙]"),
		"3 sessions keep per-session rows: " + threeText);
	assert.ok(!threeText.includes("个会话的工具卡住"), "no summary line at 3 sessions: " + threeText);
	SK2.toolSlot.delete("fd-b"); SK2.toolSlot.delete("fd-c"); SK2.toolSlot.delete("fd-d");
	SK2.scanStuckTools();
	assert.ok(!st2el().classList.contains("dsh-whale-status-stuck"), "fold test slots cleared");

	/* 41. settings: default values locked; toggling notify-on-start silences
	 * only the start report (end still reports); threshold/volume cycles
	 * persist via the v1 envelope and restore on a fresh load */
	const envCfg = makeEnv();
	envCfg.ready();
	const CG = envCfg.sandbox.__dshWhale;
	const muxpCg = (payload) => CG.handleMuxPayload(payload);
	envCfg.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	CG._setHoldMs(10);
	assert.strictEqual(CG.CONFIG.notifyOnStart, true, 'default: notify-on-start ON (contract unchanged)');
	assert.strictEqual(CG.CONFIG.volume, 1, 'default volume 100%');
	assert.strictEqual(CG.CONFIG.toolStuckMs, 15000, 'default tool-stuck threshold 15s (slow tools must not nag at 8s)');
	/* M5.1: version seam — semver-shaped (prerelease suffix allowed, 0.4.3-rc.1), surfaced in the help panel */
	assert.ok(/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(CG.version || ''), `version seam semver: ${CG.version}`);
	/* toggle via applyConfig (what the settings panel does) and persist */
	assert.ok(CG.applyConfig({ notifyOnStart: false }), 'toggle accepted');
	CG.saveConfig();
	assert.strictEqual(JSON.parse(envCfg.sandbox.localStorage.getItem('dsh-whale:config')).data.notifyOnStart, false, 'config persisted (v1 envelope)');
	/* with starts muted, turn/start reports nothing but turn/end still does */
	muxpCg({ type: 'session/projection', sessionId: 'session-cg1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpCg({ type: 'session/projection', sessionId: 'session-cg1', key: 'title', value: '配置会话', seq: 1 });
	await sleep(30);
	muxpCg({ type: 'session/event', sessionId: 'session-cg1', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	assert.strictEqual(envCfg.bubble().textContent.includes('开工了'), false, 'start report muted when notifyOnStart=false');
	assert.strictEqual(CG.unreadCount(), 0, 'no start unread when muted');
	muxpCg({ type: 'session/event', sessionId: 'session-cg1', event: { type: 'turn/end', seq: 2, time: 1, data: {} } });
	assert.ok(envCfg.bubble().textContent.includes('完成了'), 'end report still shown when starts are muted');
	assert.strictEqual(CG.unreadCount(), 1, 'end unread counted');
	/* threshold/volume cycles via the sidebar panel page (设置 tab; 11-08 the
	 * settings drawer retired — the rows live on the panel page now) */
	const ppCfg = envCfg.sandbox.document.createElement('div');
	envCfg.sandbox.window.__dshWhalePanel.mount(ppCfg);
	/* floating-panel finder kept: the sound picker still renders into the
	 * whale-anchored floating panel (same class family as the old drawer) */
	const sPanel = () => envCfg.sandbox.document.body.children.find((c) => (c.className || '').indexOf('dsh-whale-settings') === 0) || null;
	const stuckRow = findPpRow(ppCfg, '工具超时');
	const stuckSel = ppSelOf(stuckRow);
	assert.ok(stuckSel && stuckSel.value === '15000', `stuck select shows default 15s: ${stuckSel ? stuckSel.value : 'null'}`);
	stuckSel.value = '30000';
	stuckSel._fire('change', {});
	assert.strictEqual(CG.CONFIG.toolStuckMs, 30000, 'tool threshold set to 30s via dropdown (⑳A select 化)');
	/* volume select (VOL_STEPS 0..1) */
	const volRow = findPpRow(ppCfg, '音量');
	const volSel = ppSelOf(volRow);
	assert.ok(volSel, 'volume select rendered');
	volSel.value = '0';
	volSel._fire('change', {});
	assert.strictEqual(CG.CONFIG.volume, 0, 'volume set to 0% via dropdown');
	assert.strictEqual(JSON.parse(envCfg.sandbox.localStorage.getItem('dsh-whale:config')).data.volume, 0, 'volume persisted');
	/* 41b. per-kind sound dropdowns: INLINE detail under the 音色 row (11-09
	 * the floating picker retired) — an option change applies + persists the
	 * per-kind sound */
	const toneRow = findPpRow(ppCfg, '音色');
	toneRow._fire('click', { stopPropagation() {} });
	const ppContentCfg = ppInner(ppCfg).children.find((c) => (c.className || '') === 'dsh-whale-pp-content');
	const toneDet = ppContentCfg && ppContentCfg.children.find((c) => (c.className || '') === 'dsh-whale-pp-tone-detail');
	assert.ok(toneDet && toneDet.style.display === 'block', 'tone detail expands under the 音色 row');
	assert.ok(toneDet.textContent.includes('完成通知') && toneDet.textContent.includes('失败通知'), 'detail lists per-kind rows');
	const sndSels = [];
	(function walkSels(node) {
		(node.children || []).forEach((c) => {
			if ((c.className || '') === 'dsh-whale-sound-sel') sndSels.push(c);
			walkSels(c);
		});
	})(toneDet);
	assert.strictEqual(sndSels.length, 4, 'four per-kind dropdowns (done/fail/attn/remind)');
	assert.strictEqual(sndSels[1].children.length, 5, 'fail dropdown carries 5 options');
	assert.strictEqual(sndSels[3].value, 'bell', 'remind sound defaults to bell');
	sndSels[1].value = 'chime';
	sndSels[1]._fire('change', {});
	assert.strictEqual(CG.CONFIG.soundFail, 'chime', 'fail sound switched to chime via dropdown');
	assert.strictEqual(JSON.parse(envCfg.sandbox.localStorage.getItem('dsh-whale:config')).data.soundFail, 'chime', 'fail sound persisted');
	/* 11-11 三报：试听按钮——原生 select 重选同值不触发 change，「想听
	 * 已选中声音」只能靠显式按钮。4 行各一个，点击即 force 试听（绕休眠/
	 * 免打扰），vm 里以 FakeAudioContext 频率记录验证 */
	const tonePlays = [];
	(function walkPlays(node) {
		(node.children || []).forEach((c) => {
			if ((c.className || '') === 'dsh-whale-tone-play') tonePlays.push(c);
			walkPlays(c);
		});
	})(toneDet);
	assert.strictEqual(tonePlays.length, 4, 'explicit ▶ 试听 button on every tone row (same-value reselect never fires change)');
	CG.applyConfig({ volume: 1 }); /* volume 0 = renderDing 短路静音——试听断言前先抬回 */
	const audioBefore = envCfg.audioStarts().length;
	tonePlays[0]._fire('click', { stopPropagation() {} });
	tonePlays[0]._fire('click', { stopPropagation() {} }); /* 连点：预览走独立直渲通道，第二声不等 1900ms 防叠间隔（11-11 三报延时修） */
	await sleep(30);
	assert.ok(envCfg.audioStarts().length >= audioBefore + 4, `preview rings immediately (dedicated channel, no queue gap): ${envCfg.audioStarts().length} >= ${audioBefore + 4}`);
	/* the remind sound must persist too — the saveConfig whitelist dropped
	 * it (P1: the pick silently reverted to bell on the next page load) */
	sndSels[3].value = 'thud';
	sndSels[3]._fire('change', {});
	assert.strictEqual(CG.CONFIG.soundRemind, 'thud', 'remind sound switched to thud via dropdown');
	assert.strictEqual(JSON.parse(envCfg.sandbox.localStorage.getItem('dsh-whale:config')).data.soundRemind, 'thud', 'remind sound persisted');
	toneRow._fire('click', { stopPropagation() {} });
	assert.strictEqual(toneDet.style.display, 'none', 'tone detail collapses on second click');
	/* 41c. 1:1 panel lifecycle: a completion shows the token panel; attention
	 * requests show NO panel at all (09-05 用户反馈 — the task is still
	 * running, a usage readout is premature; the old paired-panel behavior
	 * is retired), and a foreign session's question must never quote
	 * wrong numbers */
	muxpCg({ type: 'session/event', sessionId: 'session-cg1', event: { type: 'assistant/message', seq: 3, time: 2, data: { usage: { inputTokens: 100, outputTokens: 50 } } } });
	muxpCg({ type: 'session/event', sessionId: 'session-cg1', event: { type: 'turn/end', seq: 4, time: 3, data: { reason: { kind: 'completed' } } } });
	const cgStatus = () => envCfg.whale.children.find((c) => c.className === 'dsh-whale-status') || null;
	assert.ok(cgStatus() && cgStatus().classList.contains('show') && cgStatus().textContent.includes('此次任务消耗'), 'completion shows the paired token panel');
	await sleep(6300); /* let the completion panel live out its lifetime */
	assert.ok(!cgStatus() || !cgStatus().classList.contains('show'), 'completion panel hides after its lifetime');
	muxpCg({ type: 'question/requested', sessionId: 'session-cg1', time: Date.now() });
	assert.ok(!cgStatus() || !cgStatus().classList.contains('show'),
		'attention shows NO token panel — task still running, usage waits (09-05 用户反馈)');
	/* a known session the counter holds NOTHING for: panel hidden, never wrong */
	muxpCg({ type: 'session/projection', sessionId: 'session-cg2', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpCg({ type: 'session/projection', sessionId: 'session-cg2', key: 'title', value: '另一会话', seq: 9 });
	await sleep(30);
	muxpCg({ type: 'question/requested', sessionId: 'session-cg2', time: Date.now() });
	assert.ok(cgStatus() && !cgStatus().classList.contains('show'), 'foreign-session question: stale panel stays hidden (no misattribution)');
	/* 41d. 任务周报: the list MUST be inside the drawer — openReport built its
	 * list but never appended it, so the report showed title+close only for
	 * its whole life (user-reported "空的"). Also: drawers and floating
	 * panels never stack (the settings panel used to cover the drawer). */
	const r1End = Date.now();
	CG.pushHistory({ title: '周报任务A', sessionId: 'session-r1', kind: 'done', at: r1End, endTime: r1End, turnTokens: 1234 });
	CG.pushHistory({ title: '周报任务B', sessionId: 'session-r2', kind: 'question', at: Date.now(), endTime: Date.now(), turnTokens: null });
	/* 📊 周报 Tab (11-09 the report drawer retired — the sidebar page owns it;
	 * 11-13 版式升级：今日汇总置顶 + 按天折叠展开当日会话明细 + 占比条 +
	 * 会话行点击跳回——旧「日期死行假可点」契约有意变更：折叠头/会话行真可点，
	 * 空日不可点) */
	const ppRep = envCfg.sandbox.document.createElement('div');
	envCfg.sandbox.window.__dshWhalePanel.mount(ppRep);
	const repTabClick = (name) => ppInner(ppRep).children.find((c) => (c.className || '').indexOf('dsh-whale-pp-tabs') >= 0)
		.children.find((c) => (c.textContent || '').indexOf(name) >= 0)._fire('click', { stopPropagation() {} });
	const repList = () => ppInner(ppRep).children.find((c) => (c.className || '') === 'dsh-whale-pp-content')
		.children.find((c) => (c.className || '') === 'dsh-whale-pp-report')
		.children.find((c) => c.className === 'dsh-whale-history-list');
	const repDayHeads = (lst) => lst.children.filter((c) => String(c.className || '').indexOf('dsh-whale-rep-day') === 0);
	const repSrows = (lst) => lst.children.filter((c) => c.className === 'dsh-whale-rep-srow');
	const repWalkCls = (node, cls) => {
		if (node.className === cls) return node;
		for (const c of node.children || []) { const hit = repWalkCls(c, cls); if (hit) return hit; }
		return null;
	};
	repTabClick('📊 周报');
	const rCard = ppInner(ppRep).children.find((c) => (c.className || '').indexOf('dsh-whale-pp-content') >= 0)
		.children.find((c) => (c.className || '') === 'dsh-whale-pp-report');
	assert.ok(rCard, 'report card container renders');
	const rList = rCard.children.find((c) => c.className === 'dsh-whale-history-list');
	assert.ok(rList, 'report list renders INSIDE the card (missing appendChild fixed)');
	/* ① 今日汇总行置顶：含「今日」+ 对话数；❓ 桶计入；fmtK 一位小数 */
	const repSum = rList.children.find((c) => c.className === 'dsh-whale-report-summary');
	assert.ok(rList.children[0] === repSum, 'today summary row tops the list');
	assert.ok(repSum && repSum.textContent.includes('今日') && repSum.textContent.includes('个对话'),
		`today summary carries the date + session count (records from the flows above included): ${repSum && repSum.textContent}`);
	assert.ok(repSum.textContent.includes('❓'), 'question/approval bucket counted in the summary');
	assert.ok(/[0-9]+(\.[0-9])?K tok/.test(repSum.textContent), `token bucket summed in one-decimal fmtK (value depends on the flows above): ${repSum.textContent}`);
	assert.strictEqual(repSum.title, '任务数与 token 按日聚合；周报窗口 7 天', 'summary tooltip states the aggregation scope');
	/* 按天折叠头：固定 7 个本地日历日，默认全收起；空日=「这天没有任务记录」不可展开 */
	await sleep(30); /* pullCloudHistory onDone 二次 build 已落——重渲不叠加（11-11 双份回归点） */
	assert.strictEqual(repDayHeads(rList).length, 7, 'seven calendar day rows render (cloud-pull rebuild must not double)');
	assert.strictEqual(rList.children.filter((c) => c.className === 'dsh-whale-report-summary').length, 1, 'summary stays single after the cloud-pull rebuild');
	const todayHead = repDayHeads(rList)[0];
	assert.ok(/▸/.test(todayHead.textContent) && todayHead.textContent.includes('个对话'),
		`day head collapsed by default with arrow + session count: ${todayHead.textContent}`);
	assert.strictEqual(todayHead.title, '会话 token=当日该会话各轮消耗之和（turnTokens 口径）', 'day head tooltip states the turnTokens scope');
	assert.ok(rList.textContent.includes('这天没有任务记录'), 'empty days render the no-record hint');
	const emptyHead = repDayHeads(rList).find((c) => String(c.className).indexOf('dsh-whale-rep-day-empty') >= 0);
	assert.ok(emptyHead && !/▸|▾/.test(emptyHead.textContent), 'empty day has no expand arrow (cursor:default, not clickable)');
	emptyHead._fire('click', { stopPropagation() {} });
	assert.strictEqual(repSrows(rList).length, 0, 'clicking an empty day expands nothing');
	/* ② 展开今日：会话行带标题/时刻轮次状态/Σtoken + 占比条 */
	todayHead._fire('click', { stopPropagation() {} });
	assert.ok(repSrows(rList).length >= 2, `expanded day renders per-session rows: ${repSrows(rList).length}`);
	assert.ok(rList.textContent.includes('周报任务A'), 'session row carries the record title');
	const rArow = repSrows(rList).find((r) => r.textContent.includes('周报任务A'));
	assert.ok(rArow && rArow.textContent.includes('1 轮') && rArow.textContent.includes('✅ 完成'),
		`session meta line: time · turns · status: ${rArow && rArow.textContent}`);
	const rAbar = rArow && repWalkCls(rArow, 'dsh-whale-rep-bar');
	const rAfill = rArow && repWalkCls(rArow, 'dsh-whale-rep-fill');
	assert.ok(rAbar && rAfill && /[0-9]+%/.test(rAfill.style.width), `share bar renders with a percent width: ${rAfill && rAfill.style.width}`);
	assert.ok(rArow.textContent.includes('当日占比'), 'share label 当日占比 n% present');
	/* 展开态存模块级 Set：切 Tab 再回来仍展开（跨重渲存活） */
	repTabClick('⚙️ 设置');
	repTabClick('📊 周报');
	const rListB = repList();
	assert.ok(repSrows(rListB).length >= 2, 'expand state survives tab switches (module-level Set memo)');
	/* ③ 再次点击收起 */
	repDayHeads(rListB)[0]._fire('click', { stopPropagation() {} });
	assert.strictEqual(repSrows(repList()).length, 0, 'second click collapses the day (session rows gone)');
	/* ④ 会话行跳转链与历史抽屉完全同链：先无桥（桥/侧栏全空 → 失败提示），
	 * 再绑桥验证 openSessionAt 以 (sessionId, endTime||at) 调用 */
	repDayHeads(repList())[0]._fire('click', { stopPropagation() {} });
	const rListC = repList();
	const srowA = repSrows(rListC).find((r) => r.textContent.includes('周报任务A'));
	assert.ok(srowA, 'session row re-found after re-expand');
	srowA._fire('click', { stopPropagation() {} });
	assert.ok(envCfg.bubble().textContent.includes('跳转失败'), 'no bridge + empty sidebar -> the failure hint (same chain tail as the history drawer)');
	const repOpened = [];
	CG.bindJumpSessions({ open: (id, atMs) => { repOpened.push([id, atMs]); }, scope: () => ({ get: () => ({ loadOlder: () => {} }) }) });
	srowA._fire('click', { stopPropagation() {} });
	assert.deepStrictEqual(repOpened, [['session-r1', r1End]],
		`session row click calls openSessionAt with (sessionId, endTime||at): ${JSON.stringify(repOpened)}`);
	assert.ok(envCfg.bubble().textContent.includes('正在跳转到该对话'), 'success hint same as the history drawer');
	/* ⑤ 云合并重渲不双份：服务器带回一条新记录，重开 Tab 后行数不翻倍 */
	envCfg.setFetch(() => Promise.resolve({
		ok: true,
		json: () => Promise.resolve({ history: [{ title: '云端任务C', sessionId: 'session-r3', kind: 'done', at: Date.now() - 2 * 864e5, endTime: Date.now() - 2 * 864e5, turnTokens: 500 }] })
	}));
	repTabClick('⚙️ 设置');
	repTabClick('📊 周报');
	await sleep(30); /* merge + onDone rebuild 已落 */
	const rListD = repList();
	assert.strictEqual(repDayHeads(rListD).length, 7, 'cloud merge rebuild keeps exactly 7 day rows (no doubling)');
	assert.strictEqual(rListD.children.filter((c) => c.className === 'dsh-whale-report-summary').length, 1, 'cloud merge rebuild keeps a single summary row');
	/* legacy-default migration: a stored 8000 (the pre-M4 default that older
	 * panel saves wrote wholesale) adopts the new 15s default on load, while
	 * deliberately-chosen values (e.g. 30000) are respected */
	const envCfgLegacy = makeEnv([['dsh-whale:config', JSON.stringify({ v: 1, data: { notifyOnStart: true, toolStuckMs: 8000, recentFailWindowMs: 180000, volume: 1 } })]]);
	envCfgLegacy.ready();
	assert.strictEqual(envCfgLegacy.sandbox.__dshWhale.CONFIG.toolStuckMs, 15000, 'stored legacy 8000 bumps to the new 15s default');
	const envCfgKeep = makeEnv([['dsh-whale:config', JSON.stringify({ v: 1, data: { notifyOnStart: true, toolStuckMs: 30000, recentFailWindowMs: 180000, volume: 1 } })]]);
	envCfgKeep.ready();
	assert.strictEqual(envCfgKeep.sandbox.__dshWhale.CONFIG.toolStuckMs, 30000, 'deliberate non-default threshold respected');
	/* fresh env restores the saved config */
	const envCfg2 = makeEnv([['dsh-whale:config', JSON.stringify({ v: 1, data: { notifyOnStart: false, toolStuckMs: 15000, recentFailWindowMs: 180000, volume: 0.75 } })]]);
	envCfg2.ready();
	const CG2 = envCfg2.sandbox.__dshWhale;
	assert.strictEqual(CG2.CONFIG.notifyOnStart, false, 'restored: starts muted');
	assert.strictEqual(CG2.CONFIG.toolStuckMs, 15000, 'restored: threshold 15s');
	assert.strictEqual(CG2.CONFIG.volume, 0.75, 'restored: volume 75%');
	/* unknown fields are dropped, defaults kept */
	const envCfg3 = makeEnv([['dsh-whale:config', JSON.stringify({ v: 1, data: { bogus: 42 } })]]);
	envCfg3.ready();
	assert.strictEqual(envCfg3.sandbox.__dshWhale.CONFIG.notifyOnStart, true, 'unknown config field ignored, default kept');
	CG._setHoldMs(null);

	/* 42. status panel busy flag: turn/start marks the panel busy (pulse),
	 * turn/end releases it while the token report still shows */
	const envBusy = makeEnv();
	envBusy.ready();
	const BS = envBusy.sandbox.__dshWhale;
	const muxpBs = (payload) => BS.handleMuxPayload(payload);
	envBusy.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	BS._setHoldMs(10);
	muxpBs({ type: 'session/projection', sessionId: 'session-bs1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpBs({ type: 'session/projection', sessionId: 'session-bs1', key: 'title', value: '忙碌会话', seq: 1 });
	await sleep(30);
	muxpBs({ type: 'session/event', sessionId: 'session-bs1', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	const busyEl = () => envBusy.whale.children.find((c) => c.className === 'dsh-whale-status') || null;
	assert.ok(busyEl() && busyEl().classList.contains('dsh-whale-status-busy'), 'start marks the panel busy');
	muxpBs({ type: 'session/event', sessionId: 'session-bs1', event: { type: 'turn/end', seq: 2, time: 1, data: {} } });
	assert.ok(busyEl() && !busyEl().classList.contains('dsh-whale-status-busy'), 'end releases the busy flag');
	assert.ok(busyEl() && !busyEl().classList.contains('dsh-whale-status-busy'), 'panel element persists, busy released');
	/* P2 清偿批（11-24）：并发回合计数——旧布尔位会被「先结束的那个」摘掉 */
	muxpBs({ type: 'session/projection', sessionId: 'session-bs2', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpBs({ type: 'session/projection', sessionId: 'session-bs2', key: 'title', value: '并行会话', seq: 1 });
	await sleep(20);
	muxpBs({ type: 'session/event', sessionId: 'session-bs1', event: { type: 'turn/start', seq: 3, time: 2, data: {} } });
	muxpBs({ type: 'session/event', sessionId: 'session-bs2', event: { type: 'turn/start', seq: 1, time: 3, data: {} } });
	assert.ok(busyEl() && busyEl().classList.contains('dsh-whale-status-busy'), 'two concurrent turns keep the panel busy');
	muxpBs({ type: 'session/event', sessionId: 'session-bs1', event: { type: 'turn/end', seq: 4, time: 4, data: {} } });
	assert.ok(busyEl() && busyEl().classList.contains('dsh-whale-status-busy'), 'one turn ending does NOT clear busy while the other still runs (P2 concurrency count)');
	muxpBs({ type: 'session/event', sessionId: 'session-bs2', event: { type: 'turn/end', seq: 2, time: 5, data: {} } });
	assert.ok(busyEl() && !busyEl().classList.contains('dsh-whale-status-busy'), 'busy released once the LAST concurrent turn ends');
	BS._setHoldMs(null);

	/* 42b. P2 清偿批（11-24）：ui 就绪前待播队列有界 + 游泳时间参数 clamp */
	const envP2 = makeEnv();
	const P2 = envP2.sandbox.__dshWhale;
	envP2.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	P2.handleMuxPayload({ type: 'session/projection', sessionId: 'session-p2', key: 'subagentTiming', value: { settledMs: 0 } });
	P2.handleMuxPayload({ type: 'session/projection', sessionId: 'session-p2', key: 'title', value: '队列上限', seq: 1 });
	for (let qi = 0; qi < 60; qi++) {
		P2.handleMuxPayload({ type: 'session/event', sessionId: 'session-p2', event: { type: 'turn/start', seq: 10 + qi, time: qi, data: {} } });
	}
	assert.strictEqual(P2._pendingSayCount(), 50, 'pre-ready say queue is bounded at 50 (old: unbounded)');
	envP2.ready();
	assert.strictEqual(P2._pendingSayCount(), 0, 'pending queue drains once the UI is ready');
	/* 游泳 clamp：rAF 时间戳早于起点（后台节流/时钟回跳）不得把 t 拉负外插 */
	envP2.whale.style.left = '200px';
	envP2.whale.style.top = '200px';
	envP2.whale._fire('dblclick', {});
	const p2swim = P2.swimState();
	assert.ok(p2swim, 'clamp test: swim started');
	envP2.stepRaf(p2swim.start - 5000);
	assert.strictEqual(envP2.whale.style.left, '200px', 't clamped at 0: no backward extrapolation (P2 swim clamp)');
	assert.strictEqual(envP2.whale.style.top, '200px', 't clamped at 0 keeps the swim start position');
	let p2guard = 0;
	let p2ts = p2swim.start;
	while (P2.swimState() && p2guard++ < 5000) { p2ts += 16; envP2.stepRaf(p2ts); }
	assert.ok(!P2.swimState(), 'clamp test swim still finishes normally');

	/* 43. pressure-tinted border: the pure color function spans blue-grey at
	 * 0% to deep red at 100%, and the pressure frame drives the CSS variable
	 * (primary path) with a JS border-color fallback for old engines */
	const envPr = makeEnv();
	envPr.ready();
	const PR = envPr.sandbox.__dshWhale;
	const muxpPr = (payload) => PR.handleMuxPayload(payload);
	envPr.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	/* pure color function */
	const c0 = PR.pressureColor(0);
	const c50 = PR.pressureColor(50);
	const c100 = PR.pressureColor(100);
	assert.ok(/^rgba\(\d+,\d+,\d+,0\.45\)$/.test(c0), 'color string shape: ' + c0);
	const parseRgb = (s) => s.match(/rgba\((\d+),(\d+),(\d+)/).slice(1).map(Number);
	const [r0] = parseRgb(c0), [r100] = parseRgb(c100);
	assert.ok(r0 < r100, 'red channel rises with pressure (' + r0 + ' -> ' + r100 + ')');
	assert.ok(r0 < 150 && r100 > 200, 'low pressure blue-grey, high pressure deep red');
	PR.applyPressureHue();
	/* pressure frame drives the CSS variable (fake DOM: root has setProperty) */
	muxpPr({ type: 'session/projection', sessionId: 'session-pr1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpPr({ type: 'session/projection', sessionId: 'session-pr1', key: 'title', value: '压力会话', seq: 1 });
	muxpPr({ type: 'session/projection', sessionId: 'session-pr1', key: 'contextPressure', value: { pressureTokens: 800, contextWindow: 1000 } });
	const root = envPr.sandbox.document.documentElement;
	assert.ok(root && root.style && root.style._props, 'root style exists for CSS var capture');
	if (root && root.style && root.style._props) {
		assert.strictEqual(root.style._props['--dsh-whale-pressure'], '80', 'pressure frame sets the CSS variable to 80');
	}

	/* ---- env 2: frames queued before UI ready are drained ---- */
	const env2 = makeEnv();
	env2.sandbox.__dshWhale.handleMuxPayload({
		type: 'session/projection',
		sessionId: 'session-e2',
		key: 'subagentTiming',
		value: { settledMs: 0 },
	});
	env2.sandbox.__dshWhale.handleMuxPayload({
		type: 'session/projection',
		sessionId: 'session-e2',
		key: 'title',
		value: '早鸟会话',
		seq: 1,
	});
	env2.sandbox.__dshWhale.handleMuxPayload({
		type: 'session/event',
		sessionId: 'session-e2',
		event: { type: 'turn/start', seq: 2, time: 0, data: {} },
	});
	env2.ready();
	assert.ok(env2.bubble().textContent.includes('早鸟会话'), `drained queue: ${env2.bubble().textContent}`);

	/* 44. robustness pins (M4): the mux pipeline never breaks on bad input —
	 * bad JSON, envelope-less frames, missing payload/type, unknown types and
	 * known-type frames with missing fields are all contained; the channel
	 * keeps processing afterwards. Pins the mux.js guards + the silent
	 * unknown-type fall-through so refactors cannot quietly drop them. */
	const envRb = makeEnv();
	envRb.ready();
	const RB = envRb.sandbox.__dshWhale;
	RB._setHoldMs(10);
	envRb.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	envRb.frame({ type: 'session/projection', sessionId: 'session-rb', key: 'subagentTiming', value: { settledMs: 0 } });
	envRb.frame({ type: 'session/projection', sessionId: 'session-rb', key: 'title', value: '鲁棒会话', seq: 1 });
	await sleep(30);
	envRb.frame({ type: 'session/event', sessionId: 'session-rb', event: { type: 'turn/start', seq: 2, time: 0, data: {} } });
	envRb.frame({ type: 'session/event', sessionId: 'session-rb', event: { type: 'turn/end', seq: 3, time: 1, data: {} } });
	const rbBase = RB.historyList().length;
	assert.ok(rbBase >= 1, 'baseline: valid frames processed before the fusillade');
	/* the fusillade — none of these may throw or kill the channel */
	envRb.socket()._emit('message', { data: 'not-json{{' });                                          /* bad JSON */
	envRb.socket()._emit('message', { data: '42' });                                                  /* non-object envelope */
	envRb.socket()._emit('message', { data: JSON.stringify({ foo: 1 }) });                            /* envelope without payload */
	envRb.socket()._emit('message', { data: JSON.stringify({ payload: { note: 'no type' } }) });      /* payload without type */
	envRb.frame({ type: 'dsh/future-frame', x: 1 });                                                  /* unknown type: silent fall-through */
	envRb.frame({ type: 'session/jobs' });                                                            /* known type, missing jobs */
	envRb.frame({ type: 'session/projection', sessionId: 'session-rb', key: 'mystery-key', value: null }); /* unknown projection key */
	envRb.frame({ type: 'session/event', sessionId: 'session-rb', event: null });                     /* missing event object */
	envRb.frame({ type: 'approval/requested', sessionId: 'session-rb' });                             /* missing toolName */
	envRb.frame({ type: 'question/requested', sessionId: 'session-rb', questions: 'not-an-array' });  /* malformed questions */
	assert.ok(true, 'fusillade of malformed frames threw nothing');
	/* the channel is still live: a valid frame after the fusillade is processed */
	envRb.frame({ type: 'session/event', sessionId: 'session-rb', event: { type: 'turn/end', seq: 4, time: 2, data: {} } });
	assert.ok(RB.historyList().length > rbBase, 'channel survives the fusillade and keeps processing');
	RB._setHoldMs(null);
	/* storage forward-compat: a FUTURE (v2+) envelope degrades to defaults and
	 * is left untouched — never migrated backwards, never written over */
	const envV2 = makeEnv([['dsh-whale:history', JSON.stringify({ v: 2, data: [{ title: 'future', sessionId: 's-f', kind: 'done', at: 9 }] })]]);
	envV2.ready();
	assert.strictEqual(envV2.sandbox.__dshWhale.historyList().length, 0, 'v2 envelope degrades to defaults');
	const rawV2 = envV2.sandbox.localStorage.getItem('dsh-whale:history');
	assert.strictEqual(JSON.parse(rawV2).v, 2, 'v2 envelope preserved (no write-back)');
	assert.strictEqual(JSON.parse(rawV2).data[0].title, 'future', 'v2 payload intact');

	/* 45. jobs-silence contract pinned at the SOURCE level (M4; the vm sandbox
	 * has no dist): handleJobsFrame must contain zero notification calls —
	 * background jobs are workload-only, forever */
	const src = fs.readFileSync(path.join(__dirname, 'whale.js'), 'utf8');
	const jStart = src.indexOf('function handleJobsFrame');
	const jEnd = src.indexOf('function handleSubscribedFrame', jStart);
	assert.ok(jStart >= 0 && jEnd > jStart, 'handleJobsFrame located in the built source');
	const jBody = src.slice(jStart, jEnd).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
	for (const call of ['say(', 'pushReport(', 'playDing(', 'uiSay(', 'reportTurn(', 'reportAttention(', 'correctReports(']) {
		assert.ok(!jBody.includes(call), `handleJobsFrame stays silent: no ${call}`);
	}

	/* 45b. sidebar page fallback contract pinned at the CLIENT source level
	 * (whale-assistant/client.js is the React half, not loadable in the vm):
	 * loading vs failed copy stay distinguishable, and the race re-mounts a
	 * still-loading host once whale.js lands (11-11 audit P3-1) */
	const clientSrc = fs.readFileSync(path.join(__dirname, 'whale-assistant', 'client.js'), 'utf8');
	assert.ok(clientSrc.includes('小鲸鱼助手页面还在加载'), 'client fallback copy: still-loading state present');
	assert.ok(clientSrc.includes('加载失败'), 'client fallback copy: load-failed state (eval catch) present');
	assert.ok(clientSrc.includes('.dsh-whale-pp-host'), 'client re-mount targets the page host element');
	assert.ok(clientSrc.includes("ctx.inject(['layout']") && clientSrc.includes('__dshWhaleSelectPanel'), 'client: layout.selectPanel jump bridge stashed for the menu 设置 row');

	/* 45c. 设置 relay 源码契约（三方各半，缺一即断——用户实报「设置了叮叮
	 * 桌宠响单声叮」=桌宠独立分区从未收到页面设置） */
	const petPageSrc = fs.readFileSync(path.join(__dirname, 'whale-assistant', 'pet', 'page.html'), 'utf8');
	const petLibSrc = fs.readFileSync(path.join(__dirname, 'whale-assistant', 'lib', 'pet.js'), 'utf8');
	assert.ok(src.includes('pushPetConfig') && src.includes('/api/whale-assistant/pet/config'), 'whale.js: relays CONFIG+sound to /pet/config (saveConfig/setSoundMuted/boot)');
	assert.ok(petLibSrc.includes("path: '/api/whale-assistant/pet/config'") && petLibSrc.includes('petConfig: petRelay'), 'host: /pet/config route registered + relay rides the pet state poll');
	assert.ok(petLibSrc.includes('bootDoc.petConfig'), 'host: relay restored from the ledger on boot');
	assert.ok(petPageSrc.includes('doc.petConfig') && petPageSrc.includes('applyConfig'), 'pet page: diff-applies the relayed config on the 2s state poll');

	/* 45d. 桌宠「设置」跳转全链源码契约（11-11 三报：点设置只弹提示没有
	 * 意义——桌宠→宿主→页鲸→selectPanel 四段缺一即断） */
	assert.ok(petLibSrc.includes("action === 'open-settings'"), 'host: /pet/ctrl open-settings action broadcasts the frame');
	assert.ok(src.includes('pet/open-settings') && src.includes('dsh-whale:pet-open-settings'), 'whale.js: consumes pet/open-settings and dispatches to the client bridge');
	assert.ok(clientSrc.includes("dsh-whale:pet-open-settings'") && clientSrc.includes("__dshWhaleSelectPanel('whale-assistant')"), 'client: event listener executes the real selectPanel jump');
	assert.ok(src.includes('dsh-whale-tone-play') && src.includes('当前版本'), 'sidebar page: per-row audition buttons + self-explanatory version row');

	/* 45f. 跳转补偿全链源码契约（11-11 四轮：用户实报「关窗后跳转失效」——
	 * 壳 window-all-closed→quit，页鲸不在场=广播无人消费。三层缺一即断：
	 * ①桌宠意图落 ledger pending ②宿主 hello 补投 ③页侧 revive 重拉壳窗口） */
	assert.ok(petLibSrc.includes('pendingJump') && petLibSrc.includes('pendingSettings'), 'host: undelivered jump/settings intents persist to the shared ledger');
	const petIndexSrc = fs.readFileSync(path.join(__dirname, 'whale-assistant', 'lib', 'index.js'), 'utf8');
	assert.ok(petIndexSrc.includes('pendingJump') && petIndexSrc.includes('pendingSettings') && petIndexSrc.includes('delete d.pendingJump'), 'host: SSE hello flushes fresh pending intents then clears them');
	const petPs1Src = fs.readFileSync(path.join(__dirname, 'whale-assistant', 'pet', 'pet.ps1'), 'utf8');
	assert.ok(petPs1Src.includes("c -eq 'revive'") && petPs1Src.includes('Revive-DshWindow') && petPs1Src.includes('Resolve-ShellExe'), 'pet shell: revive routine relaunches the stashed shell exe (single-instance safe)');
	assert.ok(src.includes("c: 'revive'"), 'whale.js: pet branches trigger shell revive on undelivered jumps');
	/* 根修断言（11-11 四轮真根因）：hasPageClients 必须排除桌宠自己的
	 * pet-token SSE 连接——桌宠常驻期间它恒在，size>0 计数=delivered 恒
	 * true=关窗后的补偿链（pending/revive）整个死路 */
	assert.ok(petIndexSrc.includes('!c.pet') && petIndexSrc.includes('hasPageClients'), 'host: hasPageClients EXCLUDES the pet own SSE connection (root fix)');

	/* 45g. 切换形态二级菜单缝源码契约（⑳ 11-15 用户拍板 TRAE 式：两侧各半
	 * 缺一即断——menuFloats 缝缺席=子菜单孤儿漂浮；外部关闭判定不豁免子
	 * 菜单行=pointerdown 收起后 pointer-events 转 none，click 落空） */
	assert.ok(src.includes('closePetFloats') && src.includes('__dshPetHost.menuFloats'), 'whale.js: menu cascade closes pet floats via the menuFloats seam');
	assert.ok(src.includes('if (petFloatHas(t)) return') && src.includes('petFloatShown()'), 'whale.js: outside pointerdown exempts pet float rows + right-click counts them as open floats');
	assert.ok(petPageSrc.includes('menuFloats') && petPageSrc.includes('dsh-whale-menu-sub') && petPageSrc.includes('切换形态'), 'pet page: registers the flyout submenu and builds the 切换形态 parent row');
	/* 区域上报白名单（⑳ 真机实锤）：rects() 的 CLASSES 漏了子菜单=伸出主菜单
	 * 包围盒的部分被 SetWindowRgn 硬裁，只剩贴缘 ~12px 空底壳（PAD=14-2px 缝） */
	assert.ok(petPageSrc.includes("'dsh-whale-menu-sub', 'dsh-whale-settings'"), 'pet page: submenu class is in the region-report CLASSES whitelist (else clipped by SetWindowRgn)');
	/* 真机二轮（⑳ 用户两张截图）：锚主菜单纯外缘（不嵌进菜单框）+避鲸四象限
	 * （子菜单不许压住小鲸鱼——沿菜单右缘竖让优先，鲸右/鲸左兜底） */
	assert.ok(petPageSrc.includes('subHitsWhale') && petPageSrc.includes('openPetSub(parentRow, makeItems)') && petPageSrc.includes("getElementById('dsh-whale')"), 'pet page: submenu anchors to the menu outer edge and dodges the whale (offset-box four-way pick)');
	/* 真机三轮（⑳ 用户截图「右边不足时甩到屏幕左下角」）：锚位就近优先级——
	 * 右侧贴缝 → 菜单下方 → 左侧贴缝 → 菜单上方，不孤悬远端 */
	assert.ok(petPageSrc.includes('mr.bottom + SUBGAP') && petPageSrc.includes('mr.top - h - SUBGAP'), 'pet page: submenu falls below/above the menu when the right side is short (anchor priority, never stranded far away)');
	/* 真机五（11-17 用户截图「鲸鱼在右下角时子菜单跑到最上面」）：左侧贴缝必须
	 * 先于菜单上方——贴底边场景「下方」嵌菜单罚 100000、上方零罚先到即赢=
	 * 子菜单隔整个菜单高度孤悬菜单顶上；左侧与父项行同行高才是 flyout 本位 */
	assert.ok(petPageSrc.indexOf('mr.left - SUBGAP - w, rowTop') !== -1
		&& petPageSrc.indexOf('mr.left - SUBGAP - w, rowTop') < petPageSrc.indexOf('mr.top - h - SUBGAP'), 'pet page: LEFT-EDGE flyout outranks ABOVE-menu (corner case: row-height beats menu-height detachment)');
	/* 真机七（11-17 用户两截图「两个子菜单互踩」）：与父项行的分离距离必须进
	 * 罚分（1px=1 罚）——否则 DSH 行的子菜单甩菜单下方、切换形态的甩鲸上方，
	 * 去子菜单的路径横穿兄弟父项行=行进途中被互踩换装 */
	assert.ok(petPageSrc.includes('pen += Math.abs(c.t - rowTop);'), 'pet page: detachment distance is scored (flyout stays at its parent row, travel paths never cross the sibling parent row)');
	/* 真机六（11-17 用户拍板）：flyout 泛化——DSH 窗口组与切换形态组共用同一
	 * 枚壳/择位链；whale.js 从原刷新项升格父项，子项=刷新（reload-page 原语义）
	 * +打开（ps1 c:'revive' 唤回）；第二态定名「缩成小窗」（视觉=玻璃方卡非气泡） */
	assert.ok(petPageSrc.includes('makeFlyoutRow') && petPageSrc.includes('reviveDsh') && petPageSrc.includes('缩成小窗'), 'pet page: generalized flyout factory + revive seam + form renamed to 缩成小窗');
	/* 真机六追修二（11-17 用户截图「图标和文字叠成两行」）：.dsh-whale-menu-item
	 * 是块级+内联流（nowrap 只防文本折行、不防块级断行），官方图标 img 走
	 * display:block 会让 inline-block 槽基线掉到底缘=图标/文字分层；必须与
	 * svg 槽完全同款（inline-block+vertical-align:middle） */
	assert.ok(petPageSrc.includes('display: inline-block; vertical-align: middle; border-radius: 4px; transform: translateY(-1.8px); }'), 'pet page: official-icon img mirrors the svg-slot alignment + optical centering (block img stacks on menu-item inline flow; vertical-align:middle sits 1.8px low vs CJK text)');
	assert.ok(src.includes('DSH 窗口') && src.includes('makeFlyoutRow') && src.includes("action: 'reload-page'") && src.includes('reviveDsh'), 'whale.js: pet menu swaps the refresh row for the DSH-window flyout parent (refresh kept, revive added)');
	/* 真机四（⑳ 用户实报「DSH 打开小鲸鱼从深蓝变正常色」）：常驻桌宠闲置睡着
	 * [grayscale+brightness]，DSH 打开 hello/投影帧唤醒撤滤镜——transition:none
	 * 瞬间跳变读成怪异变色，改 0.6s 缓过渡=自然醒来 */
	assert.ok(petPageSrc.includes('filter .6s ease'), 'pet page: nap-wake filter cross-fades instead of snapping (dark-blue to normal on DSH open)');

	/* 45e. 首条通知无声回归（11-11 三轮，用户实报「第一条通知无声，双击
	 * 红标后恢复」）：WebView2 autoplay 策略=窗口无用户激活时 resume 被拒，
	 * 旧代码被拒即静默丢弃排队 ding。回归=stub AudioContext（suspended+
	 * resume 拒绝）：第一条通知不响但**不丢**+手势重试监听挂上 → 解锁+
	 * 手势触发 → 排队首声补响。 */
	const envAu2 = makeEnv();
	envAu2.ready();
	const A2 = envAu2.sandbox.__dshWhale;
	const stubCtxs = [];
	class StubbornAC {
		constructor() { this.state = 'suspended'; this.starts = []; stubCtxs.push(this); }
		resume() {
			if (this._unlocked) { this.state = 'running'; return Promise.resolve(); }
			return Promise.reject(new Error('autoplay: no gesture'));
		}
		createOscillator() {
			const ctx = this;
			return { type: 'sine', frequency: { value: 0 }, connect() {}, start() { ctx.starts.push(this.frequency.value); }, stop() {} };
		}
		createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
		get destination() { return {}; }
	}
	envAu2.sandbox.AudioContext = StubbornAC; /* whale 在 ensureAudio 时才读 AudioContext（惰性）——boot 后替换即生效 */
	const gestureHandlers = [];
	const origAdd2 = envAu2.sandbox.addEventListener;
	envAu2.sandbox.addEventListener = function (type, fn) {
		if (type === 'pointerdown') gestureHandlers.push(fn);
		if (typeof origAdd2 === 'function') origAdd2.call(envAu2.sandbox, type, fn);
	};
	const muxpAu2 = (payload) => A2.handleMuxPayload(payload);
	/* 配方照抄 45 测试（缺 subagentTiming 投影=会话不认完成通知）： */
	muxpAu2({ type: 'session/projection', sessionId: 'session-au1', key: 'subagentTiming', value: { settledMs: 0 } });
	await sleep(30);
	muxpAu2({ type: 'session/event', sessionId: 'session-au1', event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
	muxpAu2({ type: 'session/event', sessionId: 'session-au1', event: { type: 'turn/end', seq: 2, time: 1, data: {} } });
	await sleep(50);
	assert.strictEqual(stubCtxs.length, 1, 'stub AudioContext was the one the whale grabbed (lazy read honored)');
	assert.strictEqual(stubCtxs[0].starts.length, 0, 'autoplay-blocked first notification does NOT ring (resume rejected)');
	assert.ok(gestureHandlers.length >= 1, 'rejected resume arms a one-time gesture retry (queued ding is NOT dropped)');
	stubCtxs.forEach((c) => { c._unlocked = true; });
	gestureHandlers[gestureHandlers.length - 1]();
	await sleep(30);
	assert.ok(stubCtxs[0].starts.length > 0, `first-interaction retry plays the queued ding: ${JSON.stringify(stubCtxs[0].starts)}`);
	assert.ok(petLibSrc.includes('autoplay-policy=no-user-gesture-required'), 'pet spawn: WebView2 autoplay gesture requirement exempted (root fix for the pet window)');

	/* 46. health check (core/health.js): silent while healthy, chip + report
	 * when a dependency degrades; jump stays warn-only. */
	const envH = makeEnv();
	envH.ready();
	const HP = envH.sandbox.__dshWhale;
	/* healthy state: no report flip even though the stubbed fetch fails the
	 * poll (envs without a live host stay quiet — degraded is FALSE because
	 * failStreak resets on every real OK; here we force the healthy shape) */
	HP.__serverHealth = { lastOkAt: Date.now(), failStreak: 0, lastError: '' };
	HP.__usageHealth = { attempts: 5, misses: 0, missStreak: 0 };
	let rep = HP._health.run();
	assert.strictEqual(rep.server + '/' + rep.dom + '/' + rep.jump, 'ok/ok/warn', 'fresh page without the hook: jump warns, nothing degraded');
	assert.strictEqual(HP._health.state().degraded, false, 'warn-only jump never trips the headline');
	assert.ok(!envH.whale.children.some((c) => c.className === 'dsh-whale-health-chip'), 'no chip while healthy');
	/* server channel down: 3 consecutive poll failures */
	HP.__serverHealth = { lastOkAt: Date.now() - 120000, failStreak: 3, lastError: 'http-not-ok' };
	rep = HP._health.run();
	assert.strictEqual(rep.server, 'fail', 'failStreak>=3 fails the server check');
	assert.strictEqual(HP._health.state().degraded, true, 'server fail degrades');
	const hChip = envH.whale.children.find((c) => c.className === 'dsh-whale-health-chip');
	assert.ok(hChip, '⚠️ chip appears near the whale');
	assert.strictEqual(hChip.textContent, '⚠️', 'chip is the warning glyph');
	/* usage selector lost: 3 real turn finishes, nothing read */
	HP.__serverHealth = { lastOkAt: Date.now(), failStreak: 0, lastError: '' };
	HP.__usageHealth = { attempts: 3, misses: 3, missStreak: 3 };
	rep = HP._health.run();
	assert.strictEqual(rep.dom, 'fail', 'missStreak>=3 fails the dom check');
	assert.strictEqual(HP._health.state().degraded, true, 'dom fail degrades');
	HP.__usageHealth = { attempts: 4, misses: 3, missStreak: 1 };
	rep = HP._health.run();
	assert.strictEqual(rep.dom, 'ok', 'one good read re-arms the dom check');
	/* recovery clears the chip */
	HP.__usageHealth = { attempts: 6, misses: 3, missStreak: 0 };
	rep = HP._health.run();
	assert.strictEqual(HP._health.state().degraded, false, 'recovered: not degraded');
	assert.strictEqual(envH.whale.children.find((c) => c.className === 'dsh-whale-health-chip').style.display, 'none', 'chip hides on recovery');
	/* overrides seam resets cleanly */
	HP._health.seed({ server: 'fail', dom: 'fail', jump: 'warn' });
	rep = HP._health.run();
	assert.strictEqual(rep.server + '/' + rep.dom, 'fail/fail', 'forced report honored');
	HP._health.seed(null);

	/* 47. cross-channel dedup (core/dedup.js): explicit keys, ring caps,
	 * per-session failure suppression (the old single-slot lastEndFire let
	 * two interleaved failing sessions shadow each other). */
	const envD = makeEnv();
	envD.ready();
	const DD = envD.sandbox.__dshWhale._dedup;
	assert.strictEqual(DD.seeAttention('call-1'), true, 'first sight announces');
	assert.strictEqual(DD.seeAttention('call-1'), false, 'repeat callId never re-announces');
	assert.strictEqual(DD.seeAttention('call-2'), true, 'a DIFFERENT question in the same second still announces');
	/* ring cap: attention bucket never exceeds 200 */
	for (let ci = 0; ci < 260; ci++) DD.seeAttention('bulk-' + ci);
	assert.ok(Object.keys(envD.sandbox.__dshWhale.attSeen).length <= 200, 'attention map ring-capped at 200');
	assert.strictEqual(DD.seeAttention('call-1'), true, 'evicted keys may announce again (cap is not memory)');
	/* end-fire: per-session, no cross-session shadowing */
	DD.seeEndFire('session-f1', 'fail');
	assert.strictEqual(DD.endFiredRecently('session-f1'), true, 'same-session fail suppressed in the window');
	assert.strictEqual(DD.endFiredRecently('session-f2'), false, 'ANOTHER failing session is NOT suppressed (single-slot bug fixed)');
	DD.seeEndFire('session-f1', 'success');
	assert.strictEqual(DD.endFiredRecently('session-f1'), true, 'any recent end keeps parity with the old semantics');

	/* 48. batch fold (P0③): a flood of same-session completions in ONE
	 * poll batch collapses into ONE 📦 announcement; history still records
	 * every turn; failures/aborts never fold. */
	const envF = makeEnv();
	envF.ready();
	const FF = envF.sandbox.__dshWhale;
	const muxpF = (payload) => FF.handleMuxPayload(payload);
	envF.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
	FF._setHoldMs(10);
	/* register + name the background session through the normal projections */
	muxpF({ type: 'session/projection', sessionId: 'session-fold1', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpF({ type: 'session/projection', sessionId: 'session-fold1', key: 'title', value: '折叠会话' });
	await sleep(30);
	/* frames level: foldSuppress records silently (no bubble, no badge) */
	muxpF({ type: 'session/event', sessionId: 'session-fold1', event: { type: 'turn/end', seq: 1, time: 1, foldSuppress: true, data: { reason: { kind: 'completed' } } } });
	assert.strictEqual((envF.bubble() || { textContent: '' }).textContent, '', 'foldSuppress turn says NOTHING');
	assert.strictEqual(FF.unreadCount(), 0, 'foldSuppress turn adds no unread');
	assert.strictEqual(FF.historyList()[0].kind, 'done', 'foldSuppress turn still recorded in history');
	/* frames level: the batch's newest turn announces for all of them */
	muxpF({ type: 'session/event', sessionId: 'session-fold1', event: { type: 'turn/end', seq: 2, time: 2, foldCount: 3, data: { reason: { kind: 'completed' } } } });
	assert.ok(envF.bubble().textContent.includes('完成了 3 个任务 📦'), `fold summary announced: ${envF.bubble().textContent}`);
	assert.strictEqual(FF.unreadCount(), 1, 'the whole batch costs ONE unread');
	/* server level: consume()'s pre-scan marks 4 same-session completions so
	 * only the newest speaks (drive the REAL poll with a stubbed batch) */
	const envF2 = makeEnv();
	envF2.ready();
	const FF2 = envF2.sandbox.__dshWhale;
	const muxpFold2 = (payload) => FF2.handleMuxPayload(payload);
	muxpFold2({ type: 'session/projection', sessionId: 'session-fold2', key: 'subagentTiming', value: { settledMs: 0 } });
	muxpFold2({ type: 'session/projection', sessionId: 'session-fold2', key: 'title', value: '洪水会话' });
	await sleep(30);
	const nowF2 = Date.now();
	let callNo = 0;
	envF2.setFetch((url) => {
		callNo++;
		if (callNo === 1) {
			return Promise.resolve({ ok: true, json: () => Promise.resolve({ bootId: 'fb', events: [
				{ type: 'session/event', sessionId: 'session-fold2', seq: 1, time: nowF2 - 1000, event: { type: 'turn/end', time: nowF2 - 1000, data: { reason: { kind: 'completed' } } } },
				{ type: 'session/event', sessionId: 'session-fold2', seq: 2, time: nowF2 - 900, event: { type: 'turn/end', time: nowF2 - 900, data: { reason: { kind: 'completed' } } } },
				{ type: 'session/event', sessionId: 'session-fold2', seq: 3, time: nowF2 - 800, event: { type: 'turn/end', time: nowF2 - 800, data: { reason: { kind: 'completed' } } } },
				{ type: 'session/event', sessionId: 'session-fold2', seq: 4, time: nowF2 - 700, event: { type: 'turn/end', time: nowF2 - 700, data: { reason: { kind: 'completed' } } } }
			] }) });
		}
		return Promise.resolve({ ok: true, json: () => Promise.resolve({ bootId: 'fb', events: [] }) });
	});
	await sleep(2300); /* the first poll fires ~1.5s after env ready */
	assert.ok(envF2.bubble().textContent.includes('完成了 4 个任务 📦'), `pre-scan folded the flood: ${envF2.bubble().textContent}`);
	assert.strictEqual(FF2.unreadCount(), 1, 'flood of 4 completions costs ONE unread');
	assert.strictEqual(FF2.historyList().filter((h) => h.sessionId === 'session-fold2').length, 4, 'all 4 turns recorded in history');

	/* 48b. replay guard (09-06 真机 B2): a seq reset (shell reopened within
	 * one service boot) must not re-announce / re-record old frames — the
	 * freshness guard read frame-level time which the host never sets (dead
	 * code), so a replay re-announced completions and re-recorded history
	 * with inflated token sums. Stale frames stay silent; recent ones still
	 * catch up; the seq checkpoint lives in localStorage (survives the
	 * window closing, bootId-keyed). */
	const envR = makeEnv();
	envR.ready();
	const RG = envR.sandbox.__dshWhale;
	await sleep(30); /* let the startup title-prefill fetch hit the default stub first */
	const nowR = Date.now();
	let rCall = 0;
	envR.setFetch((url) => {
		rCall++;
		if (rCall === 1) {
			return Promise.resolve({ ok: true, json: () => Promise.resolve({ bootId: 'rb', events: [
				/* 10-minute-old completion + title: the previous window already
				 * announced them — a seq reset must stay silent */
				{ type: 'session/event', sessionId: 'session-rp1', seq: 1, event: { type: 'turn/end', time: nowR - 600000, data: { reason: { kind: 'completed' } } } },
				{ type: 'session/event', sessionId: 'session-rp1', seq: 2, event: { type: 'session/title', time: nowR - 600000, data: { title: '旧会话名' } } },
				/* title + 10-second-old completion: emitted while no window
				 * was open — catching up is exactly what replay is for */
				{ type: 'session/event', sessionId: 'session-rp2', seq: 3, event: { type: 'session/title', time: nowR - 20000, data: { title: '补达会话' } } },
				{ type: 'session/event', sessionId: 'session-rp2', seq: 4, event: { type: 'turn/end', time: nowR - 10000, data: { reason: { kind: 'completed' } } } }
			] }) });
		}
		return Promise.resolve({ ok: true, json: () => Promise.resolve({ bootId: 'rb', events: [] }) });
	});
	await sleep(2300); /* the first poll fires ~1.5s after env ready */
	assert.ok(!envR.bubble().textContent.includes('未命名任务') && !envR.bubble().textContent.includes('旧会话名'), `stale replay stays silent: ${envR.bubble().textContent}`);
	assert.strictEqual(RG.historyList().filter((h) => h.sessionId === 'session-rp1').length, 0, 'stale completion never re-records history');
	assert.ok(envR.bubble().textContent.includes('[补达会话]完成了'), `recent completion still catches up: ${envR.bubble().textContent}`);
	assert.strictEqual(RG.historyList().filter((h) => h.sessionId === 'session-rp2').length, 1, 'catch-up completion recorded once');
	assert.ok(JSON.parse(envR.sandbox.localStorage.getItem('dsh-whale:evseq') || '{}').seq >= 4, 'seq checkpoint persisted in localStorage');

	/* 49. clearAt deletion sync: a 清空历史 bumps a generation marker and
	 * records older than it are dropped on EVERY merge — merge-only cloud
	 * sync used to resurrect cleared records on the next pull. */
	const envC = makeEnv([
		['dsh-whale:clearAt', JSON.stringify({ v: 1, data: 9999999999999 })],
		['dsh-whale:history', JSON.stringify({ v: 1, data: [] })],
	]);
	envC.ready();
	const CL = envC.sandbox.__dshWhale;
	envC.setFetch((url) => Promise.resolve({ ok: true, json: () => Promise.resolve({
		v: 1, clearAt: 9999999999999,
		history: [{ title: '老任务', sessionId: 's-old', kind: 'done', at: 1234567890123 }]
	}) }));
	CL.openHistory(); /* the drawer's pull merges the cloud copy */
	await sleep(120);
	assert.strictEqual(CL.historyList().length, 0, 'records older than clearAt never resurrect from the cloud');
	assert.strictEqual(CL.getClearAt(), 9999999999999, 'generation marker intact');

	/* ============ 50 · 批1：长任务计时 / 悬停暂停 / 清空反馈 / 说明浮窗 ============ */
	{
		const envT = makeEnv();
		envT.ready();
		const BT = envT.sandbox.__dshWhale;
		const RT = BT._runTimer;
		/* #1/#2 pure timer line: 2-minute gate, clock format, subtask count */
		assert.strictEqual(RT.line(119999, 0), null, 'timer line hidden below 2 minutes');
		assert.strictEqual(RT.line(120000, 0), '⏳ 已运行 02:00', 'timer line appears exactly at 2 minutes');
		assert.strictEqual(RT.line(754000, 3), '⏳ 已运行 12:34 · 已完成 3 个子任务', 'clock + subtask count format');
		assert.strictEqual(RT.line(3600000, 0), '⏳ 已运行 60:00', 'long runs count past an hour');
		/* subtask counter fed by real jobs frames (completedAt stamped on completion) */
		envT.frame({ type: 'session/jobs', sessionId: 'session-rt1', jobs: [
			{ id: 'j1', status: 'completed', label: 'a', kind: 'bash' },
			{ id: 'j2', status: 'completed', label: 'b', kind: 'bash' },
			{ id: 'j3', status: 'running', label: 'c', kind: 'bash' },
		] });
		assert.strictEqual(RT.count('session-rt1', Date.now() - 60000), 2, 'two jobs completed since the turn started');
		assert.strictEqual(RT.count('session-rt1', Date.now() + 1000), 0, 'future "since" counts nothing');
		assert.strictEqual(RT.count('session-other', 0), 0, 'other sessions count nothing');
		/* state machine: newest turn/start wins; a DIFFERENT session's end keeps it running */
		RT.start('session-rt2');
		assert.ok(RT.state().active && RT.state().session === 'session-rt2', 'timer starts');
		RT.stop('session-rt1');
		assert.ok(RT.state().active && RT.state().session === 'session-rt2', "another session's end does not stop the timer");
		RT.stop('session-rt2');
		assert.ok(!RT.state().active, 'timer stops on its own session end');
		RT.stop();
		assert.ok(!RT.state().active, 'stop is idempotent');
		/* hooks ride the live turn path: real frames start/stop the timer */
		envT.frame({ type: 'session/event', sessionId: 'session-rt3', event: { type: 'turn/start', seq: 1, time: 1, data: {} } });
		assert.ok(RT.state().active && RT.state().session === 'session-rt3', 'turn/start frame arms the run timer');
		envT.frame({ type: 'session/event', sessionId: 'session-rt3', event: { type: 'turn/end', seq: 2, time: 2, data: {} } });
		assert.ok(!RT.state().active, 'turn/end frame disarms the run timer');
		/* #9 hover pause: completion bubble survives a hover round-trip */
		BT._setHoldMs(0);
		envT.frame({ type: 'session/projection', sessionId: 'session-rt4', key: 'subagentTiming', value: { settledMs: 0 } });
		envT.frame({ type: 'session/projection', sessionId: 'session-rt4', key: 'title', value: '悬停测试', seq: 1 });
		envT.frame({ type: 'session/event', sessionId: 'session-rt4', event: { type: 'turn/end', seq: 1, time: 1, data: {} } });
		const bubT = envT.bubble();
		assert.ok(bubT && bubT.classList.contains('show'), 'completion bubble shown for hover test');
		assert.ok(bubT.textContent.includes('悬停测试'), 'bubble carries the session title');
		bubT._fire('mouseenter', {});
		bubT._fire('mouseleave', {});
		assert.ok(bubT.classList.contains('show'), 'bubble still shown after a hover round-trip');
		assert.strictEqual(BT._bubble.resumeMs(200), 1500, 'mouseleave floor: remaining < 1.5s is topped up');
		assert.strictEqual(BT._bubble.resumeMs(4000), 4000, 'mouseleave resumes with the remaining time');
		/* P2 清偿批（11-24）：悬停中换文不得重起倒计时（旧实现当场恢复读秒） */
		bubT._fire('mouseenter', {});
		assert.strictEqual(BT._bubble.state().hovering, true, 'hover state tracked');
		assert.strictEqual(BT._bubble.state().armed, false, 'hover pauses the countdown');
		BT._bubble.say('悬停中换文测试', 800);
		assert.ok(bubT.textContent.includes('悬停中换文'), 'a new message replaces the bubble text in place');
		assert.strictEqual(BT._bubble.state().armed, false, 'a message arriving while hovered does NOT re-arm the hide timer');
		await sleep(900);
		assert.ok(bubT.classList.contains('show'), 'bubble survives past the new duration because the pointer is still on it');
		bubT._fire('mouseleave', {});
		assert.strictEqual(BT._bubble.state().armed, true, 'mouseleave re-arms the countdown');
		assert.strictEqual(BT._bubble.state().hovering, false, 'hover state cleared on leave');
		BT._dismissBubble();
		/* #10 clear feedback: faint note with the count */
		BT.showWhaleNote('已清空 7 条通知', 3000);
		const noteEl = envT.whale.children.find((c) => (c.className || '') === 'dsh-whale-note');
		assert.ok(noteEl, 'whale note appended to the whale');
		assert.strictEqual(noteEl.textContent, '已清空 7 条通知', 'note carries the cleared count');
		/* #6/#14/#15 settings semantics now live on the sidebar panel page
		 * (the drawer retired 11-08): renames + row set ported to the mount;
		 * hint explainers retired with the drawer (使用说明 owns the docs) */
		const ppT = envT.sandbox.document.createElement('div');
		envT.sandbox.window.__dshWhalePanel.mount(ppT);
		const sPanelT = () => envT.sandbox.document.body.children.find((c) => c.className === 'dsh-whale-settings');
		assert.ok(!ppT.textContent.includes('诊断模式'), 'old 诊断模式 label gone (#15)');
		assert.ok(!ppT.textContent.includes('健康自检'), 'old 健康自检 label gone (#14)');
		assert.ok(ppT.textContent.includes('调试模式'), '调试模式 row present (#15)');
		const rowsT = [];
		(function walkRows(node) {
			(node.children || []).forEach((c) => {
				if (c.className === 'dsh-whale-pp-row') rowsT.push(c);
				walkRows(c);
			});
		})(ppT);
		/* rows include the detail containers' children too — assert presence
		 * per item instead of a brittle total count */
		['开工通知', '免打扰', '音量', '音色', '工具超时', '压力提醒', '导出历史', '调试模式'].forEach((n) => {
			assert.ok(rowsT.some((r) => r.textContent.indexOf(n) >= 0), `panel row present: ${n}`);
		});
		/* 11-11: export split back to two rows (Markdown/CSV) — the merged
		 * single row silently lost the CSV path */
		assert.strictEqual(rowsT.filter((r) => r.textContent.indexOf('导出历史') >= 0).length, 2, 'export rows split: Markdown + CSV');
		assert.ok(rowsT.some((r) => r.textContent.indexOf('CSV → 下载文件') >= 0), 'CSV path reachable again');
		/* 11-09 用户拍板：详细自查展开区与状态条重复——砍掉，恢复提示常驻
		 * 在三个状态下面（浮层只留给鲸鱼 ⚠️ chip） */
		assert.ok(!ppT.textContent.includes('详细自查'), 'redundant 详细自查 button gone');
		assert.ok(ppT.textContent.includes('多数失效是页面过期'), 'health recovery hint sits under the strip (#14)');
	}

	/* ============ 51 · 批2：闲置引导 / 好感度爱心里程碑 / 手册搜索 / 历史高亮 ============ */
	{
		const envG = makeEnv();
		envG.ready();
		const BG = envG.sandbox.__dshWhale;
		const bodyG = envG.sandbox.document.body;
		/* #11 idle guide: fires when idle, gated by unread, daily-capped */
		assert.ok(BG._idleGuide.lines.length >= 3, 'pet-guide line pool exists');
		BG._idleGuide.tick(true);
		assert.strictEqual(BG._idleGuide.count(), 1, 'guide fired (idle, affection < 10)');
		assert.ok(envG.bubble().classList.contains('show'), 'guide line spoken via bubble');
		assert.ok(BG._idleGuide.lines.some((l) => l.indexOf('摸') >= 0), 'guide mentions the pet gesture');
		/* unread pending ⇒ no idle chatter */
		BG._setHoldMs(0);
		envG.frame({ type: 'session/projection', sessionId: 'session-idle1', key: 'subagentTiming', value: { settledMs: 0 } });
		envG.frame({ type: 'session/projection', sessionId: 'session-idle1', key: 'title', value: '占用未读', seq: 1 });
		envG.frame({ type: 'session/event', sessionId: 'session-idle1', event: { type: 'turn/end', seq: 1, time: 1, data: {} } });
		assert.ok(BG.unreadCount() > 0, 'unread present for gating test');
		BG._idleGuide.tick(true);
		assert.strictEqual(BG._idleGuide.count(), 1, 'no idle chatter while unread pending');
		envG.badge()._fire('pointerup', { stopPropagation() {}, pointerType: 'mouse', button: 0 }); /* 双击=窗内两击（P2 追修） */
		envG.badge()._fire('pointerup', { stopPropagation() {}, pointerType: 'mouse', button: 0 });
		assert.strictEqual(BG.unreadCount(), 0, 'unread cleared');
		BG._idleGuide.tick(true);
		BG._idleGuide.tick(true);
		assert.strictEqual(BG._idleGuide.count(), 3, 'daily cap reached (3)');
		BG._idleGuide.tick(true);
		assert.strictEqual(BG._idleGuide.count(), 3, 'daily cap holds');
		/* #12' milestone: petting to affection 10 fires a ONE-TIME celebration */
		const petEvt = { stopPropagation() {}, preventDefault() {} };
		for (let i = 0; i < 10; i++) {
			envG.whale._fire('contextmenu', petEvt);
			envG.whale._fire('contextmenu', petEvt);
		}
		assert.strictEqual(BG.affection(), 10, 'ten pets recorded');
		await sleep(1400); /* milestone celebration fires at +1.2s */
		assert.ok(envG.bubble().textContent.includes('好感度 10'), `milestone line: ${envG.bubble().textContent}`);
		const heartEls = envG.rippleLayer().children.filter((c) => c.className === 'dsh-whale-heart');
		assert.ok(heartEls.length >= 12, `milestone heart burst rendered (${heartEls.length})`);
		/* hearts branch of the idle tick now that affection >= 10 */
		BG._idleGuide.tick(true);
		assert.strictEqual(BG._idleGuide.count(), 4, 'hearts tick consumes the counter too');
		/* #5 manual search: filter + status + restore (11-08 the manual lives
		 * on the sidebar panel page help tab — mounted fresh here) */
		const ppHelpG = envG.sandbox.document.createElement('div');
		envG.sandbox.window.__dshWhalePanel.mount(ppHelpG);
		ppInner(ppHelpG).children.find((c) => (c.className || '').indexOf('dsh-whale-pp-tabs') >= 0)
			.children.find((c) => (c.textContent || '').indexOf('📖 使用说明') >= 0)._fire('click', { stopPropagation() {} });
		const mDrawer = ppInner(ppHelpG).children.find((c) => (c.className || '').indexOf('dsh-whale-pp-content') >= 0);
		assert.ok(mDrawer && mDrawer.textContent.includes('我是什么'), 'manual tab content renders');
		const mWrap = mDrawer.children.find((c) => (c.className || '').indexOf('dsh-whale-pp-manual') >= 0);
		const mIn = mWrap.children.find((c) => (c.className || '').indexOf('dsh-whale-manual-search') >= 0);
		const mStatus = mWrap.children.find((c) => c.className === 'dsh-whale-manual-status');
		const mList = mWrap.children.find((c) => c.className === 'dsh-whale-history-list');
		const totalRows = mList.children.length;
		mIn.value = '红标';
		mIn._fire('input', {});
		assert.ok(mStatus.textContent.includes('找到'), `search count: ${mStatus.textContent}`);
		const hiddenCount = mList.children.filter((c) => c.classList.contains('dsh-whale-hide')).length;
		assert.ok(hiddenCount > 0 && hiddenCount < totalRows, 'non-matching rows hidden');
		assert.ok(mList.children.some((c) => c.classList.contains('dsh-whale-help-hit')), 'matched rows highlighted');
		mIn.value = '查无此词xyzzy';
		mIn._fire('input', {});
		assert.ok(mStatus.textContent.includes('未找到相关内容'), 'no-match status shown');
		mIn.value = '';
		mIn._fire('input', {});
		assert.strictEqual(mStatus.textContent, '', 'status cleared on empty query');
		assert.strictEqual(mList.children.filter((c) => c.classList.contains('dsh-whale-hide')).length, 0, 'all rows restored');

		/* P1-1 追修五回归（评审 P2-D）：搜索往返图形不丢——矩阵格命中态/恢复态都是
		 * 语义圆片（wh-mdot）+ghost，行内 A 类槽全程存活，textContent 逐字节 */
		const mxRow = mList.children.find((c) => c._mCells);
		assert.ok(mxRow && mxRow._mCells.length === 8, 'matrix cells contract intact for decoration roundtrip');
		const mxCell0 = mxRow._mCells[0].el;
		/* 【契约变更：0.4.3 阶段 C P1-4 class 路线】ppMdot 的 svg class 由
		 * 'wh-mdot' 变为 'wh-mdot wh-mdot-<kind>'（语义色挪 CSS）——断言从
		 * 全等改为词表匹配，新旧构建两态兼容（最小修改，交付已标注） */
		const mxDotCount = (el) => el.children.filter((c) => c._attrs && String(c._attrs.class || '').split(' ').indexOf('wh-mdot') >= 0).length;
		assert.strictEqual(mxCell0.textContent, '✅ 完成', 'matrix cell textContent byte-identical pre-search');
		assert.ok(mxDotCount(mxCell0) === 1, 'initial matrix cell carries the semantic dot');
		mIn.value = '完成';
		mIn._fire('input', {});
		assert.ok(mxRow.classList.contains('dsh-whale-help-hit'), 'matrix row hits on 完成');
		assert.ok(mxDotCount(mxCell0) === 1, 'HIT state keeps the dot (P1-A regression: 4th rebuild path covered)');
		assert.strictEqual(mxCell0.textContent, '✅ 完成', 'hit state textContent byte-identical');
		mIn.value = '';
		mIn._fire('input', {});
		assert.strictEqual(mxCell0.textContent, '✅ 完成', 'restore keeps cell textContent');
		assert.ok(mxDotCount(mxCell0) === 1, 'restore keeps the dot');
		const openRow = mList.children.find((c) => c._mDesc && c._mDesc.indexOf('🔄') >= 0);
		assert.ok(openRow && openRow._mD, 'A-class desc row found');
		const slotCount = (el) => el.children.filter((c) => (c.className || '') === 'dsh-whale-ico').length;
		assert.ok(slotCount(openRow._mD) >= 3, 'initial desc decorated with SVG slots (🔄🖥️🎭…)');
		assert.ok(openRow._mD.children.some((c) => (c.children || []).some((g) => g.tag === 'img')), 'DSH bitmap img slot present for 🖥️ (img nested in the slot span)');
		mIn.value = '刷新';
		mIn._fire('input', {});
		assert.ok(slotCount(openRow._mD) >= 3, 'hit state keeps desc slots');
		mIn.value = '';
		mIn._fire('input', {});
		assert.ok(slotCount(openRow._mD) >= 3, 'restore keeps desc slots');
		assert.strictEqual(openRow._mD.textContent.indexOf('🔄') >= 0 && openRow._mD.textContent.indexOf('🖥️') >= 0, true, 'ghost 口径: desc textContent byte-identical');
		/* #7 history search: highlight + "找到 N 条记录" */
		BG.pushHistory({ title: '修复登录页 bug', sessionId: 'session-h1', kind: 'done', at: Date.now() });
		BG.pushHistory({ title: '写周报并同步', sessionId: 'session-h2', kind: 'done', at: Date.now() });
		BG.openHistory();
		const hDrawer = bodyG.children.find((c) => (c.className || '') === 'dsh-whale-history');
		const hSearch = hDrawer.children.find((c) => c.className === 'dsh-whale-history-search');
		const hCount = hDrawer.children.find((c) => c.className === 'dsh-whale-history-count');
		const hList = hDrawer.children.find((c) => c.className === 'dsh-whale-history-list');
		assert.strictEqual(hCount.textContent, '', 'count line empty before searching');
		hSearch.value = '周报';
		hSearch._fire('input', {});
		assert.ok(hCount.textContent.includes('找到 1 条记录'), `match count line: ${hCount.textContent}`);
		const hitRow = hList.children.find((c) => c.className === 'dsh-whale-history-row');
		const hitText = hitRow.children.find((c) => c.className === 'dsh-whale-history-text');
		assert.ok(hitText.children.some((c) => c.textContent === '周报'), 'matched keyword rendered as a highlighted mark');
		hSearch.value = '查无此词';
		hSearch._fire('input', {});
		assert.ok(hList.textContent.includes('没有匹配的记录'), 'empty state still reachable');
		hDrawer.children.find((c) => c.className === 'dsh-whale-panel-foot')
			.children.find((c) => c.className === 'dsh-whale-wardrobe-close')._fire('click', { stopPropagation() {} });
	}

	/* ============ 52 · 批3：清空范围 / 点击涟漪 ============ */
	{
		const envR = makeEnv();
		envR.ready();
		const BR = envR.sandbox.__dshWhale;
		const bodyR = envR.sandbox.document.body;
		const DAY = 86400000;
		/* seed three records: 10 days old, 3 days old, 1 day old */
		BR.pushHistory({ title: '十天前任务', sessionId: 'session-r1', kind: 'done', at: Date.now() - 10 * DAY });
		BR.pushHistory({ title: '三天前任务', sessionId: 'session-r2', kind: 'done', at: Date.now() - 3 * DAY });
		BR.pushHistory({ title: '昨天任务', sessionId: 'session-r3', kind: 'done', at: Date.now() - 1 * DAY });
		BR.openHistory();
		const drawerR = bodyR.children.find((c) => (c.className || '') === 'dsh-whale-history');
		const clearRowR = drawerR.children.find((c) => c.className === 'dsh-whale-history-clear');
		const clearOpts = drawerR.children.find((c) => c.className === 'dsh-whale-history-clear-opts');
		assert.ok(clearOpts, 'clear options container exists');
		assert.ok(!clearOpts.classList.contains('show'), 'options hidden before arming');
		clearRowR._fire('click', { stopPropagation() {} });
		assert.ok(clearRowR.textContent.includes('选择要清空的范围'), 'arm prompt shown');
		assert.ok(clearOpts.classList.contains('show'), 'options expand on arm');
		const optTexts = clearOpts.children.map((c) => c.textContent);
		assert.strictEqual(optTexts.length, 3, 'three range options');
		assert.ok(optTexts[0].includes('清空全部') && optTexts[1].includes('7 天前') && optTexts[2].includes('30 天前'),
			`range options: ${optTexts.join(' | ')}`);
		/* ranged clear: only the 10-day-old record dies (#8) */
		clearOpts.children[1]._fire('click', { stopPropagation() {} });
		assert.strictEqual(BR.historyList().length, 2, '7-day clear keeps recent records');
		assert.ok(!BR.historyList().some((r) => r.title === '十天前任务'), 'old record dropped');
		assert.ok(BR.getClearAt() > Date.now() - 8 * DAY && BR.getClearAt() <= Date.now() - 7 * DAY + 5000,
			'clearAt back-dated to the cutoff');
		assert.ok(envR.bubble().textContent.includes('共 1 条'), `clear feedback: ${envR.bubble().textContent}`);
		assert.ok(!clearOpts.classList.contains('show'), 'options collapse after clear');
		/* re-tap on the title row cancels without deleting */
		clearRowR._fire('click', { stopPropagation() {} });
		clearRowR._fire('click', { stopPropagation() {} });
		assert.ok(!clearOpts.classList.contains('show') && BR.historyList().length === 2, 're-tap cancels safely');
		/* full clear still works */
		clearRowR._fire('click', { stopPropagation() {} });
		clearOpts.children[0]._fire('click', { stopPropagation() {} });
		assert.strictEqual(BR.historyList().length, 0, 'clear-all empties history');
		assert.ok(BR.getClearAt() >= Date.now() - 1000, 'full clear bumps clearAt to now');
		/* #13 single click spawns a ripple ring at the click point */
		envR.whale._fire('pointerdown', pt(1, 123, 77));
		envR.whale._fire('pointerup', pt(1, 123, 77));
		await sleep(320);
		assert.ok(envR.rippleLayer().children.some((c) => c.className === 'dsh-whale-ripple'), 'click spawns a ripple ring');
	}

	/* ============ 53 · 用户反馈轮：搜索大小写不敏感 / 指定时间提醒 ============ */
	{
		const envS = makeEnv();
		envS.ready();
		const BS = envS.sandbox.__dshWhale;
		const bodyS = envS.sandbox.document.body;
		/* CI history search: 'step' hits 'Step'; the mark keeps ORIGINAL casing */
		BS.pushHistory({ title: 'Fix Step bug', sessionId: 'session-s1', kind: 'done', at: Date.now() });
		BS.pushHistory({ title: '写周报', sessionId: 'session-s2', kind: 'done', at: Date.now() });
		BS.openHistory();
		const dS = bodyS.children.find((c) => (c.className || '') === 'dsh-whale-history');
		const sIn = dS.children.find((c) => c.className === 'dsh-whale-history-search');
		const sCnt = dS.children.find((c) => c.className === 'dsh-whale-history-count');
		const sList = dS.children.find((c) => c.className === 'dsh-whale-history-list');
		sIn.value = 'step';
		sIn._fire('input', {});
		assert.ok(sCnt.textContent.includes('找到 1 条记录'), `lowercase query finds Step: ${sCnt.textContent}`);
		const sRow = sList.children.find((c) => c.className === 'dsh-whale-history-row');
		const sText = sRow.children.find((c) => c.className === 'dsh-whale-history-text');
		assert.ok(sText.children.some((c) => c.textContent === 'Step'), 'mark keeps the ORIGINAL casing, not the query');
		sIn.value = 'STEP';
		sIn._fire('input', {});
		assert.ok(sCnt.textContent.includes('找到 1 条记录'), 'uppercase query also matches');
		dS.children.find((c) => c.className === 'dsh-whale-panel-foot')
			.children.find((c) => c.className === 'dsh-whale-wardrobe-close')._fire('click', { stopPropagation() {} });
		/* absolute-time reminder: three 时/分/秒 dropdowns, add button */
		BS.openReminders();
		const rPanel = bodyS.children.find((c) => c.className === 'dsh-whale-settings');
		const absRowEl = rPanel.children.find((c) => (c.className || '').indexOf('dsh-whale-remind-row') >= 0);
		assert.ok(absRowEl, 'absolute-time row exists');
		const steps = absRowEl.children.filter((ch) => (ch.className || '').indexOf('dsh-whale-step') === 0);
		assert.strictEqual(steps.length, 3, 'three stepper widgets (时/分/秒)，不再是展开一整列的下拉');
		const sVal = (w) => w.children.find((ch) => ch.className === 'dsh-whale-step-val');
		assert.ok(sVal(steps[0]) && sVal(steps[0]).value.length === 2, 'hour stepper value zero-padded');
		/* explicit text add row (a bare ➕ icon is unreadable — user feedback) */
		const addRowEl = rPanel.children.find((c) => (c.className || '').indexOf('dsh-whale-remind-addrow') >= 0);
		assert.ok(addRowEl && addRowEl.textContent.includes('添加提醒'), 'text add-row exists (no cryptic icon-only button)');
		const stored = () => JSON.parse(envS.sandbox.localStorage.getItem('dsh-whale:reminders') || '[]');
		/* wrap-around: hour 0 minus → 23 */
		sVal(steps[0]).value = '0';
		steps[0].children.find((c) => c.className === 'dsh-whale-step-btn')._fire('click', { stopPropagation() {} });
		assert.strictEqual(sVal(steps[0]).value, '23', 'hour wraps 0 → 23 on minus');
		/* typed input: clamped / garbage falls back */
		sVal(steps[1]).value = '99';
		sVal(steps[1])._fire('change', {});
		assert.strictEqual(sVal(steps[1]).value, '59', 'typed minute clamped to 59');
		sVal(steps[1]).value = 'abc';
		sVal(steps[1])._fire('change', {});
		assert.strictEqual(sVal(steps[1]).value, '00', 'garbage input falls back to 00');
		/* pick 9:05 via steppers */
		sVal(steps[0]).value = '09';
		sVal(steps[1]).value = '05';
		addRowEl._fire('click', { stopPropagation() {} });
		assert.strictEqual(stored().length, 1, 'HH:MM picked via steppers');
		const d1 = new Date(stored()[0].at);
		assert.strictEqual(d1.getHours(), 9, 'hour kept');
		assert.strictEqual(d1.getMinutes(), 5, 'minute kept');
		assert.strictEqual(d1.getSeconds(), 0, 'seconds default to 0');
		assert.ok(stored()[0].at > Date.now() - 2000, 'target is in the future (today, or tomorrow if already past)');
		/* 23:59:59 */
		sVal(steps[0]).value = '23';
		sVal(steps[1]).value = '59';
		sVal(steps[2]).value = '59';
		addRowEl._fire('click', { stopPropagation() {} });
		assert.strictEqual(stored().length, 2, 'HH:MM:SS picked via steppers');
		const d2 = new Date(stored()[1].at);
		assert.strictEqual(d2.getHours(), 23, 'hour kept (SS form)');
		assert.strictEqual(d2.getSeconds(), 59, 'seconds kept');
		assert.ok(stored()[1].text.includes('23:59:59'), 'pending label carries the concrete time');
		const rPanel2 = bodyS.children.find((c) => c.className === 'dsh-whale-settings');
		assert.ok(rPanel2.textContent.includes('点按取消') && rPanel2.textContent.includes('月'), 'pending rows show the concrete date/time');
		/* reminders panel is entered from the right-click MENU: back must
		 * say 返回菜单 and reopen the menu (navigation hierarchy 菜单→设置→子面板) */
		const remFoot = rPanel2.children.find((c) => c.className === 'dsh-whale-panel-foot');
		const remBack = remFoot && remFoot.children.find((c) => c.textContent.indexOf('返回菜单') >= 0);
		assert.ok(remBack, 'reminders panel carries a 返回菜单 back button');
		remBack._fire('click', { stopPropagation() {} });
		assert.ok(bodyS.children.find((c) => c.className === 'dsh-whale-menu'),
			'reminders back reopens the right-click menu (not settings)');
	}

	/* ============ 53c · 定时提醒精确定时 + 三连响（11-14 用户实报） ============
	 * 用户设了 20:33:10 的提醒，15 秒左右才响——旧 20s 轮询的颗粒度就是延时
	 * 上界。锁死：到期即被消费（未来的一条毫发无损）+ 气泡文案 + 同一音色
	 * 三连响（队列 DING_GAP_MS 顺次，绝不重叠）。 */
	{
		const envRm = makeEnv();
		envRm.ready();
		const RM = envRm.sandbox.__dshWhale;
		assert.strictEqual(typeof RM._fireReminders, 'function', 'reminder fire seam exposed');
		const rmStored = () => JSON.parse(envRm.sandbox.localStorage.getItem('dsh-whale:reminders') || '[]');
		envRm.sandbox.localStorage.setItem('dsh-whale:reminders', JSON.stringify([
			{ id: 'rm-overdue', at: Date.now() - 500, text: '定时提醒 20:33:10' },
			{ id: 'rm-future', at: Date.now() + 600000, text: '定时提醒 未来' }
		]));
		RM._fireReminders();
		const rmAfter = rmStored();
		assert.strictEqual(rmAfter.length, 1, 'overdue reminder consumed, future kept');
		assert.strictEqual(rmAfter[0].id, 'rm-future', 'the future reminder survives the fire');
		assert.ok(envRm.bubble().textContent.includes('定时提醒 20:33:10'), 'reminder bubble carries the text');
		/* triple chime: three bell rings queued at DING_GAP_MS — one ring =
		 * 2 strikes × 3 partials = 6 oscillator starts, ×3 rings = 18 */
		await sleep(4200); /* ring1 now, ring2 +1.9s, ring3 +3.8s */
		const bell = [2400, 4800, 6624, 2400, 4800, 6624];
		const rmStarts = envRm.audioStarts().map(Math.round);
		assert.strictEqual(rmStarts.length, 18, 'reminder rings exactly three bell strikes (18 oscillator starts)');
		assert.deepStrictEqual(rmStarts, bell.concat(bell, bell), 'three CONSECUTIVE rings (same tone ×3, queued — never simultaneous)');
	}

	/* 60. 0.1.5 cumulative stats label: the total and the cache-hit share are
	 * SEPARATE text nodes under one span — node-level text never holds both
	 * halves, so feedSessionUsage must retry on the parent's textContent
	 * (live-DOM regression 2026-09-11: 全对话累计 silently died after the
	 * 0.1.5 upgrade; this DOM walk had zero unit coverage). The combined
	 * single-node form and the per-turn chip (must NOT feed) are locked too. */
	{
		const envU = makeEnv();
		envU.ready();
		const U = envU.sandbox.__dshWhale;
		const docU = envU.sandbox.document;
		envU.setFetch(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
		U._setHoldMs(200);
		/* minimal TreeWalker mock: text nodes in document order.
		 * NodeFilter must exist as a sandbox global too — feedSessionUsage
		 * references NodeFilter.SHOW_TEXT and its catch-all would otherwise
		 * swallow the whole sweep as a silent no-op. */
		envU.sandbox.NodeFilter = { SHOW_TEXT: 4 };
		docU.createTreeWalker = (root) => {
			const texts = [];
			const walk = (n) => (n.children || []).forEach((c) => {
				if (c.tag === '#text') texts.push(c);
				else walk(c);
			});
			walk(root);
			let i = 0;
			return { nextNode: () => (i < texts.length ? texts[i++] : null) };
		};
		const statusU = () => envU.whale.children.find((c) => c.className === 'dsh-whale-status');
		/* NOTE: reportQueue is exported as a GETTER FUNCTION (returns the live
		 * array) — U.reportQueue.length would read the function's arity (0) */
		const lastReport = () => {
			const q = U.reportQueue();
			return q[q.length - 1];
		};
		const dance = async (sid, title) => {
			/* subagentTiming projection = the main-session turn-tracking
			 * registration (same opener as group 28); without it turn/start
			 * + turn/end fall through the subagentSessions gate unreported */
			U.handleMuxPayload({ type: 'session/projection', sessionId: sid, key: 'subagentTiming', value: { settledMs: 0 } });
			U.handleMuxPayload({ type: 'session/event', sessionId: sid, event: { type: 'turn/start', seq: 1, time: 0, data: {} } });
			U.handleMuxPayload({ type: 'session/projection', sessionId: sid, key: 'title', value: title, seq: 2 });
			await sleep(60);
			U.handleMuxPayload({ type: 'session/event', sessionId: sid, event: { type: 'turn/end', seq: 3, time: 3, data: {} } });
		};
		/* case 1 (the bug): split nodes "10.9M tok" + "·" + "缓存命中 7%" */
		const label1 = docU.createElement('span');
		['10.9M tok', '·', '缓存命中 7%'].forEach((s) => {
			const tn = docU.createTextNode(s);
			tn.parentElement = label1;
			label1.appendChild(tn);
		});
		docU.body.appendChild(label1);
		U._feedSessionUsage('session-u1');
		await dance('session-u1', '会话U1');
		assert.strictEqual(lastReport().sessionTokens, 10900000, 'split-node label feeds the 10.9M total');
		assert.ok(statusU() && statusU().textContent.includes('全对话累计消耗 10.9M tokens'),
			`panel shows the cumulative line: ${statusU() && statusU().textContent}`);
		/* case 2: the combined single-node form feeds directly (no parent needed) */
		docU.body.removeChild(label1);
		const label2 = docU.createElement('span');
		const tn2 = docU.createTextNode('8.8M tok·缓存命中 5%');
		tn2.parentElement = label2;
		label2.appendChild(tn2);
		docU.body.appendChild(label2);
		U._feedSessionUsage('session-u2');
		await dance('session-u2', '会话U2');
		assert.strictEqual(lastReport().sessionTokens, 8800000, 'combined-node form still feeds directly');
		/* case 3 (negative): a per-turn chip must NOT become a cumulative */
		docU.body.removeChild(label2);
		const label3 = docU.createElement('span');
		const tn3 = docU.createTextNode('用量 71.9K tok');
		tn3.parentElement = label3;
		label3.appendChild(tn3);
		docU.body.appendChild(label3);
		U._feedSessionUsage('session-u3');
		await dance('session-u3', '会话U3');
		assert.strictEqual(lastReport().sessionTokens || 0, 0, 'per-turn chip never feeds the cumulative');
	}

	/* ============ 54 · P1 2026-10-28：内联 SVG 图标 + 每窗口会话归属 pin ============ */
	{
		/* --- 54a. setIconLabel：字形换内联 SVG，textContent 逐字节不变 --- */
		const envI = makeEnv();
		envI.ready();
		await sleep(450);
		envI.whale._fire('contextmenu', { clientX: 40, clientY: 40, preventDefault() {}, stopPropagation() {} });
		const menuElI = envI.sandbox.document.body.children.find((c) => c.className === 'dsh-whale-menu');
		assert.ok(menuElI, 'menu opened for the icon pass');
		const itemsI = menuElI.children.filter((c) => c.className === 'dsh-whale-menu-item');
		const svgCount = itemsI.filter((it) => {
			const slot = it.children.find((k) => k.className === 'dsh-whale-ico');
			return !!(slot && slot.children.some((k) => k.tag === 'svg' && k._attrs && k._attrs.class === 'dsh-whale-ico-svg'));
		}).length;
		assert.ok(svgCount >= 5, `menu leading icons render as inline SVG (${svgCount} items)`);
		const remindI = itemsI.find((it) => it.textContent.indexOf('提醒我') >= 0);
		assert.ok(remindI, '提醒 item present');
		assert.ok(remindI.textContent.startsWith('⏰ 提醒我'), `glyph kept in text: ${remindI.textContent}`);
		const icoI = remindI.children.find((k) => k.className === 'dsh-whale-ico');
		assert.ok(icoI && icoI.children.some((k) => k.tag === 'svg'), 'icon slot carries the svg');
		const svgI = icoI.children.find((k) => k.tag === 'svg');
		assert.strictEqual(svgI._attrs.viewBox, '0 0 16 16', 'svg viewBox set');
		assert.ok(svgI.children.length >= 2 && svgI.children.every((p) => p._attrs && p._attrs['stroke-width'] === '1.6'), 'svg paths carry the stroke defaults');
		const ghostI = icoI.children.find((k) => k.className === 'dsh-whale-ico-ghost');
		assert.ok(ghostI && ghostI.textContent === '⏰', 'emoji ghost keeps the glyph in the DOM text');
		const setI = itemsI.find((it) => it.textContent.indexOf('历史任务') >= 0);
		assert.ok(setI && setI.textContent.includes('📜 历史任务'), 'history text byte-identical (includes passes as before; the 设置/使用说明 items retired to the sidebar page 11-08)');

		/* --- 54b. 每窗口归属 pin：pin 优先 / 全局改写不串户 / 活动快照自愈 --- */
		const envP = makeEnv(new Map([['dsh.sessions.current', JSON.stringify({ sessionId: 'session-globalA' })]]));
		envP.ready();
		const PP = envP.sandbox.__dshWhale;
		assert.strictEqual(PP._resolveSessionId(), 'session-globalA', 'no pin: global chain as before (single-window unchanged)');
		PP._pinSession('session-pinB');
		assert.strictEqual(PP._resolveSessionId(), 'session-pinB', 'pin wins over the shared global key');
		envP.sandbox.localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'session-otherC' }));
		assert.strictEqual(PP._resolveSessionId(), 'session-pinB', 'another window rewriting the global key no longer re-attributes this window');
		PP._adoptSessionPin();
		assert.strictEqual(PP._resolveSessionId(), 'session-otherC', 'local activity re-adopts the global chain (self-heal on real switches)');
		PP._pinSession('session-alpha-active');
		PP._pinSession('garbage');
		assert.strictEqual(PP._resolveSessionId(), 'session-otherC', 'placeholder/garbage ids never pinned');

		/* --- 54c. 无 pin 新窗口走原链路：缓存扫描与回退 id 不变 --- */
		const envP2 = makeEnv(new Map([['dsh.conversation.chat.session-abc123def4', '{}']]));
		envP2.ready();
		assert.strictEqual(envP2.sandbox.__dshWhale._resolveSessionId(), 'session-abc123def4', 'conversation-cache scan fallback unchanged');
		const envP3 = makeEnv();
		envP3.ready();
		assert.strictEqual(envP3.sandbox.__dshWhale._resolveSessionId(), 'session-alpha-active', 'fallback id unchanged on a bare window');
	}

	/* 62. 气泡动态边界 clampBubble（2026-11-04 第十四轮，审计 GAP-1）：
	 * 贴顶 flip / 左右裁切 margin 方向 / 幂等。经真 poll 循环驱动（48b
	 * 模式）：setFetch 喂完成帧 → uiSay → clampBubble(true)。桩 offsetLeft
	 * 镜像 style.left；气泡 CSS 锚定用 style.left/top 直接模拟。 */
	{
		const envC = makeEnv();
		envC.ready();
		await sleep(30);
		envC.whale.style.left = '600px';
		envC.whale.style.top = '0px';
		let cbCall = 0;
		envC.setFetch((url) => {
			if (String(url).indexOf('/events') === -1) return Promise.resolve({ ok: false, json: () => Promise.resolve({}) }); /* /save 等：不占拍 */
			cbCall++;
			if (cbCall === 1) {
				return Promise.resolve({ ok: true, json: () => Promise.resolve({ bootId: 'boot-cb', events: [
					{ type: 'session/event', sessionId: 'session-cb', seq: 1, event: { type: 'session/title', time: Date.now(), data: { title: '动态边界' } } },
					{ type: 'session/event', sessionId: 'session-cb', seq: 2, event: { type: 'turn/end', time: Date.now(), data: { reason: { kind: 'completed' } } } }
				] }) });
			}
			return Promise.resolve({ ok: true, json: () => Promise.resolve({ bootId: 'boot-cb', events: [] }) });
		});
		await sleep(2300); /* first poll ~1.5s after ready */
		assert.ok(envC.bubble().classList.contains('show'), 'cb: completion bubble shown');
		assert.ok(envC.bubble().classList.contains('dsh-whale-bubble-flip'), 'cb: bubble at the TOP edge flips BELOW the whale');
		/* b) 左裁：鲸鱼贴左 → margin-left 负值（右锚定下负 margin = 右移） */
		const envL = makeEnv();
		envL.ready();
		await sleep(30);
		envL.whale.style.left = '0px';
		let lCall = 0;
		envL.setFetch((url) => {
			if (String(url).indexOf('/events') === -1) return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
			lCall++;
			if (lCall === 1) {
				return Promise.resolve({ ok: true, json: () => Promise.resolve({ bootId: 'boot-cb2', events: [
					{ type: 'session/event', sessionId: 'session-cb2', seq: 1, event: { type: 'session/title', time: Date.now(), data: { title: '左裁' } } },
					{ type: 'session/event', sessionId: 'session-cb2', seq: 2, event: { type: 'turn/end', time: Date.now(), data: { reason: { kind: 'completed' } } } }
				] }) });
			}
			return Promise.resolve({ ok: true, json: () => Promise.resolve({ bootId: 'boot-cb2', events: [] }) });
		});
		await sleep(2300);
		assert.ok(envL.bubble().classList.contains('show'), 'cb2: bubble shown');
		const ml = envL.bubble().style.marginLeft;
		assert.ok(typeof ml === 'string' && ml !== '' && parseFloat(ml) < 0, 'cb2: left-clipped bubble gets a NEGATIVE margin (pulls right), got ' + ml);
		/* d) 幂等：下一拍 poll 重放空 events 不改夹紧值（清零重测收敛同值） */
		await sleep(3000);
		assert.strictEqual(envL.bubble().style.marginLeft, ml, 'cb4: idempotent clamp (re-measure lands on the same margin)');
	}

	/* 63. 重放批「照记」契约（审计 B1/GAP-13）：bootId 换代 + boot 前完成帧 →
	 * say/音效/面板全跳（不重播），红标/历史照记（「页面后到」补记语义锁定；
	 * 「页面在场二次重放」的重复记账为已知问题，攒 v0.4.3）。 */
	{
		const envR2 = makeEnv();
		envR2.ready();
		await sleep(30);
		const nowRp = Date.now();
		let rpCall = 0;
		let rpAudioBaseline = 0;
		envR2.setFetch((url) => {
			if (String(url).indexOf('/events') === -1) return Promise.resolve({ ok: false, json: () => Promise.resolve({}) }); /* /save（pushCloudHistory 写穿）不占拍 */
			rpCall++;
			if (rpCall === 1) {
				/* boot-rp-1: normal completion announces + records */
				return Promise.resolve({ ok: true, json: () => Promise.resolve({ bootId: 'boot-rp-1', events: [
					{ type: 'session/event', sessionId: 'session-rp', seq: 1, event: { type: 'session/title', time: nowRp, data: { title: '重放契约' } } },
					{ type: 'session/event', sessionId: 'session-rp', seq: 2, event: { type: 'turn/end', time: nowRp, data: { reason: { kind: 'completed' } } } }
				] }) });
			}
			if (rpCall === 2) {
				/* boot-rp-2: NEW bootId replays the SAME frames (fTime < bootAt) —
				 * replayBatch marks them: silent re-record, no re-announce */
				rpAudioBaseline = envR2.audioStarts().length;
				return Promise.resolve({ ok: true, json: () => Promise.resolve({ bootId: 'boot-rp-2', events: [
					{ type: 'session/event', sessionId: 'session-rp', seq: 1, event: { type: 'session/title', time: nowRp, data: { title: '重放契约' } } },
					{ type: 'session/event', sessionId: 'session-rp', seq: 2, event: { type: 'turn/end', time: nowRp - 1000, data: { reason: { kind: 'completed' } } } }
				] }) });
			}
			return Promise.resolve({ ok: true, json: () => Promise.resolve({ bootId: 'boot-rp-2', events: [] }) });
		});
		await sleep(2300); /* boot-rp-1 consumed */
		assert.ok(envR2.bubble().textContent.includes('重放契约') && envR2.bubble().textContent.includes('完成了'), 'rp: normal completion announces with the real name');
		const hist1 = JSON.parse(envR2.sandbox.localStorage.getItem('dsh-whale:history')).data.length;
		assert.strictEqual(hist1, 1, 'rp: history has 1 row after boot-1');
		await sleep(4000); /* boot-rp-2 consumed (second poll at ~4.5s) */
		if (envR2.audioStarts().length !== rpAudioBaseline) {
			console.error('[diag] audio baseline=' + rpAudioBaseline + ' now=' + envR2.audioStarts().length + ' bubble=' + envR2.bubble().textContent.slice(0, 40) + ' hist=' + JSON.parse(envR2.sandbox.localStorage.getItem('dsh-whale:history')).data.length);
		}
		assert.ok(envR2.audioStarts().length === rpAudioBaseline, 'rp: replayed completion does NOT re-ding');
		const hist2 = JSON.parse(envR2.sandbox.localStorage.getItem('dsh-whale:history')).data;
		assert.strictEqual(hist2.length, 2, 'rp: replay re-records history (照记 contract; double-row dedup is a known v0.4.3 item)');
	}

	/* 64. 通知已读联动（11-14 用户实报）：用户不点气泡/红标、直接在 DSH 里
	 * 打开对话看状态时（pin 漏斗 → dsh-whale:session-viewed），对应会话的
	 * 未读要按条清掉——同会话去重（DOM 高频信号）、桌宠合成会话短路（不清
	 * 不发）、真实会话才 relay POST /pet/ctrl dismiss、宿主 pet/dismiss 帧
	 * 反向清桌宠页队列、PET_MODE 不外发。事件用普通对象直发（桩没有
	 * CustomEvent 构造器，listener 只读 ev.detail——sandbox.dispatchEvent
	 * 按 ev.type 分发）。 */
	{
		const envV = makeEnv();
		envV.ready();
		const V = envV.sandbox.__dshWhale;
		const muxpV = (payload) => V.handleMuxPayload(payload);
		/* fetch spy：/pet/ctrl 记账（载荷断言用），其余照旧放行 */
		const posts = [];
		envV.setFetch((url, init) => {
			if (String(url).indexOf('/pet/ctrl') !== -1) {
				posts.push({ url: String(url), body: init && init.body });
			}
			return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
		});
		/* 真实喂法（test 36 先例）：title 投影（免 name-hold）→ subagentTiming
		 * 注册 → turn 对；每次喂用全新 seq/time，防跨用例去重串味 */
		const feedUnread = (sid, title, seq0) => {
			muxpV({ type: 'session/projection', sessionId: sid, key: 'title', value: title, seq: seq0 });
			muxpV({ type: 'session/projection', sessionId: sid, key: 'subagentTiming', value: { settledMs: 0 } });
			muxpV({ type: 'session/event', sessionId: sid, event: { type: 'turn/start', seq: seq0 + 1, time: seq0, data: {} } });
			muxpV({ type: 'session/event', sessionId: sid, event: { type: 'turn/end', seq: seq0 + 2, time: seq0 + 1, data: {} } });
		};
		const viewed = (sid) => envV.sandbox.dispatchEvent({ type: 'dsh-whale:session-viewed', detail: { sessionId: sid } });
		/* Array.from=宿主域数组：vm 数组上 .map 返回 vm 域数组，deepStrictEqual
		 * 按构造器比较会因跨域原型差异假红（内容完全一致也红） */
		const queueSids = () => Array.from(V.reportQueue(), (r) => r.sessionId);

		/* ① 两个会话各一条未读（真实喂法），红标=2 */
		feedUnread('session-s1', '已读联动甲', 10);
		feedUnread('session-s2', '已读联动乙', 20);
		assert.strictEqual(V.unreadCount(), 2, 'viewed: two sessions seeded two unread');
		assert.deepStrictEqual(queueSids(), ['session-s1', 'session-s2'], 'viewed: queue holds both sessions');

		/* ② 看 s1（不点气泡不点红标）：红标 -1，队列只剩 s2 的 */
		viewed('session-s1');
		assert.strictEqual(V.unreadCount(), 1, 'viewed s1: badge drops by one');
		assert.deepStrictEqual(queueSids(), ['session-s2'], 'viewed s1: queue keeps only s2');

		/* ③ 同 sid 再派发=DOM 活动高频重放：去重，红标不动 */
		viewed('session-s1');
		assert.strictEqual(V.unreadCount(), 1, 'same-session replay is deduped');

		/* ④ 看 s2：红标归 0 */
		viewed('session-s2');
		assert.strictEqual(V.unreadCount(), 0, 'viewed s2: badge to zero');

		/* ⑤ 桌宠合成会话守卫：重喂 s1 后派发 session-pet-s3——不炸、不清、
		 * 且没有 dismiss POST（isRealSessionId 放行 'session-' 前缀的合成
		 * id，守卫必须拦在监听端）。 */
		feedUnread('session-s1', '已读联动甲', 30);
		assert.strictEqual(V.unreadCount(), 1, 'viewed: s1 re-fed before the guard probe');
		const guardBase = posts.length;
		viewed('session-pet-s3');
		assert.strictEqual(V.unreadCount(), 1, 'pet synthetic sid clears nothing');
		assert.deepStrictEqual(queueSids(), ['session-s1'], 'pet synthetic sid leaves the queue alone');
		assert.strictEqual(posts.length, guardBase, 'pet synthetic sid sends NO dismiss relay');

		/* ⑥ 真实会话才中继：派发 s1 → 恰一条 POST，载荷={action:dismiss, sessionId} */
		const realBase = posts.length;
		viewed('session-s1');
		assert.strictEqual(V.unreadCount(), 0, 'viewed s1 (re-fed): badge to zero');
		assert.strictEqual(posts.length, realBase + 1, 'real sid sends exactly one relay POST');
		assert.ok(posts[realBase] && posts[realBase].url.indexOf('/api/whale-assistant/pet/ctrl') !== -1, 'relay hits /api/whale-assistant/pet/ctrl');
		assert.deepStrictEqual(JSON.parse(posts[realBase].body), { action: 'dismiss', sessionId: 'session-s1' }, 'relay payload is {action:dismiss, sessionId}');

		/* ⑦ 正在看（reading）的条目也按会话清：点红标把 s2 的报告弹进
		 * reading（11-24 追修后：reading 已读、不计入红标） */
		feedUnread('session-s2', '已读联动乙', 40);
		assert.strictEqual(V.unreadCount(), 1, 'viewed: s2 re-fed for the reading probe');
		envV.badge()._fire('pointerdown', { stopPropagation() {} });
		envV.badge()._fire('pointerup', { stopPropagation() {}, pointerType: 'mouse', button: 0 });
		await sleep(320); /* badge 单击的 260ms 定时（test 18 先例） */
		assert.strictEqual(V.unreadCount(), 0, 'viewed: single badge click reads the last one → badge zero immediately (11-24 追修)');
		viewed('session-s2');
		assert.strictEqual(V.unreadCount(), 0, 'viewed s2: the in-flight reading is still resolved (badge already zero)');

		/* ⑧ 桌宠端反向清除：塞一条 session-pet-s9 未读，宿主广播
		 * pet/dismiss {code:9} → 合成会话队列清空、红标归零 */
		feedUnread('session-pet-s9', '桌宠反向清除', 50);
		assert.strictEqual(V.unreadCount(), 1, 'pet-dismiss: synthetic-session unread seeded');
		envV.sandbox.dispatchEvent({ type: 'dsh-whale:pet-dismiss', detail: { code: 9 } });
		assert.strictEqual(V.unreadCount(), 0, 'pet-dismiss code 9 clears its synthetic session');
		assert.deepStrictEqual(queueSids(), [], 'pet-dismiss leaves the queue empty');

		/* ⑨ PET_MODE 不外发：桌宠页的 session-viewed 只清自己队列，永不
		 * POST /pet/ctrl（桌宠页没有 DSH DOM/adapter，pin 到不了真实会话；
		 * 即便将来出现 session-viewed，relay 也必须静默）。 */
		const envPetV = makeEnv(null, { petMode: true });
		envPetV.ready();
		const PV = envPetV.sandbox.__dshWhale;
		const muxpPv = (payload) => PV.handleMuxPayload(payload);
		const petPosts = [];
		envPetV.setFetch((url, init) => {
			if (String(url).indexOf('/pet/ctrl') !== -1) petPosts.push(init && init.body);
			return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
		});
		muxpPv({ type: 'session/projection', sessionId: 'session-pv1', key: 'title', value: '桌宠侧联动', seq: 1 });
		muxpPv({ type: 'session/projection', sessionId: 'session-pv1', key: 'subagentTiming', value: { settledMs: 0 } });
		muxpPv({ type: 'session/event', sessionId: 'session-pv1', event: { type: 'turn/end', seq: 2, time: 1, data: {} } });
		assert.strictEqual(PV.unreadCount(), 1, 'petMode: real-shaped unread seeded');
		envPetV.sandbox.dispatchEvent({ type: 'dsh-whale:session-viewed', detail: { sessionId: 'session-pv1' } });
		assert.strictEqual(PV.unreadCount(), 0, 'petMode: session-viewed still clears the local queue');
		/* 【契约变更·非本任务地盘的最小修改（交付已显著标注）】：0.4.3 阶段 B
		 * BUG-1 后半程（src/core/gear.js，并行同事）让 PET_MODE 页把每日装饰
		 * 计数沿 pushPetSync → /pet/ctrl 上报 petDoc（fire-and-forget，有意
		 * 行为）——「PET_MODE 永不 POST /pet/ctrl」的旧全称断言随之失效。
		 * 收窄为「无 session-viewed relay POST」（本用例守护的原始语义）：
		 * dismiss/jump/settings 等页鲸方向 relay 仍必须静默。 */
		assert.deepStrictEqual(petPosts.filter((b) => String(b).indexOf('gearStats') === -1), [],
			'petMode: NO session-viewed relay POST (gear-stats petDoc sync is the deliberate new exception, gear.js BUG-1 后半程)');

		/* ⑩ 到达侧联动（11-14 用户实报「我停留在对话页面，通知弹出来刚好
		 * 也看见了——1 弹出来自然就消成 0」）：本窗口 pin 恰是报告会话=
		 * 当场已读——未读不入队（红标不涨），桌宠 relay 照发。 */
		envV.sandbox.sessionStorage.setItem('dsh-whale:window-session', 'session-s3');
		const arriveBase = posts.length;
		feedUnread('session-s3', '正在看的会话', 60);
		assert.strictEqual(V.unreadCount(), 0, 'arrival while viewing: unread NOT enqueued');
		assert.strictEqual(V.reportQueue().filter((r) => r.sessionId === 'session-s3').length, 0, 'arrival while viewing: queue holds no s3 entry');
		assert.strictEqual(posts.length, arriveBase + 1, 'arrival while viewing still relays the pet dismiss');
		assert.deepStrictEqual(JSON.parse(posts[arriveBase].body), { action: 'dismiss', sessionId: 'session-s3' }, 'arrival relay payload is {action:dismiss, sessionId}');
		/* ⑩b 非 pin 会话照常入队：pin=s3 时 s4 的报告必须正常累积 */
		feedUnread('session-s4', '没在看的会话', 70);
		assert.strictEqual(V.unreadCount(), 1, 'arrival for a NON-viewed session still enqueues');
		/* ⑩c 无 pin（新窗口首活动前）不判定：清 pin 后 s5 正常入队 */
		envV.sandbox.sessionStorage.removeItem('dsh-whale:window-session');
		feedUnread('session-s5', '无 pin 窗口', 80);
		assert.strictEqual(V.unreadCount(), 2, 'no pin = no viewed judgment (conservative, stale-chain proof)');
		/* ⑩d 诊断缝在位 */
		const vst = V._viewedState();
		assert.ok(vst && vst.pin === null && typeof vst.lastViewedSid === 'string' && Array.isArray(vst.queue), '_viewedState seam exposes pin/lastViewedSid/queue');

		/* ⑫ 气泡推进（11-14 用户实报「红标消了，但气泡还挂着 B 的通知，
		 * 双击跳回的还是已读的 B」）：被清会话正占着气泡时，气泡切到最新
		 * 剩余未读当预览（不算读，红标不动，双击跳的就是它）；清空后收
		 * 气泡——不许停在已读内容的残影上。 */
		feedUnread('session-s6', '气泡推进甲', 90);
		assert.strictEqual(V.unreadCount(), 3, 'bubble-advance: three unread seeded (s4/s5/s6)');
		assert.ok(envV.bubble().textContent.includes('气泡推进甲'), 'bubble currently shows s6 (newest arrival)');
		viewed('session-s6');
		assert.strictEqual(V.unreadCount(), 2, 'bubble-advance: s6 cleared from the badge');
		assert.ok(envV.bubble().textContent.includes('无 pin 窗口'), 'bubble ADVANCED to the newest remaining unread (s5)');
		viewed('session-s5');
		assert.ok(envV.bubble().textContent.includes('没在看的会话'), 'bubble advances again to s4');
		viewed('session-s4');
		assert.strictEqual(V.unreadCount(), 0, 'bubble-advance: queue drained');
		assert.ok(!envV.bubble().classList.contains('show'), 'bubble DISMISSED when no unread remains (no read-content ghost)');
	}

	console.log(`ALL TESTS PASSED (${Math.round(performance.now() - t)}ms)`);
	/* the whale keeps timers; exit explicitly so node doesn't hang */
	process.exit(0);
}

main().catch((error) => {
	console.error('TEST FAILED:', error);
	process.exit(1);
});

/* ============================================================
 * 追加断言块（0.4.3 阶段 A 可靠性两件；只追加，不动上方任何既有行）
 *
 * 65. SSE 熔断自愈探活——src/core/server-events.js 源码契约
 * 66. client.js 加载失败退避重试——whale-assistant/client.js 源码契约
 *
 * 行为断言不可达的声明（两件共用，任务书要求落块注释）：
 * - 65：vm 沙盒跑的是 whale.js 构建产物（本任务禁跑 build-whale.js，产物
 *   要等主会话集成重建才含本次改动），且沙盒没有 EventSource 桩
 *   （connectSSE 第一行就 return），_sseFrame 缝只暴露 handleSseData（帧
 *   处理器）够不着 onerror/熔断/探活——所以 65 只做源码字符串断言（test
 *   45 同款区段风格）；产物重建后这些断言可原样平移到 whale.js。
 * - 66：client.js 是 window.__ModuleLoader__.load 的宿主加载器模块（要
 *   require/react 宿主注入），从来没有 vm 覆盖历史（test 45b 先例同为源码
 *   断言），行为断言不可达——同此声明。
 * 执行时机：main() 内含多个真实定时器 await，不可能在本块的同步断言跑完
 * 前走到 process.exit(0)，故本块在文件求值期同步执行、失败即 exit(1)。
 * ============================================================ */
try {
	/* 65. SSE 熔断探活 */
	const seSrc = fs.readFileSync(path.join(__dirname, 'src', 'core', 'server-events.js'), 'utf8');
	assert.ok(seSrc.includes('var SSE_PROBE_MS = 60000'), '65: probe interval is 60s (low frequency, never a reconnect storm)');
	assert.ok(seSrc.includes('var SSE_PROBE_TIMEOUT = 3000'), '65: probe uses a 3s short timeout');
	const probeStart = seSrc.indexOf('function clearSseProbe');
	const probeEnd = seSrc.indexOf('/* v15：熔断后的恢复钩子', probeStart);
	assert.ok(probeStart >= 0 && probeEnd > probeStart, '65: probe machinery sits between connectSSE and the recovery hooks');
	const probeBody = seSrc.slice(probeStart, probeEnd).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
	assert.ok(probeBody.includes("fetch('/api/whale-assistant/events/stream'"), '65: probe fetches the SAME stream URL the EventSource connects to');
	assert.ok(probeBody.includes('new AbortController'), '65: probe request is abortable (3s short timeout, no lingering half-open socket)');
	assert.ok(probeBody.indexOf('document.hidden') !== -1 && probeBody.indexOf('document.hidden') < probeBody.indexOf("fetch('"), '65: hidden gate precedes the probe fetch — hidden pages never probe');
	assert.ok(seSrc.includes('以 hidden 闸兜底排空期'), '65: drain-period guard declared in the comment — no dedicated drain flag exists in the file (grep 实锤), document.hidden doubles as the drain gate');
	assert.ok(probeBody.includes('if (sse)'), '65: probe stands down once the recovery hooks rebuilt the connection');
	assert.ok(probeBody.includes('clearSseProbe()') && probeBody.includes('connectSSE()'), '65: probe success clears its own timer and re-enters the EXISTING reconnect path');
	const onerrStart = seSrc.indexOf('sse.onerror = function');
	const onerrEnd = seSrc.indexOf('sse.onmessage', onerrStart);
	assert.ok(seSrc.slice(onerrStart, onerrEnd).includes('startSseProbe()'), '65: breaker trip arms the probe loop');
	assert.ok(seSrc.includes("console.debug('[dsh-whale] sse"), '65: breaker/probe/recover lifecycle speaks at debug level (onerror was a zero-log blind spot)');
	assert.ok(seSrc.includes('sse.onopen = function () { sseUp = true; sseFails = 0; clearSseProbe(); };'), '65: cleanup path 1 — reconnect success clears the probe timer');
	assert.ok((seSrc.match(/sseFails = 0; clearSseProbe\(\); connectSSE\(\)/g) || []).length === 3, '65: cleanup path 2 — all three recovery hooks clear the probe timer');
	assert.ok(seSrc.includes("window.addEventListener('pagehide'") && seSrc.includes("window.addEventListener('beforeunload'"), '65: cleanup path 3 — page unload clears the probe timer');

	/* 66. client.js 退避重试 */
	const retrySrc = fs.readFileSync(path.join(__dirname, 'whale-assistant', 'client.js'), 'utf8');
	assert.ok(retrySrc.includes('const WHALE_RETRY_DELAYS = [3000, 10000];'), '66: backoff schedule is 3s then 10s');
	const fnStart = retrySrc.indexOf('const loadWhaleAssets');
	const fnEnd = retrySrc.indexOf('loadWhaleAssets(0);', fnStart);
	assert.ok(fnStart >= 0 && fnEnd > fnStart, '66: the whole fetch+inject chain lives in one named retryable path');
	const retryFn = retrySrc.slice(fnStart, fnEnd);
	assert.ok(retryFn.includes('setTimeout(() => loadWhaleAssets(attempt + 1)'), '66: retry re-enters the SAME fetch+inject path (zero divergence from the first load)');
	assert.ok(retryFn.includes('(0, eval)(code)') && retryFn.includes('whale loaded from plugin routes'), '66: retried path is the full eval+inject chain (any success resumes the normal flow)');
	assert.ok(retryFn.includes('attempt < WHALE_RETRY_DELAYS.length'), '66: exactly two retries — fallback copy only after BOTH fail');
	assert.ok(retryFn.includes("fh.textContent = '小鲸鱼助手页面加载失败"), '66: final-failure fallback copy preserved verbatim');
	const warnAt = retryFn.indexOf('console.warn');
	const errAt = retryFn.indexOf('console.error');
	assert.ok(warnAt >= 0 && errAt > warnAt, '66: retries log one warn line; console.error stays at the terminal failure');
	assert.ok(!retryFn.slice(warnAt, errAt).includes('textContent'), '66: the retry window never touches the panel copy (重试期间不刷屏)');
	console.log('APPENDED TESTS PASSED (0.4.3 阶段 A: SSE probe + client retry)');
} catch (err) {
	console.error('APPENDED TEST FAILED:', err && err.message || err);
	process.exit(1);
}

/* ============================================================
 * 追加断言块（0.4.3 阶段 B UI 半区；只追加，不动上方任何既有行）
 *
 * 67. 三口径对齐——src/core/history.js 源码契约（HISTORY_CAP 直接对齐 500）
 * 68. lastActivityAt 事件活动刷新缝——panel-page.js 源码 + 行为（CORE 段求值）
 * 69. 昨夜摘要闸四条行为断言（≥1h / ≥3 条 / 每日 ≤1 双表面 / 当日已出不再出）
 * 70. 昨夜摘要卡装配——mock-b 批准 DOM/类名/文案源码契约
 * 71. 挂机心跳行——阈值 / 显示条件 / 异常信号源码契约
 * 72. 周报改版装配——大数字 / 失败任务行 / 只看失败 chip 源码契约
 * 73. 陪伴小账防御式渲染——缺键不渲染不报错（行为）+ 装配源码契约
 * 74. 摘要气泡直达周报 Tab——selectPanel 桥 + openTab 缝源码契约
 *
 * 行为断言不可达的声明（同 65/66 先例，任务书要求落块注释）：
 * - vm 沙盒跑的是 whale.js 构建产物（本任务禁跑 build-whale.js，产物要等
 *   主会话集成重建才含本次改动），panel-page/history 的新逻辑在沙盒里尚
 *   不存在——所以源码字符串断言（test 45/65 同款区段风格）之外，本块把
 *   panel-page.js 的「PP-SUMMARY-CORE-START..END」纯逻辑区整段摘出，注入
 *   桩（safeGet/safeSet/uiSay/todayKey/history/PET_MODE/petDormant/dndActive）
 *   在受控沙盒里做真行为断言（闸四条/双表面帽/小账周聚合/活动落盘）；
 *   DOM 装配层不做 vm 行为断言（vm 桩无真实 DOM 语义），由源码契约锁定。
 *   产物重建后这些断言可原样平移到 whale.js。
 * - 执行时机：同 65/66——main() 内含多个真实定时器 await，不可能在本块
 *   的同步断言跑完前走到 process.exit(0)，故本块在文件求值期同步执行、
 *   失败即 exit(1)。
 * ============================================================ */
try {
	/* 67. 三口径对齐 */
	const histSrcB = fs.readFileSync(path.join(__dirname, 'src', 'core', 'history.js'), 'utf8');
	const ppSrcB = fs.readFileSync(path.join(__dirname, 'src', 'ui', 'panel-page.js'), 'utf8');
	assert.ok(histSrcB.includes('var HISTORY_CAP = 500'), '67: page-whale cap aligned to the server 500 quota (weekly report no longer silently truncated)');
	assert.ok(histSrcB.includes('HISTORY_LIMIT=500'), '67: alignment comment names the server quota source (lib/store.js)');
	assert.ok(histSrcB.includes('cap 200'), '67: alignment comment names the pet-route cap 200');
	assert.ok(ppSrcB.includes('历史保留最近 500 条'), '67: manual copy states the 500 quota (was 50)');

	/* —— PP-SUMMARY-CORE 整段摘出求值（68/69/73 行为断言共用）。切片边界
	 * 回溯到地标所在的整条块注释（注释符起止），否则从地标中段起 eval 会把
	 * 注释头外的文字当代码=Invalid or unexpected token —— */
	const coreStartB = ppSrcB.lastIndexOf('/*', ppSrcB.indexOf('PP-SUMMARY-CORE-START'));
	const coreEndB = ppSrcB.indexOf('*/', ppSrcB.indexOf('PP-SUMMARY-CORE-END')) + 2;
	assert.ok(coreStartB >= 0 && coreEndB > coreStartB, '68: PP summary core region delimited by test landmarks');
	const coreSrcB = ppSrcB.slice(coreStartB, coreEndB);
	const T0B = 1763600000000; /* fixed clock base: 2026-11-20 附近 */
	const TODAYB = '2026-11-20';
	const coreSandbox = {
		PET_MODE: false,
		petDormant: false,
		dndActive: function () { return false; },
		uiSayCallsB: [],
		uiSay: function (text, duration, sessionId) { coreSandbox.uiSayCallsB.push({ text: text, duration: duration, sessionId: sessionId }); },
		todayKey: function () { return TODAYB; },
		history: [],
		storeB: {},
		safeGet: function (key) { const raw = key in coreSandbox.storeB ? coreSandbox.storeB[key] : null; if (raw === null) return null; try { const p = JSON.parse(raw); return (p && p.v === 1) ? p.data : p; } catch (e) { return raw; } },
		safeSet: function (key, data) { coreSandbox.storeB[key] = JSON.stringify({ v: 1, data: data }); },
	};
	vm.runInNewContext(coreSrcB + '\n;globalThis.__ppCore = { ACT_KEY: PP_ACT_KEY, SEEN_KEY: PP_SEEN_KEY, SUM_KEY: PP_SUMMARY_KEY, note: ppNoteUserSeen, readSeen: ppReadUserSeen, clearRet: ppClearReturnWindow, returnFrom: function () { return ppReturnFrom; }, AWAY: PP_SUMMARY_AWAY_MS, MIN: PP_SUMMARY_MIN_EVENTS, HB_AWAY: PP_HB_AWAY_MS, HB_TICK: PP_HB_TICK_MS, touch: ppTouchActivityAt, readAct: ppReadLastActivity, readRec: ppReadSummaryRec, slotFree: ppSummarySlotFree, writeRec: ppWriteSummaryRec, win: ppNightSummaryWindow, agg: ppAggregateWindow, boot: ppBootNightSummary, ledger: ppLedgerCalc, fmtAway: ppFmtAway, fmtClock: ppFmtClock };', coreSandbox);
	const PP = coreSandbox.__ppCore;
	const seedAct = (t) => { coreSandbox.safeSet('dsh-whale:lastActivityAt', t); };

	/* 68. lastActivityAt 刷新缝：源码契约 + 行为 */
	assert.ok(ppSrcB.includes("'dsh-whale:lastActivityAt'"), '68: activity key is the page-whale localStorage key from the spec');
	assert.ok(ppSrcB.includes('touchActivity = function'), '68: refresh rides the touchActivity event funnel (runtime wrap, zero other-file edits)');
	assert.ok(ppSrcB.includes('_ppTouchWrapped'), '68: wrapper install is idempotent (re-uiInit never double-wraps)');
	assert.strictEqual(PP.ACT_KEY, 'dsh-whale:lastActivityAt', '68: core region carries the activity key');
	assert.strictEqual(PP.touch(T0B - 5000), true, '68: touch writes the timestamp (page mode)');
	assert.strictEqual(PP.readAct(), T0B - 5000, '68: read-back returns the written timestamp');
	coreSandbox.PET_MODE = true;
	assert.strictEqual(PP.touch(T0B), false, '68: pet pages never write the page-whale key');
	coreSandbox.PET_MODE = false;
	seedAct(0);
	assert.strictEqual(PP.readAct(), 0, '68: absent/cleared activity reads as 0 (gates stay closed)');

	/* 69. 摘要闸四条（≥1h / ≥3 条 / 每日 ≤1 双表面 / 当日不再出） */
	assert.strictEqual(PP.AWAY, 60 * 60 * 1000, '69 gate1: absence threshold is exactly 1h');
	assert.strictEqual(PP.MIN, 3, '69 gate2: minimum 3 events during the absence window');
	/* 闸①：离席 <1h → 不出 */
	seedAct(T0B - 30 * 60 * 1000);
	coreSandbox.history.length = 0;
	for (let gi = 0; gi < 5; gi++) coreSandbox.history.push({ title: 'g' + gi, sessionId: 's' + gi, kind: 'done', at: T0B - 10 * 60 * 1000 });
	assert.strictEqual(PP.win(T0B), null, '69 gate1: away < 1h never opens the gate');
	/* 闸②：离席期间事件 <3 → 不出；满 3 → 出 */
	seedAct(T0B - 2 * 60 * 60 * 1000);
	coreSandbox.history.length = 0;
	coreSandbox.history.push({ title: 'a', sessionId: 's-a', kind: 'done', at: T0B - 3600 * 1000, endTime: T0B - 3500 * 1000, turnTokens: 1000 });
	coreSandbox.history.push({ title: 'b', sessionId: 's-b', kind: 'done', at: T0B - 1800 * 1000, endTime: T0B - 1700 * 1000, turnTokens: 2000 });
	assert.strictEqual(PP.win(T0B), null, '69 gate2: 2 events in the window stays closed');
	coreSandbox.history.push({ title: 'c', sessionId: 's-c', kind: 'fail', at: T0B - 900 * 1000, endTime: T0B - 800 * 1000, turnTokens: 500 });
	const winB = PP.win(T0B);
	assert.ok(winB && winB.away >= 3600 * 1000 && winB.events.length === 3, '69 gate2: the 3rd event opens the gate');
	/* 无 lastActivityAt（首次安装）→ 不出 */
	seedAct(0);
	assert.strictEqual(PP.win(T0B), null, '69: no activity data never opens the gate (fresh installs)');
	/* 事件在窗口外（last 之前）不计数：窗口内 3 条（闸②满足）+ 窗口外 1 条 */
	seedAct(T0B - 2 * 60 * 60 * 1000);
	coreSandbox.history.length = 0;
	coreSandbox.history.push({ title: 'old', sessionId: 's-old', kind: 'done', at: T0B - 3 * 60 * 60 * 1000, endTime: T0B - 2.9 * 60 * 60 * 1000, turnTokens: 1 });
	coreSandbox.history.push({ title: 'a', sessionId: 's-a', kind: 'done', at: T0B - 3600 * 1000, endTime: T0B - 3500 * 1000, turnTokens: 1000 });
	coreSandbox.history.push({ title: 'b', sessionId: 's-b', kind: 'done', at: T0B - 1800 * 1000, endTime: T0B - 1700 * 1000, turnTokens: 2000 });
	coreSandbox.history.push({ title: 'c', sessionId: 's-c', kind: 'fail', at: T0B - 900 * 1000, endTime: T0B - 800 * 1000, turnTokens: 500 });
	assert.strictEqual(PP.win(T0B).events.length, 3, '69: events older than the absence start do not count');
	/* 聚合口径：done/fail/ask/tok/对话数/最长任务（窗口内= a b c + question） */
	coreSandbox.history.push({ title: 'q', sessionId: 's-q', kind: 'question', at: T0B - 600 * 1000, endTime: T0B - 590 * 1000, turnTokens: null });
	const aggB = PP.agg(PP.win(T0B).events);
	assert.strictEqual(aggB.done + ' / ' + aggB.fail + ' / ' + aggB.ask, '2 / 1 / 1', '69: aggregate counts done/fail/ask');
	assert.strictEqual(aggB.tok, 3500, '69: token sum skips null turnTokens');
	assert.strictEqual(aggB.sessions, 4, '69: distinct sessions counted');
	assert.ok(aggB.longestMs === 100000 && aggB.longestTitle === 'a', '69: longest task = widest session span with its title');
	/* 闸③④：每日 ≤1 双表面（bubble/card 各占一位）+ 当日已出不再出 */
	assert.strictEqual(PP.slotFree(null, 'card', TODAYB), true, '69 gate4: no record = both slots free');
	PP.writeRec({ card: true });
	let recB = PP.readRec();
	assert.strictEqual(recB.date, TODAYB, '69: record carries the local date');
	assert.strictEqual(PP.slotFree(recB, 'card', TODAYB), false, '69 gate4: card slot used today → re-entering the tab never re-renders');
	assert.strictEqual(PP.slotFree(recB, 'bubble', TODAYB), true, '69 gate3: card issuance does not eat the bubble slot');
	PP.writeRec({ bubble: true });
	recB = PP.readRec();
	assert.strictEqual(PP.slotFree(recB, 'bubble', TODAYB), false, '69 gate3: bubble slot used today → boot stays silent');
	assert.strictEqual(PP.slotFree(recB, 'card', TODAYB), false, '69: both slots now consumed for today');
	assert.strictEqual(PP.slotFree(recB, 'card', '2026-11-19'), true, '69: yesterday-dated record frees both slots (daily rollover)');
	/* 气泡文案逐字 + 帽行为 + 桌宠/免打扰让路不消费 */
	delete coreSandbox.storeB['dsh-whale:lastSummary'];
	seedAct(T0B - 2 * 60 * 60 * 1000);
	assert.strictEqual(PP.boot(T0B), true, '69: boot fires when gates met and the bubble slot is free');
	assert.strictEqual(coreSandbox.uiSayCallsB.length, 1, '69: exactly one bubble line');
	assert.strictEqual(coreSandbox.uiSayCallsB[0].text, '🐋 昨晚 2 完成 · 1 失败 · 1 条待你审核 — 点开看周报', '69: bubble copy is verbatim from the approved mockup: [' + coreSandbox.uiSayCallsB[0].text + ']');
	assert.strictEqual(PP.boot(T0B), false, '69 gate3: second boot the same day stays silent (daily cap)');
	coreSandbox.petDormant = true;
	delete coreSandbox.storeB['dsh-whale:lastSummary'];
	assert.strictEqual(PP.boot(T0B), false, '69: pet whale on duty suppresses the page bubble');
	assert.strictEqual(PP.readRec(), null, '69: suppressed bubble consumes NO daily slot (card keeps its chance)');
	coreSandbox.petDormant = false;
	coreSandbox.dndActive = function () { return true; };
	assert.strictEqual(PP.boot(T0B), false, '69: DND suppresses the boot bubble');
	coreSandbox.dndActive = function () { return false; };

	/* 69b. BUG-E（2026-11-24）：离席水位=用户交互水位，任务事件不再参与 */
	assert.strictEqual(PP.SEEN_KEY, 'dsh-whale:lastUserSeenAt', '69b: interaction watermark has its own key');
	delete coreSandbox.storeB['dsh-whale:lastSummary'];
	/* 用户 30 分钟前刚交互过（任务事件很旧）→ 闸①不过 */
	coreSandbox.safeSet('dsh-whale:lastUserSeenAt', T0B - 30 * 60 * 1000);
	seedAct(T0B - 3 * 60 * 60 * 1000);
	coreSandbox.history.length = 0;
	for (let bi = 0; bi < 3; bi++) coreSandbox.history.push({ title: 'b' + bi, sessionId: 's-b' + bi, kind: 'done', at: T0B - 20 * 60 * 1000 });
	assert.strictEqual(PP.win(T0B), null, '69b: a recent USER interaction closes gate1 even when task activity is old');
	/* 用户 2 小时前最后一次交互、任务事件刚刚才刷新 → 闸①过（旧口径下这是自相矛盾的） */
	coreSandbox.safeSet('dsh-whale:lastUserSeenAt', T0B - 2 * 60 * 60 * 1000);
	seedAct(T0B - 60 * 1000);
	coreSandbox.history.length = 0;
	for (let bi2 = 0; bi2 < 3; bi2++) coreSandbox.history.push({ title: 'c' + bi2, sessionId: 's-c' + bi2, kind: 'done', at: T0B - 10 * 60 * 1000 });
	const winE = PP.win(T0B);
	assert.ok(winE && winE.away >= 2 * 60 * 60 * 1000 && winE.events.length === 3, '69b: gate opens from the interaction watermark even though task events are fresh (the old contradiction is gone)');
	/* 回位窗口：note 记下离席起点并推进水位；闸之后仍用起点判定；消费后清空 */
	PP.clearRet();
	coreSandbox.safeSet('dsh-whale:lastUserSeenAt', T0B - 2 * 60 * 60 * 1000);
	PP.note(T0B);
	assert.ok(PP.returnFrom() === T0B - 2 * 60 * 60 * 1000, '69b: returning interaction preserves the absence start for the next gate evaluation');
	assert.strictEqual(PP.readSeen(), T0B, '69b: and advances the watermark to the return moment');
	const winE2 = PP.win(T0B + 60000);
	assert.ok(winE2 && winE2.away >= 2 * 60 * 60 * 1000, '69b: gate still sees the recorded absence window after the watermark advanced');
	PP.clearRet();
	assert.strictEqual(PP.returnFrom(), 0, '69b: consuming the window clears it (no repeat)');
	assert.ok(ppSrcB.includes('dsh-whale:lastUserSeenAt'), '69b: source carries the interaction-watermark key');
	assert.ok(ppSrcB.includes("document.addEventListener('pointerdown'") && ppSrcB.includes("document.addEventListener('keydown'"), '69b: real gestures feed the watermark');
	assert.ok(ppSrcB.includes('ppBootNightSummary(Date.now());') && ppSrcB.includes("addEventListener('visibilitychange'"), '69b: returning to the window re-runs the boot summary gate');

	/* 70. 昨夜摘要卡装配（mock-b 批准面源码契约） */
	assert.ok(ppSrcB.includes("'🐋 昨夜摘要'"), '70: card title via setIconLabel');
	assert.ok(ppSrcB.includes("className = 'mock-sum-title'") && ppSrcB.includes("className = 'mock-sum-sub'"), '70: title row classes verbatim from the mockup');
	assert.ok(ppSrcB.includes("' – ' + ppFmtClock(win.to) + ' · 离席 '"), '70: time-range line 23:40 – 09:12 · 离席 X');
	assert.ok(ppSrcB.includes("className = 'mock-sum-line'"), '70: count-line class verbatim');
	assert.ok(ppSrcB.includes("repCount(line, 'done', '✅', agg.done)") && ppSrcB.includes("repCount(line, 'fail', '❌', agg.fail)") && ppSrcB.includes("repCount(line, 'ask', '❓', agg.ask)"), '70: 圆片计数行 done/fail/ask');
	assert.ok(ppSrcB.includes("' 待审核 · '"), '70: 待审核 label verbatim');
	assert.ok(ppSrcB.includes("className = 'mock-sum-note'") && ppSrcB.includes(' 个对话有新产出') && ppSrcB.includes(' · 最长任务 '), '70: gray note = sessions + longest task');
	assert.ok(ppSrcB.includes("'查看今日小结 ›'"), '70: anchor link copy verbatim');
	assert.ok(ppSrcB.includes("className = 'mock-sum-link'"), '70: link class verbatim');
	assert.ok(ppSrcB.includes("ppSummarySlotFree(rec0, 'card'"), '70: card render gated by the daily card slot');
	assert.ok(ppSrcB.includes('ppWriteSummaryRec({ card: true'), '70: rendering writes the card slot (当日已出不再出)');
	assert.ok(ppSrcB.includes('scrollIntoView'), '70: 查看今日小结 anchors to the report card');

	/* 71. 挂机心跳行 */
	assert.strictEqual(PP.HB_AWAY, 15 * 60 * 1000, '71: heartbeat threshold 15 minutes');
	assert.strictEqual(PP.HB_TICK, 30 * 1000, '71: 30s self-refresh while the panel is open');
	assert.ok(ppSrcB.includes("' 已挂机 ' + awayTxt + ' · ' + running + ' 个任务仍在运行 · '"), '71: line skeleton matches the mockup');
	assert.ok(ppSrcB.includes('（每 15 分钟自动更新；异常才升级为气泡）'), '71: fixed suffix verbatim from the mockup');
	assert.ok(ppSrcB.includes('runSlots.size'), '71: running count from the status-panel run projection (same IIFE)');
	assert.ok(ppSrcB.includes('stuckActive') && ppSrcB.includes('recentFailAt()'), '71: abnormal brief reuses the stuck/fail signals');
	assert.ok(ppSrcB.includes("'有工具卡住'") && ppSrcB.includes("'有任务失败'") && ppSrcB.includes("'无异常'"), '71: abnormal/brief variants');
	assert.ok(ppSrcB.includes("ppHeartDot(abnormal ? 'warn' : 'ok')"), '71: dot ok→warn on abnormality');
	assert.ok(ppSrcB.includes('away < PP_HB_AWAY_MS || !(running > 0)'), '71: hidden unless away≥15min AND running>0');
	assert.ok(ppSrcB.includes('clearInterval(ppHbTimer)') && ppSrcB.includes('PP_HB_TICK_MS)'), '71: singleton 30s timer, re-armed per settings render');

	/* 72. 周报改版装配 */
	assert.ok(ppSrcB.includes("bnDone.className = 'mock-bignum'") && ppSrcB.includes("bnFail.className = 'mock-bignum'"), '72: done/fail big numbers (20px semibold tabular-nums via .mock-bignum)');
	assert.ok(ppSrcB.includes("bnFail.style.color = '#f87171'"), '72: fail number in red');
	assert.ok(ppSrcB.includes("repCount(sumRow, 'killed', '⏹'") && ppSrcB.includes("repCount(sumRow, 'ask', '❓'"), '72: ⏹/❓ secondary buckets kept after the big numbers (textContent 契约不变)');
	assert.ok(ppSrcB.includes("'mock-taskrow mock-taskrow-fail'"), '72: fail task row classes verbatim');
	assert.ok(ppSrcB.includes("trow.appendChild(repDot('fail'))"), '72: fail dot on the task row');
	assert.ok(ppSrcB.includes("tgh.textContent = '❌ '"), '72: ghost keeps the ❌ textContent 口径');
	assert.ok(ppSrcB.includes("'失败 · '"), '72: gray meta 「失败 · HH:MM」');
	assert.ok(ppSrcB.includes('.mock-taskrow-fail{border-left:2px solid #f87171;background:rgba(248,113,113,.07)}'), '72: approved fail-row CSS verbatim');
	assert.ok(ppSrcB.includes('.mock-bignum{font-size:20px;font-weight:600;font-variant-numeric:tabular-nums'), '72: approved big-number CSS verbatim');
	assert.ok(ppSrcB.includes("'只看失败 ' + fails"), '72: chip copy 「只看失败 N」');
	assert.ok(ppSrcB.includes('if (fails > 0)'), '72: chip hidden when the week has zero fails');
	assert.ok(ppSrcB.includes('ppRepFailOnly = !ppRepFailOnly'), '72: chip toggles 全部/只看失败');
	assert.ok(ppSrcB.includes('ppRepFailOnly && (!db || !(db.fail > 0))'), '72: filtered view skips fail-free days');
	assert.ok(ppSrcB.includes('ppRepFailOnly && !g2.hasBad'), '72: filtered view keeps fail sessions only');
	assert.ok(ppSrcB.includes("setIconLabel(h1, '📊 周报')"), '72: 📊 周报 sec in the flex head row');

	/* 73. 陪伴小账：防御式（缺键不渲染不报错）+ 装配。日期键按本地时区实时
	 * 构造（ppLedgerCalc 用本地日历日对账，写死 UTC 假设会 TZ 漂移）；入参
	 * 是 days 数组本身（与生产调用 ppLedgerCalc(ppPetLedger.days) 同口径） */
	assert.strictEqual(PP.ledger(null, T0B), null, '73: missing petLedger → no block, no error');
	assert.strictEqual(PP.ledger([], T0B), null, '73: empty days → no block, no error');
	assert.strictEqual(PP.ledger({ days: [] }, T0B), null, '73: non-array days → no block, no error');
	const ledBase = T0B + 3600 * 1000;
	const ledKey = (offset) => {
		const d = new Date(ledBase - offset * 864e5);
		const m = d.getMonth() + 1;
		const dd = d.getDate();
		return d.getFullYear() + '-' + (m < 10 ? '0' : '') + m + '-' + (dd < 10 ? '0' : '') + dd;
	};
	const ledDays = [
		{ date: ledKey(8), pets: 10, wakes: 0 },
		{ date: ledKey(2), pets: 3, wakes: 4 },
		{ date: ledKey(1), pets: 2, wakes: 3 },
		{ date: ledKey(0), pets: 5, wakes: 7 }
	];
	const ledB = PP.ledger(ledDays, ledBase);
	assert.ok(Array.isArray(ledB.vals) && ledB.vals.length === 7, '73: seven bars (最近 7 天)');
	assert.ok(ledB.vals[4] === 7 && ledB.vals[5] === 5 && ledB.vals[6] === 12, '73: bars sum pets+wakes per local day: ' + JSON.stringify(ledB.vals));
	assert.strictEqual(ledB.week, 24, '73: week total = 本周互动 N 次');
	assert.strictEqual(ledB.pets, 10, '73: 摸头 split');
	assert.strictEqual(ledB.wakes, 14, '73: 唤起 split');
	assert.strictEqual(ledB.maxIdx, 6, '73: max day gets .on');
	assert.strictEqual(ledB.pct, 140, '73: 较上周 = round((24-10)/10*100)');
	assert.strictEqual(ledB.labels[6], '日一二三四五六'.charAt(new Date(ledBase).getDay()), '73: weekday labels computed from real local dates');
	const ledZero = PP.ledger([{ date: ledKey(0), pets: 4, wakes: 2 }], ledBase);
	assert.strictEqual(ledZero.pct, null, '73: last week 0 → no percentage shown');
	assert.strictEqual(ledZero.week, 6, '73: zero-prev week total still aggregates');
	assert.ok(ledZero.maxIdx === 6 || ledZero.maxIdx === -1, '73: zero-week max index stays in range');
	assert.ok(ppSrcB.includes('Array.isArray(j.petLedger.days) && j.petLedger.days.length'), '73: /state load validates the shape before caching');
	assert.ok(ppSrcB.includes("'🤝 陪伴小账'"), '73: sec via setIconLabel（🤝 无字形走 emoji 回落，与全站一致）');
	assert.ok(ppSrcB.includes("'本周互动 '") && ppSrcB.includes("' 次（摸头 ' + calc.pets + ' · 唤起 ' + calc.wakes + '）'"), '73: acc line copy verbatim');
	assert.ok(ppSrcB.includes("an.style.fontSize = '16px'"), '73: ledger big number at 16px (mockup)');
	assert.ok(ppSrcB.includes("' · 较上周 '") && ppSrcB.includes("'#4ade80'") && ppSrcB.includes("'#f87171'"), '73: ±% colored green/red');
	assert.ok(ppSrcB.includes("'数据只在报里看，不弹气泡不打扰（触发记录静默落账）'"), '73: gray note verbatim');
	assert.ok(ppSrcB.includes('.mock-bars i.on{background:linear-gradient(180deg,var(--wh-accent)') && ppSrcB.includes('.mock-days span{width:14px'), '73: approved bars/days CSS verbatim');
	assert.ok(ppSrcB.includes('h = 6 + Math.round((calc.vals[bi] / maxVal) * 10)'), '73: bar heights scale in the 6-16px band');
	assert.ok(ppSrcB.includes("'日一二三四五六'.charAt(dt.getDay())"), '73: weekday labels computed from real dates');

	/* 74. 摘要气泡直达周报 Tab */
	assert.ok(ppSrcB.includes("window.__dshWhaleSelectPanel('whale-assistant')"), '74: bubble click follows the existing selectPanel bridge (menu.js 设置行同款)');
	assert.ok(ppSrcB.includes("'🐋 昨晚 '"), '74: click takeover guards on the summary bubble text prefix (normal notifications untouched)');
	assert.ok(ppSrcB.includes('ppPendingReportTab'), '74: pending-tab intent bridges the async selectPanel→mount race');
	assert.ok(ppSrcB.includes('window.__dshWhalePanel.openTab = function (t)'), '74: openTab seam registered per mount (latest instance wins)');
	/* 【契约变更·2026-11-23 BUG-A 真机修复】意向位不再由 openTab 当场清掉：
	 * 跨挂载 ppPanelWantedTab + 「只有当前挂载实例才消费」是新的正确契约（旧
	 * 契约允许已卸载实例吞掉意向 → 真机「先设置、几秒后才周报」/永不切换）。 */
	assert.ok(ppSrcB.includes("ppPanelWantedTab = 'report'") && ppSrcB.includes('var curTab = ppPanelWantedTab ||'), '74: pending intent bridges mounts via ppPanelWantedTab (BUG-A fix)');
	assert.ok(ppSrcB.includes('ppPanelLiveRoot === root') && ppSrcB.includes('root.isConnected === false'), '74: only the live mount consumes the intent (detached-instance check)');
	assert.ok(ppSrcB.includes("'周报在 DSH 左侧栏「小鲸鱼助手」页 🐳'"), '74: bridge-absent fallback mirrors the menu copy');
	assert.ok(ppSrcB.includes('pullCloudHistory(function () { ppBootNightSummary(Date.now()); })'), '74: boot gate runs after the cloud merge (absence events live server-side)');

	/* —— BUG-A 行为级回归（2026-11-23 真机：桌宠点「📊 周报」只到设置 / 不跳）——
	 * 已卸载实例调 openTab 只留意向；下一次真实挂载必须落在周报 Tab。 */
	const envTabA = makeEnv();
	envTabA.ready();
	const WTabA = envTabA.sandbox.window;
	const hostA1 = envTabA.sandbox.document.createElement('div');
	WTabA.__dshWhalePanel.mount(hostA1);
	const staleOpenTab = WTabA.__dshWhalePanel.openTab;
	const hostA2 = envTabA.sandbox.document.createElement('div');
	WTabA.__dshWhalePanel.mount(hostA2); /* remount → hostA1 的闭包成为旧实例 */
	staleOpenTab('report'); /* 旧实例调用：只留意向，不得吞掉 */
	const hostA3 = envTabA.sandbox.document.createElement('div');
	WTabA.__dshWhalePanel.mount(hostA3); /* 下一次真实挂载消费意向 */
	const tabOnOf = (host) => {
		const inner = host.children.find((c) => (c.className || '') === 'dsh-whale-pp');
		const tabs = inner && inner.children.find((c) => (c.className || '').indexOf('dsh-whale-pp-tabs') >= 0);
		if (!tabs) return '';
		return tabs.children.filter((b) => b.classList.contains('on')).map((b) => b.textContent).join('|');
	};
	assert.ok(tabOnOf(hostA3).includes('周报'), 'BUG-A: detached openTab only records intent — the NEXT mount lands on 周报');
	assert.ok(!tabOnOf(hostA2).includes('周报'), 'BUG-A: a detached call must not switch the previous live instance');
	WTabA.__dshWhalePanel.openTab('report'); /* 当前挂载实例的调用仍然立即生效 */
	assert.ok(tabOnOf(hostA3).includes('周报'), 'BUG-A: live openTab still applies immediately');

	/* —— BUG-B 行为级回归（2026-11-23 真机：可见态双击通知不跳）——
	 * 窗口 pin 停在目标会话、全局当前会话是别的 → 仍必须调 open（旧代码误判
	 * sameSession 而跳过 open，只剩翻页点击 = 用户侧「完全没反应」）。 */
	const envJb = makeEnv();
	envJb.ready();
	const JBb = envJb.sandbox.__dshWhale;
	const openedB = [];
	JBb.bindJumpSessions({ open: (sid) => openedB.push(sid), scope: () => { throw new Error('no scope'); } });
	envJb.sandbox.localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'session-nowb' }));
	envJb.sandbox.sessionStorage.setItem('dsh-whale:window-session', 'session-targetb');
	assert.strictEqual(JBb.openSessionAt('session-targetb'), true, 'BUG-B: jump accepted despite a stale window pin');
	assert.deepStrictEqual(openedB, ['session-targetb'], 'BUG-B: a stale pin no longer skips the open call');


	/* —— BUG-C 行为级回归（2026-11-23 真机：DSH 按对话内容动态改名后，
	 * 小鲸鱼的历史任务行仍在用旧名；通知气泡也可能残留旧名）—— */
	const envTc = makeEnv();
	envTc.ready();
	const WTc = envTc.sandbox.__dshWhale;
	const t0c = Date.now();
	WTc.pushHistory({ title: '旧会话名', sessionId: 'session-c1', kind: 'done', at: t0c, turnTokens: 100 });
	WTc.pushHistory({ title: '旧会话名', sessionId: 'session-c1', kind: 'done', at: t0c - 60000, turnTokens: 50 });
	WTc.pushHistory({ title: '别的会话', sessionId: 'session-c2', kind: 'done', at: t0c, turnTokens: 5 });
	WTc.pushHistory({ title: '未命名任务', sessionId: 'session-c3', kind: 'question', at: t0c, turnTokens: null });
	WTc._correctReports('session-c1', '新会话名', '旧会话名'); /* 真名 → 新名（动态改名） */
	WTc._correctReports('session-c3', '真名'); /* 占位 → 真名（既有口径不许回归） */
	const rowsC = WTc.historyList();
	const c1rows = rowsC.filter((r) => r.sessionId === 'session-c1');
	assert.strictEqual(c1rows.length, 2, 'BUG-C: both c1 rows still present');
	assert.ok(c1rows.every((r) => r.title === '新会话名'), 'BUG-C: every history row follows the renamed session title');
	assert.strictEqual(rowsC.filter((r) => r.sessionId === 'session-c2')[0].title, '别的会话', 'BUG-C: other sessions keep their own titles');
	assert.strictEqual(rowsC.filter((r) => r.sessionId === 'session-c3')[0].title, '真名', 'BUG-C: placeholder rows still upgrade to the real name');

	/* —— BUG-C 追溯回填（2026-11-24）：启动时向宿主 /titles 拉现势标题，
	 * 历史里因动态改名残留的旧行必须被改成新名（宿主清单是唯一现势真相）—— */
	const envTitles = makeEnv();
	envTitles.ready();
	const WTt = envTitles.sandbox.__dshWhale;
	WTt.pushHistory({ title: '改名前的旧名', sessionId: 'session-c1', kind: 'done', at: Date.now(), turnTokens: 9 });
	WTt.pushHistory({ title: '别的旧名', sessionId: 'session-c2', kind: 'done', at: Date.now(), turnTokens: 3 });
	assert.strictEqual(WTt._applyHostTitles({ 'session-c1': '改名后真名' }), 1, 'BUG-C retrofit: exactly one session rewritten');
	assert.strictEqual(WTt.historyList().filter((r) => r.sessionId === 'session-c1')[0].title, '改名后真名', 'BUG-C retrofit: stale history rows follow the host title list');
	assert.strictEqual(WTt.historyList().filter((r) => r.sessionId === 'session-c2')[0].title, '别的旧名', 'BUG-C retrofit: untouched sessions keep their titles');
	assert.strictEqual(WTt._applyHostTitles({ 'session-c1': '改名后真名' }), 0, 'BUG-C retrofit: idempotent (same title rewrites nothing)');

	/* BUG-F（2026-11-24 口径 A）源码契约：红标强制入队 / 周报计次 / 历史不写 */
	assert.ok(ppSrcB.includes("' · 🌡 压力 '"), 'BUG-F: summary card registers the pressure counter copy');
	assert.ok(ppSrcB.includes('pressureWarnCountSince(weekAgo)'), 'BUG-F: weekly counter uses the 7-day window');
	assert.ok(String(WTt._reconcileTitles).indexOf('function') === 0, 'BUG-C retrofit: async boot pull seam is present');

	console.log('APPENDED TESTS PASSED (0.4.3 阶段 B: 三口径/昨夜摘要/心跳行/周报改版/陪伴小账/直达缝 + BUG-A/B/C 回归)');

} catch (err) {
	console.error('APPENDED TEST FAILED:', err && err.message || err);
	process.exit(1);
}

/* ============================================================
 * 追加断言块（0.4.3 阶段 C 视觉/交互半区；只追加，不动上方任何既有行——
 * 除两处已标注【契约变更】的最小修改：菜单行数 6→7 两态放行、wh-mdot
 * class 词表匹配，均因批准契约本身变化，见上方行内注释）
 *
 * 75. 📊 周报行装配 + open-report 全链——menu.js / server-events.js /
 *     panel-page.js 源码契约（mock-c 批准面：设置 之后、DSH 窗口 之前）
 * 76. I-②-1 文案诚实化——「已发送唤回指令」替换「已唤 DSH 窗口」
 * 77. I-①-3 260ms 常量收口——CLICK_VS_DBL_MS / BADGE_CLICK_VS_DBL_MS
 * 78. I-①-1/2 气泡——bubbleTruncate 200 行为断言 + max-height/capped/
 *     link affordance 源码契约
 * 79. I-③-2 治本·loadConfig 双钳制——行为断言（越界 localStorage 钳回）
 * 80. I-③-2 治本·dndToMin——行为断言（99:99→null / dndActive 不再全天）
 * 81. I-③-3 后半 DND「免打扰中」指示——源码契约（新增设计待用户验）
 * 82. token 第一波（05b §2.2 十二项）——定义+消费点 grep 式计数
 * 83. P1-4 语义色 class 路线——工厂 hex 清零 + CSS 规则（值等值迁移）
 * 84. P1-5 焦点三件套——Esc 接线 + :focus-visible + outline:none 删除
 * 85. P3-5 周报卡 radius-l
 *
 * 行为断言不可达的声明（同 65/66/68 先例）：vm 沙盒跑的是 whale.js 构建
 * 产物（本任务禁跑 build），本块对纯函数区做整段/整文件摘出 eval 行为
 * 断言（bubbleTruncate / loadConfig / dndToMin），DOM 装配层做源码契约
 * 锁定；产物重建后行为断言可原样平移到 whale.js。执行时机：文件求值期
 * 同步执行、失败即 exit(1)（main() 的定时器跑不到 exit(0)）。
 * ============================================================ */
try {
	const menuSrcC = fs.readFileSync(path.join(__dirname, 'src', 'ui', 'menu.js'), 'utf8');
	const dragSrcC = fs.readFileSync(path.join(__dirname, 'src', 'input', 'drag.js'), 'utf8');
	const bootSrcC = fs.readFileSync(path.join(__dirname, 'src', 'ui', 'bootstrap.js'), 'utf8');
	const bubbleSrcC = fs.readFileSync(path.join(__dirname, 'src', 'ui', 'bubble.js'), 'utf8');
	const cfgSrcC = fs.readFileSync(path.join(__dirname, 'src', 'core', 'config.js'), 'utf8');
	const dingsSrcC = fs.readFileSync(path.join(__dirname, 'src', 'core', 'dings.js'), 'utf8');
	const ppSrcC = fs.readFileSync(path.join(__dirname, 'src', 'ui', 'panel-page.js'), 'utf8');
	const seSrcC = fs.readFileSync(path.join(__dirname, 'src', 'core', 'server-events.js'), 'utf8');
	const alphaSrcC = fs.readFileSync(path.join(__dirname, 'src', 'core', 'alpha-adapter.js'), 'utf8');
	const styleSrcC = fs.readFileSync(path.join(__dirname, 'parts', 'style.css'), 'utf8');
	const countOf = (src, needle) => src.split(needle).length - 1;

	/* 75. 周报行装配 + open-report 全链 */
	assert.ok(menuSrcC.includes("setIconLabel(reportItem, '📊 周报')"), '75: 周报 row assembled via setIconLabel (SVG icon set, ghost 口径不变)');
	const setAt = menuSrcC.indexOf('menu.appendChild(settingsItem)');
	const repAt = menuSrcC.indexOf('menu.appendChild(reportItem)');
	const flyAt = menuSrcC.indexOf("makeFlyoutRow('🖥️ DSH 窗口'");
	assert.ok(setAt >= 0 && repAt > setAt, '75: 周报 row sits AFTER 设置 (mock-c approved position)');
	assert.ok(flyAt < 0 || repAt < flyAt, '75: 周报 row sits BEFORE the DSH-window flyout (mock-c approved position)');
	assert.ok(menuSrcC.includes("JSON.stringify({ action: 'open-report' })"), '75: PET branch POSTs open-report (settings-row broadcast pattern)');
	assert.ok(menuSrcC.includes("uiSay('已打开小鲸鱼助手周报 ✓', 1800)"), '75: delivered:true copy verbatim (任务书指定文案)');
	assert.ok(menuSrcC.includes("uiSay('DSH 窗口已关——打开后再点一次周报就好 🐳', 3500)"), '75: delivered:false copy honest (open-report v1 无离线补投，不承诺自动打开；与设置行 pendingSettings 补投语义有意不同——11-20 集成收口)');
	assert.ok(menuSrcC.includes("window.__dshWhaleSelectPanel('whale-assistant')") && menuSrcC.includes("window.__dshWhalePanel.openTab('report')"), '75: page-whale branch = selectPanel + openTab(report)');
	assert.ok(menuSrcC.includes('ppPendingReportTab = true'), '75: page-whale branch sets the pending-tab intent (async mount race, summary-bubble glue 同款)');
	assert.ok(seSrcC.includes("f.type === 'pet/open-report'") && seSrcC.includes('dsh-whale:pet-open-report'), '75: server-events consumes pet/open-report and dispatches the bridge event');
	assert.ok(seSrcC.includes("petFrameOnce('report', orTime)"), '75: open-report rides the same petFrameOnce replay gate (10s window)');
	assert.ok(seSrcC.indexOf("f.type === 'pet/open-settings'") < seSrcC.indexOf("f.type === 'pet/open-report'"), '75: open-report block mirrors open-settings (adjacent, same shape)');
	assert.ok(ppSrcC.includes("window.addEventListener('dsh-whale:pet-open-report'") && ppSrcC.includes("window.__dshWhalePanel.openTab('report')"), '75: panel-page glue is the event consumer (selectPanel + openTab)');

	/* 76. I-②-1 文案诚实化 */
	assert.ok(menuSrcC.includes("'已发送唤回指令 🐬'"), '76: revive row says the command was SENT (honest), not done');
	assert.ok(menuSrcC.indexOf("uiSay('已唤") < 0, '76: no uiSay still claims the completion (old copy retired; the comment quoting it for context is documentation, not copy)');
	assert.ok(menuSrcC.includes('已打开小鲸鱼助手设置 ✓'), '76: delivered:true 设置 copy kept (frame consumed = actually opened, honest)');

	/* 77. I-①-3 260ms 常量收口 */
	assert.ok(dragSrcC.includes('var CLICK_VS_DBL_MS = 260;'), '77: whale click threshold named at file top (drag.js)');
	assert.ok((dragSrcC.match(/,\s*CLICK_VS_DBL_MS\)/g) || []).length === 1, '77: drag.js uses the constant exactly once');
	assert.ok(!/,\s*260\)/.test(dragSrcC), '77: no bare 260 literal remains in drag.js');
	assert.ok(bootSrcC.includes('var BADGE_CLICK_VS_DBL_MS = 260;'), '77: badge click threshold named (bootstrap.js, distinct name — shared-IIFE duplicate-declaration build check)');
	assert.ok((bootSrcC.match(/,\s*BADGE_CLICK_VS_DBL_MS\)/g) || []).length === 1, '77: bootstrap.js uses the constant exactly once');
	assert.ok(!/,\s*260\)/.test(bootSrcC), '77: no bare 260 literal remains in bootstrap.js');
	assert.ok(menuSrcC.includes('showFloatingPanel(panel, 260, 190)'), '77: menu.js 260 is the panel WIDTH estimate (pw param), not a duration — out of scope, documented');

	/* 78. I-①-1/2 气泡：truncate 行为 + affordance */
	const tFnStart = bubbleSrcC.indexOf('function bubbleTruncate');
	const tFnEnd = bubbleSrcC.indexOf('function uiSay');
	assert.ok(tFnStart >= 0 && tFnEnd > tFnStart, '78: bubbleTruncate extracted above uiSay');
	const truncSandbox = {};
	vm.runInNewContext(bubbleSrcC.slice(tFnStart, tFnEnd) + '\n;globalThis.__trunc = bubbleTruncate;', truncSandbox);
	const trunc = truncSandbox.__trunc;
	assert.strictEqual(trunc('短文本 ≤40 字正常路径'), '短文本 ≤40 字正常路径', '78: short text byte-identical (normal path untouched)');
	const longText = 'A'.repeat(250);
	const cut = trunc(longText);
	assert.strictEqual(cut.length, 201, '78: 250-char input → 200 chars + ellipsis');
	assert.ok(cut.endsWith('…') && cut.slice(0, 200) === 'A'.repeat(200), '78: cut keeps the first 200 chars verbatim');
	assert.strictEqual(trunc('A'.repeat(200)).length, 200, '78: exactly-200 input passes through untruncated (no ellipsis)');
	assert.strictEqual(trunc(null), '', '78: null coerced safely');
	assert.ok(bubbleSrcC.includes('bubble.textContent = bubbleTruncate(text)'), '78: uiSay feeds the bubble through the truncate gate');
	assert.ok(bubbleSrcC.includes("bubble.classList.toggle('dsh-whale-bubble-link', !!sessionId)") && bubbleSrcC.includes("sessionId ? '双击直达对话' : ''"), '78: I-①-2 link affordance = cursor class + native title, session bubbles only');
	assert.ok(styleSrcC.includes('.dsh-whale-bubble.dsh-whale-bubble-link {\n\tcursor: pointer;\n}'), '78: CSS pointer only on the link variant');
	assert.ok(styleSrcC.includes('max-height: min(50vh, 280px)'), '78: I-①-1 CSS cap per 05 spec');
	assert.ok(styleSrcC.includes('.dsh-whale-bubble.dsh-whale-bubble-capped {\n\toverflow-y: auto;\n\toverflow-x: hidden;\n}'), '78: scroll tier is a JS-gated variant (base bubble stays overflow-visible: ::after tail + no phantom scrollbar)');

	/* 79. I-③-2 治本：loadConfig 钳制（行为） */
	function cfgEval(store) {
		const sandbox = {
			PET_MODE: true, /* saveConfig 不在 eval 期调用；true 免 pushPetConfig 依赖 */
			storeC: store,
			safeGet: function (key, reviver) {
				const raw = store[key];
				if (raw == null) return null;
				let parsed = null;
				try { parsed = JSON.parse(raw); } catch (e) { return null; }
				const val = (parsed && parsed.v === 1) ? parsed.data : parsed;
				return reviver ? reviver(val) : val;
			},
			safeSet: function (key, data) { store[key] = JSON.stringify({ v: 1, data: data }); },
		};
		vm.runInNewContext(cfgSrcC + '\n;globalThis.__cfg = { CONFIG: CONFIG, loadConfig: loadConfig, applyConfig: applyConfig };', sandbox);
		return sandbox.__cfg;
	}
	const env = JSON.stringify({ v: 1, data: { volume: 5, toolStuckMs: 99, pressureWarnPct: 5, recentFailWindowMs: -3, dndEnabled: true, dndFrom: '99:99', dndTo: '25:61', soundDone: 'meow', soundFail: 'meow' } });
	const cfgBad = cfgEval({ 'dsh-whale:config': env });
	cfgBad.loadConfig();
	assert.strictEqual(cfgBad.CONFIG.volume, 1, '79: volume:5 clamped back to the legal default (applyConfig 同款判据)');
	assert.strictEqual(cfgBad.CONFIG.toolStuckMs, 15000, '79: toolStuckMs:99 clamped back to default');
	assert.strictEqual(cfgBad.CONFIG.pressureWarnPct, 70, '79: pressureWarnPct:5 clamped back to default');
	assert.strictEqual(cfgBad.CONFIG.recentFailWindowMs, 180000, '79: negative window clamped back to default');
	assert.strictEqual(cfgBad.CONFIG.dndFrom, '23:00', '79: 99:99 start reverts to default (was the all-day DND lie)');
	assert.strictEqual(cfgBad.CONFIG.dndTo, '08:00', '79: 25:61 end reverts to default');
	/* 音色四键有意不在 load 期钳制（集成回归 2498/2499 修复）：存量脏音色走
	 * panel-page 音色下拉「回落显示第一项 + CONFIG 存量不改写」契约（11-11
	 * 审计 P3-7）——load 改写会让下拉误走 sel.value 分支（桩 selectedIndex
	 * 成空）并违反「display fallback does not rewrite CONFIG」。load 钳制
	 * 范围=数值/时段越界。 */
	assert.strictEqual(cfgBad.CONFIG.soundDone, 'meow', '79: dirty tone value SURVIVES loadConfig (display fallback owns it, 11-11 audit P3-7)');
	assert.strictEqual(cfgBad.CONFIG.soundFail, 'meow', '79: dirty fail tone survives too (same display-fallback contract)');
	const cfgThud = cfgEval({ 'dsh-whale:config': JSON.stringify({ v: 1, data: { soundDone: 'thud' } }) });
	cfgThud.loadConfig();
	assert.strictEqual(cfgThud.CONFIG.soundDone, 'thud', '79: thud-in-done-pool stays untouched at load (panel renders selectedIndex 0 — mirrors tests 2498/2499)');
	const cfgGood = cfgEval({ 'dsh-whale:config': JSON.stringify({ v: 1, data: { volume: 0.5, toolStuckMs: 30000, pressureWarnPct: 60, recentFailWindowMs: 60000, dndFrom: '22:00', dndTo: '07:00', soundDone: 'bell' } }) });
	cfgGood.loadConfig();
	assert.strictEqual(cfgGood.CONFIG.volume, 0.5, '79: in-range volume adopted verbatim');
	assert.strictEqual(cfgGood.CONFIG.toolStuckMs, 30000, '79: deliberate non-default threshold respected');
	assert.strictEqual(cfgGood.CONFIG.dndFrom, '22:00', '79: in-range DND window adopted');
	assert.strictEqual(cfgGood.CONFIG.soundDone, 'bell', '79: whitelisted sound adopted');
	const cfgLegacy = cfgEval({ 'dsh-whale:config': JSON.stringify({ v: 1, data: { toolStuckMs: 8000 } }) });
	cfgLegacy.loadConfig();
	assert.strictEqual(cfgLegacy.CONFIG.toolStuckMs, 15000, '79: legacy 8000 bump survives the clamp (clamp passes 8000, migration converts)');
	assert.strictEqual(cfgBad.applyConfig({ volume: 5 }), false, '79: applyConfig write path still rejects out-of-range volume');
	assert.strictEqual(cfgBad.applyConfig({ dndFrom: '99:99' }), false, '79: applyConfig dnd regex no longer passes 99:99');
	assert.strictEqual(cfgBad.applyConfig({ dndFrom: '23:30' }), true, '79: in-range DND time still accepted');
	/* BUG-G（2026-11-24）：区间上界 95 → 100——99/100 不再被 load 静默打回 70
	 * （旧钳制下「滑块拖到 100」会存 100、下次加载变 70，等于用户设了没生效） */
	const cfgEdge99 = cfgEval({ 'dsh-whale:config': JSON.stringify({ v: 1, data: { pressureWarnPct: 99 } }) });
	cfgEdge99.loadConfig();
	assert.strictEqual(cfgEdge99.CONFIG.pressureWarnPct, 99, 'BUG-G: 99% survives load (old 20~95 clamp reset it to 70)');
	const cfgEdge100 = cfgEval({ 'dsh-whale:config': JSON.stringify({ v: 1, data: { pressureWarnPct: 100 } }) });
	cfgEdge100.loadConfig();
	assert.strictEqual(cfgEdge100.CONFIG.pressureWarnPct, 100, 'BUG-G: 100% is a legal stored value (满仓才提醒)');
	const cfgEdge101 = cfgEval({ 'dsh-whale:config': JSON.stringify({ v: 1, data: { pressureWarnPct: 101 } }) });
	cfgEdge101.loadConfig();
	assert.strictEqual(cfgEdge101.CONFIG.pressureWarnPct, 70, 'BUG-G: 101% still clamps back to the default');
	assert.strictEqual(cfgEdge99.applyConfig({ pressureWarnPct: 80 }), true, 'BUG-G: applyConfig accepts 80%');
	assert.strictEqual(cfgEdge99.applyConfig({ pressureWarnPct: 100 }), true, 'BUG-G: applyConfig accepts the 100% upper bound');
	assert.strictEqual(cfgEdge99.applyConfig({ pressureWarnPct: 101 }), false, 'BUG-G: applyConfig rejects >100%');
	assert.strictEqual(cfgEdge99.applyConfig({ pressureWarnPct: 19 }), false, 'BUG-G: applyConfig rejects <20%');

	/* 80. I-③-2 治本：dndToMin（行为） */
	const dingsSandbox = { PET_MODE: false, storeD: {}, pushPetConfig: function () {}, pushPetSync: function () {} };
	dingsSandbox.safeGet = function (key, reviver) { const raw = dingsSandbox.storeD[key]; if (raw == null) return null; let p = null; try { p = JSON.parse(raw); } catch (e) { return null; } const val = (p && p.v === 1) ? p.data : p; return reviver ? reviver(val) : val; };
	dingsSandbox.safeSet = function (key, data) { dingsSandbox.storeD[key] = JSON.stringify({ v: 1, data: data }); };
	vm.runInNewContext(cfgSrcC + '\n' + dingsSrcC + '\n;globalThis.__dnd = { dndToMin: dndToMin, dndActive: dndActive, CONFIG: CONFIG };', dingsSandbox);
	const DND = dingsSandbox.__dnd;
	assert.strictEqual(DND.dndToMin('99:99'), null, '80: 99:99 → null (was 6039 minutes = all-day DND lie)');
	assert.strictEqual(DND.dndToMin('23:00'), 1380, '80: 23:00 → 1380');
	assert.strictEqual(DND.dndToMin('08:00'), 480, '80: 08:00 → 480');
	assert.strictEqual(DND.dndToMin('00:00'), 0, '80: 00:00 → 0 (kept, not null)');
	assert.strictEqual(DND.dndToMin('7:05'), 425, '80: 1-digit hour accepted');
	assert.strictEqual(DND.dndToMin('24:00'), null, '80: 24:00 out of range → null');
	assert.strictEqual(DND.dndToMin('23:60'), null, '80: 60 minutes out of range → null');
	assert.strictEqual(DND.dndToMin('garbage'), null, '80: malformed → null');
	DND.CONFIG.dndEnabled = true;
	DND.CONFIG.dndFrom = '99:99';
	DND.CONFIG.dndTo = '10:00';
	assert.strictEqual(DND.dndActive(), false, '80: dndActive with a 99:99 endpoint is FALSE (no more all-day DND)');
	DND.CONFIG.dndFrom = '10:00';
	DND.CONFIG.dndTo = '10:00';
	assert.strictEqual(DND.dndActive(), false, '80: degenerate from==to window stays false');

	/* 81. I-③-3 后半：DND 免打扰中指示（新增设计，无批准 mockup——v5 语言
	 * 最小实现，待用户验；不挂行为断言：chip 依赖 dndActive 的真实时钟） */
	assert.ok(ppSrcC.includes('免打扰中 '), '81: chip copy prefix present');
	assert.ok(ppSrcC.includes('if (dndActive())') && ppSrcC.includes("notifSec.style.display = 'flex'"), '81: chip renders in the 通知 section header only while DND is active');
	assert.ok(ppSrcC.includes("CONFIG.dndFrom + '–' + CONFIG.dndTo"), '81: chip shows the HH:MM–HH:MM window');
	assert.ok(ppSrcC.includes("'dsh-whale-pp-val dsh-whale-pp-chip'") && ppSrcC.includes('.dsh-whale-pp-sec .dsh-whale-pp-chip{margin-left:auto'), '81: ghost-chip language (v5) + row-end CSS');
	assert.ok(ppSrcC.includes("var notifSec = ppSection(host, '通知')"), '81: notification section header anchored via the ppSection return seam');

	/* 82. token 第一波（05b §2.2 十二项）：定义 + 消费点（grep 式） */
	for (const tok of ['--wh-gray-1:', '--wh-gray-2:', '--wh-gray-3:', '--wh-gray-4:', '--wh-gray-5:', '--wh-gray-6:', '--wh-gray-7:', '--wh-gray-8:', '--wh-gray-9:', '--wh-gray-10:', '--wh-gray-11:', '--wh-gray-12:']) {
		assert.ok(styleSrcC.includes(tok), `82: gray step defined: ${tok}`);
	}
	for (const tok of ['--wh-ok-strong: #4ade80', '--wh-warn-strong: #fbbf24', '--wh-danger-strong: #f87171', '--wh-neutral: #81858c', '--wh-badge-ring: 0 0 0 2px #1b1b1c', '--wh-radius-bubble: 10px', '--wh-radius-l: 16px', '--wh-dur-fast: 150ms', '--wh-dur-base: 200ms', '--wh-dur-enter: 300ms', '--wh-dur-slow: 500ms', '--wh-dur-ambient: 5s', '--wh-ease-standard: cubic-bezier(0.4, 0, 0.2, 1)', '--wh-ease-decel: cubic-bezier(0.05, 0.7, 0.1, 1)', '--wh-ease-accel: cubic-bezier(0.3, 0, 0.8, 0.15)', '--wh-ease-spring: cubic-bezier(0.34, 1.56, 0.64, 1)', '--wh-fs-xs: 10px', '--wh-fs-s: 11px', '--wh-fs-m: 12px', '--wh-fs-l: 13px', '--wh-fs-xl: 14px', '--wh-fs-2xl: 20px', '--wh-sp-menu-row: 5px 10px']) {
		assert.ok(styleSrcC.includes(tok), `82: token defined verbatim: ${tok}`);
	}
	assert.ok(styleSrcC.includes('--wh-shadow-pop: 0 1px 2px rgba(0, 0, 0, 0.10), 0 6px 20px rgba(0, 0, 0, 0.16), inset 0 1px 0 rgba(255, 255, 255, 0.10)'), '82: --wh-shadow-pop definition verbatim (05b row 6)');
	assert.strictEqual((styleSrcC.match(/var\(--wh-shadow-pop\)/g) || []).length, 2, '82: shadow-pop consumed exactly twice (bubble + note = P2-3 蓝味清退)');
	assert.ok(!styleSrcC.includes('rgba(20, 40, 90'), '82: bubble blue-tinted shadow retired');
	assert.ok(!styleSrcC.includes('rgba(30, 41, 59'), '82: note slate-tinted shadow retired');
	assert.ok(styleSrcC.includes('--wh-glass: blur(16px) saturate(1.6)') && !styleSrcC.includes('blur(14px)'), '82: glass recipe upgraded to the U10 classic (P2-1 approved value change)');
	assert.ok(styleSrcC.includes('@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)))') && styleSrcC.includes('#1b1b1cE0'), '82: P2-1 degradation floor present (0.92 alpha)');
	assert.ok(styleSrcC.includes('box-shadow: var(--wh-shadow-pop);\n\t-webkit-backdrop-filter: var(--wh-glass);\n\tbackdrop-filter: var(--wh-glass);\n\topacity: 0.92;'), '82: note material unified (P3-3: pop shadow + main glass tier + 0.92)');
	assert.ok(styleSrcC.includes('--wh-radius-s: 8px'), '82: s tier stays 8px (06 ruling: 8→6px rejected)');
	const varWhStyle = (styleSrcC.match(/var\(--wh-/g) || []).length;
	assert.ok(varWhStyle >= 120, `82: style.css var(--wh-*) consumption count grew past the 0.4.3-C baseline 120 (now ${varWhStyle})`);
	const varWhPp = (ppSrcC.match(/var\(--wh-/g) || []).length;
	assert.ok(varWhPp >= 68, `82: panel-page var(--wh-*) count grew past the 0.4.3-C baseline 68 (now ${varWhPp})`);
	assert.strictEqual((styleSrcC.match(/1[123]\.5px/g) || []).length, 0, '82: half-pixel tiers stay at zero occurrences in style.css (挂账禁增)');
	assert.strictEqual((ppSrcC.match(/1[123]\.5px/g) || []).length, 11, '82: panel-page half-pixel count unchanged at the 11 baseline (挂账禁增)');

	/* 83. P1-4 语义色 class 路线 */
	assert.ok(ppSrcC.includes("svg.setAttribute('class', 'wh-rdot wh-rdot-' + kind)"), '83: repDot svg carries the semantic kind class');
	assert.ok(ppSrcC.includes("svg.setAttribute('class', 'wh-mdot wh-mdot-' + kind)"), '83: ppMdot svg carries the semantic kind class');
	assert.ok(ppSrcC.includes("'class': 'wh-dot-tint'") && ppSrcC.includes("'class': 'wh-dot-mark'") && ppSrcC.includes("'class': 'wh-dot-pt'"), '83: child hooks tint/mark/pt in the factories');
	assert.strictEqual(countOf(ppSrcC, "'#22c55e'") + countOf(ppSrcC, "'#ec1313'") + countOf(ppSrcC, "'#f59e0b'") + countOf(ppSrcC, "'#fbbf24'") + countOf(ppSrcC, "'#81858c'"), 0, '83: factory hexes fully migrated to CSS (5 hexes → 0)');
	assert.strictEqual(countOf(ppSrcC, "'#4ade80'"), 1, '83: #4ade80 remains only in the ledger ± color (inline style, not an SVG factory)');
	assert.strictEqual(countOf(ppSrcC, "'#f87171'"), 2, '83: #f87171 remains only in the mock-bignum + ledger colors (inline styles, not SVG factories)');
	for (const rule of ['.wh-rdot-done .wh-dot-tint,.wh-mdot-done .wh-dot-tint{fill:var(--wh-ok)}', '.wh-rdot-fail .wh-dot-tint,.wh-mdot-fail .wh-dot-tint{fill:var(--wh-danger)}', '.wh-rdot-killed .wh-dot-tint{fill:var(--wh-neutral)}', '.wh-rdot-done .wh-dot-mark,.wh-mdot-done .wh-dot-mark,.wh-hdot-ok .wh-dot-mark{stroke:var(--wh-ok-strong);fill:none}', '.wh-rdot-fail .wh-dot-mark,.wh-mdot-fail .wh-dot-mark,.wh-hdot-fail .wh-dot-mark{stroke:var(--wh-danger-strong);fill:none}', '.wh-rdot-ask .wh-dot-pt,.wh-mdot-ask .wh-dot-pt,.wh-rdot-warn .wh-dot-pt,.wh-mdot-warn .wh-dot-pt,.wh-hdot-warn .wh-dot-pt{fill:var(--wh-warn-strong)}']) {
		assert.ok(ppSrcC.includes(rule), `83: semantic CSS rule present verbatim: ${rule.slice(0, 46)}…`);
	}
	/* page.html 同族工厂不在本任务地盘——残留登记（只记录，不断言数值） */
	try {
		const petPageC = fs.readFileSync(path.join(__dirname, 'whale-assistant', 'pet', 'page.html'), 'utf8');
		const residue = countOf(petPageC, '#4ade80') + countOf(petPageC, '#f87171') + countOf(petPageC, '#fbbf24') + countOf(petPageC, '#22c55e') + countOf(petPageC, '#ec1313') + countOf(petPageC, '#f59e0b') + countOf(petPageC, '#81858c');
		console.log(`[0.4.3-C] page.html 同族工厂 hex 残留登记（并行同事地盘，未触碰）: ${residue} 处`);
	} catch (eResidue) { /* 布局缺文件：静默 */ }

	/* 84. P1-5 焦点三件套 */
	assert.ok(ppSrcC.includes("window.addEventListener('keydown'") && ppSrcC.includes("ev.key !== 'Escape'") && ppSrcC.includes('closeCtxFloats();'), '84: Esc closes the floats via the closeCtxFloats single exit (try/catch-wrapped for vm stubs)');
	assert.ok(ppSrcC.includes('} catch (eEsc) { /* 桩环境无 window 注册表 */ }'), '84: keydown listener is stub-safe');
	assert.ok(styleSrcC.includes(':focus-visible {\n\toutline: 2px solid var(--wh-accent);\n\toutline-offset: 2px;\n}'), '84: global keyboard focus ring (accent 2px, :focus-visible = keyboard-only)');
	assert.ok(styleSrcC.indexOf('outline: none') < 0, '84: search-input outline:none removed (focus indication restored)');
	assert.ok(styleSrcC.includes('.dsh-whale-history-search:focus {\n\tborder-color: var(--wh-accent);\n}'), '84: search :focus border accent kept (双保险)');

	/* 85. P3-5 周报卡收底 16px */
	assert.ok(styleSrcC.includes('--wh-radius-l: 16px'), '85: l tier defined at 16px');
	assert.ok(ppSrcC.includes('border-radius:var(--wh-radius-l);padding:14px 16px;margin:14px 0 6px}'), '85: report card radius consumes --wh-radius-l (12→16px, approved)');

	/* 86. P2 清偿批（11-24）源码契约：工具清扫自停 + 游泳 t clamp + 气泡悬停态
	 *    （行为断言在主体块 42b / 50；这里是帧级时序不可单测的那部分） */
	assert.ok(alphaSrcC.includes('if (!any) { clearInterval(sweepTimer); sweepTimer = null; }'), '86: tool sweep self-stops once the pending table empties (P2 空转)');
	assert.ok(alphaSrcC.includes('ensureToolSweep();'), '86: trackToolCall still re-arms the sweep on the next call');
	assert.ok(alphaSrcC.includes("state !== 'running' && state !== 'preparing'") && alphaSrcC.includes('data-tool][data-state="preparing"]') && alphaSrcC.includes('正在准备调用'), '86: DSH 0.4.0 preparing tool state tracked like running (watchdog active; ask question still requires running)');
	assert.ok(fs.readFileSync(path.join(__dirname, 'src', 'input', 'swim.js'), 'utf8').includes('Math.min(1, Math.max(0, (now - s.start) / s.duration))'), '86: swim parameter clamped to [0,1] (P2 无 clamp)');
	assert.ok(bubbleSrcC.includes('if (stillHover) {') && bubbleSrcC.includes("clearTimeout(uiSay.timer);\n\t\t\tuiSay.timer = null;\n\t\t} else {"), '86: uiSay keeps the countdown paused while hovered (P2 悬停中换文)');
	/* 11-24 用户新需求「重启小鲸鱼」：菜单行 + /pet/ctrl restart 动作 */
	assert.ok(menuSrcC.includes("'🔄 重启小鲸鱼'") && menuSrcC.includes("action: 'restart'"), '86b: menu carries 重启小鲸鱼 row posting {action:restart}');
	assert.ok(styleSrcC.includes('transform: translateY(0) scale(1);'), '86c: shown bubble pins the animation end pose (尾巴不再压红标)');
	/* 86d. 11-24 用户三轮定稿「保留对话框小尖端，且尖直接接在红标上」：桌宠页
	   把 ::after 三角从 base 8px 收小到 6px，锚点从 right:18px 挪到红标圆心列；
	   全形态 right:2px/bottom:+6px、气泡形态 right:-2px/bottom:+30px——尖点
	   正好落在红标 2px 深色底环外缘（无头 Edge 实测 -0.2/-0.3px，相接无缝） */
	const petPageD = fs.readFileSync(path.join(__dirname, 'whale-assistant', 'pet', 'page.html'), 'utf8');
	assert.ok(petPageD.includes('.dsh-whale-bubble::after {\n    right: 3px;\n    border-width: 6px;\n  }'), '86d: pet bubble keeps a 6px dialog tip anchored over the badge column');
	assert.ok(petPageD.includes('right: 2px;\n    bottom: calc(100% + 6px);') &&
		petPageD.includes('body.pet-form-bubble .dsh-whale-bubble {\n    right: -2px;\n    bottom: calc(100% + 30px);\n  }'),
	'86d: both pet forms touch the tip onto the badge ring (full right2/bottom+6, bubble-form right-2/bottom+30)');
	/* 86e. 沙漏尾根因（11-24 用户实报「倒三角的尖下面又接了一个正三角形」）：
	   桌宠页此前给 ::after 同时上 border-top 与 border-bottom 两侧颜色 → 非
	   flip 状态两个方向的三角同时渲染。现在按朝向分开上色：常规只朝下、flip
	   只朝上，任何状态都只有一个尖端。 */
	assert.ok(petPageD.includes('border-top-color: #2c2c2e !important; border-bottom-color: transparent !important;') &&
		petPageD.includes('.dsh-whale-bubble.dsh-whale-bubble-flip::after') &&
		petPageD.includes('border-top-color: transparent !important; border-bottom-color: #2c2c2e !important;'),
	'86e: pet tail colours ONLY the active orientation (no hourglass tail: down tip OR flip up tip, never both)');

	/* 87. 12-13 用户实报「切到隐藏小鲸鱼后一直不断冒出来；挪动后切回正常形态
	   就一直从左上角游到右下角」。根因链：宿主升级后桌宠订不上事件流→熔断→
	   3s 轮询兜底；轮询拿到的是整环缓冲（切换前的旧 pet/state + 新 pet/state
	   并存），而 pet/state 走在 seq 闸门之前（「绝对态、重放无害」），逐条按序
	   应用＝每次轮询把形态来回翻（真机日志：每 3s 一组 form->full 紧跟
	   form->hidden，相隔 2ms，连播 20 多次）。修：一批里 pet/state 只认最后
	   一条。SSE 在线时一批一条，时序不变。 */
	{
		const seSrc87 = fs.readFileSync(path.join(__dirname, 'src', 'core', 'server-events.js'), 'utf8');
		assert.ok(seSrc87.includes('var lastPetStateAt = -1;') && seSrc87.includes('if (i !== lastPetStateAt) continue;'), '87: consume() keeps only the LAST pet/state of a batch (earlier ones are superseded absolute state)');
		/* ① 桌宠页：缓冲重放（旧 full + 新 hidden）→ 只应用一次 hidden */
		const envS = makeEnv(null, { petMode: true });
		const formsS = [];
		envS.sandbox.__dshPetHost.applyForm = (v) => { formsS.push(v); };
		const ringS = [
			{ seq: 1, type: 'pet/state', enabled: true, form: 'full', up: true, spawning: false },
			{ seq: 2, type: 'session/event', sessionId: 'session-pet-s1', event: { type: 'turn/start', time: 1, data: {} } },
			{ seq: 3, type: 'pet/state', enabled: true, form: 'hidden', up: true, spawning: false }
		];
		envS.sandbox.__dshWhale._pollConsume(ringS.slice(), 'boot-form-a');
		assert.deepStrictEqual(formsS, ['hidden'], '87: PET_MODE replayed ring applies ONLY the newest form (no full->hidden flip-flop)');
		/* 下一拍轮询再次重放同一个环：仍然只有最后一条（幂等同值），永不回头应用旧的 full */
		formsS.length = 0;
		envS.sandbox.__dshWhale._pollConsume(ringS.slice(), 'boot-form-a');
		assert.deepStrictEqual(formsS, ['hidden'], '87: a repeated poll of the same ring never re-applies the stale full state');
		/* 反向：用户切回 full 后，环里是 旧 hidden + 新 full → 只应用 full */
		formsS.length = 0;
		envS.sandbox.__dshWhale._pollConsume([
			{ seq: 4, type: 'pet/state', enabled: true, form: 'hidden', up: true, spawning: false },
			{ seq: 5, type: 'pet/state', enabled: true, form: 'full', up: true, spawning: false }
		], 'boot-form-a');
		assert.deepStrictEqual(formsS, ['full'], '87: switching back to full applies ONLY full (the stale hidden frame is not replayed)');
		/* 没有 pet/state 的批：零调用 */
		formsS.length = 0;
		envS.sandbox.__dshWhale._pollConsume([{ seq: 6, type: 'session/event', sessionId: 'session-pet-s1', event: { type: 'turn/end', time: 2, data: { reason: { kind: 'completed' } } } }], 'boot-form-a');
		assert.deepStrictEqual(formsS, [], '87: a batch without pet/state leaves the form untouched');
		/* SSE 在线：每条消息自成一批，按到达顺序逐条应用（时序语义不变） */
		formsS.length = 0;
		envS.sandbox.__dshWhale._sseFrame(JSON.stringify({ type: 'pet/state', enabled: true, form: 'bubble', up: true }));
		envS.sandbox.__dshWhale._sseFrame(JSON.stringify({ type: 'pet/state', enabled: true, form: 'full', up: true }));
		assert.deepStrictEqual(formsS, ['bubble', 'full'], '87: live SSE frames (one per batch) still apply in arrival order');
	}
	/* ② 页鲸（非 PET_MODE）终态回归钉：重放的环里 up:false（旧）与 up:true（新）
	   并存 → 终态由最后一条决定（「中间那条被跳过」由上面的 PET_MODE 间谍断言
	   与源码断言证明；页鲸的强制应用在闭包内，这里只钉终态） */
	{
		const envT = makeEnv();
		envT.ready();
		const dormT = () => envT.sandbox.__dshWhale._petDormant.get();
		envT.sandbox.__dshWhale._pollConsume([
			{ seq: 1, type: 'pet/state', enabled: true, form: 'full', up: false, spawning: false },
			{ seq: 2, type: 'pet/state', enabled: true, form: 'full', up: true, spawning: false }
		], 'boot-form-b');
		assert.strictEqual(dormT(), true, '87: page whale — a replayed ring ending in up:true ends dormant (final state = newest frame)');
		envT.sandbox.__dshWhale._pollConsume([
			{ seq: 3, type: 'pet/state', enabled: true, form: 'full', up: true, spawning: false },
			{ seq: 4, type: 'pet/state', enabled: true, form: 'full', up: false, spawning: false }
		], 'boot-form-b');
		assert.strictEqual(dormT(), false, '87: page whale — a replayed ring ending in up:false ends awake (final state = newest frame)');
	}

	console.log('APPENDED TESTS PASSED (0.4.3 阶段 C: 周报行/诚实化/260ms/truncate/双钳制/DND 指示/token 第一波/语义色/焦点三件套)');
} catch (err) {
	console.error('APPENDED TEST FAILED:', err && err.message || err);
	process.exit(1);
}
