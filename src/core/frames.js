	function isMainSession(sessionId) {
		return typeof sessionId === 'string' && sessionId.indexOf(SESSION_ID_PREFIX) === 0;
	}

	/** When each session's CURRENT turn started (event.time at turn/start).
	 * The DOM usage chip (alpha-adapter) reads a row's rendered stamp — a chip
	 * whose stamp is OLDER than the current turn's start belongs to the
	 * PREVIOUS turn (back-to-back tasks race the chip render) and must not
	 * write the ledger, or the new turn's report starts pre-inflated by the
	 * whole previous burn. Minute-granular stamps: comparisons keep a +60s
	 * slack so a chip from the same displayed minute is never discarded. */
	var turnStartedAtBySession = new Map();

	function sessionTurnStartedAt(sessionId) {
		return turnStartedAtBySession.get(sessionId) || 0;
	}

	function isFailedJob(job) {
		if (job.status === 'failed') return true;
		if (job.status !== 'completed') return false;
		var detail = job.detail;
		return typeof detail === 'string' && /exit code:\s*[1-9]\d*/.test(detail);
	}

	function handleJobsFrame(frame) {
		var sessionId = frame.sessionId;
		var bAt = baselineSessions.get(sessionId);
		var isBaseline = bAt !== undefined && (Date.now() - bAt) < (baselineTtlOverride || BASELINE_TTL_MS);
		if (bAt !== undefined) baselineSessions.delete(sessionId);
		var jobs = Array.isArray(frame.jobs) ? frame.jobs : [];
		jobs.forEach(function (job) {
			if (!job || typeof job.id !== 'string') return;
			/* terminal keystroke pumps are not user tasks */
			if (job.kind === 'pty-send') return;
			var prev = known.get(job.id);
			var changed = false;
			if (prev === undefined) {
				known.set(job.id, {
					status: job.status,
					label: job.label,
					kind: job.kind,
					sessionId: sessionId,
					startedAt: job.startedAt,
					completedAt: job.status === 'completed' ? Date.now() : undefined
				});
				changed = true;
			} else if (prev.status !== job.status) {
				prev.status = job.status;
				prev.label = job.label;
				prev.kind = job.kind;
				prev.sessionId = sessionId;
				if (prev.startedAt === undefined && job.startedAt !== undefined) prev.startedAt = job.startedAt;
				if (job.status === 'completed') prev.completedAt = Date.now();
				changed = true;
			}
			if (!changed || isBaseline) return;
			touchActivity();
			/* workload only: starting/failing is tiring, completing relieves.
			 * `stopping` is a transient mid-state and must not double-count
			 * the job's start (running already counted it). */
			if (job.status === 'running') bumpWork(1);
			else if (isFailedJob(job)) bumpWork(1);
			else if (job.status === 'completed') bumpWork(-0.5);
			else if (job.status === 'killed') bumpWork(0.5);
		});
		/* memory audit (P2⑨): job ids accumulate over days-long sessions */
		capMap(known, 200);
	}

	/** Completed subtasks for one session since a moment — the run timer's
	 * "已完成 N 个子任务" count (see ui/status-panel.js). */
	function countJobsCompleted(sid, sinceMs) {
		var n = 0;
		known.forEach(function (view) {
			if (view.sessionId === sid && view.status === 'completed' &&
				typeof view.completedAt === 'number' && view.completedAt >= sinceMs) n++;
		});
		return n;
	}

	/** A session (re)subscription resets its job set and marks the next frame as baseline. */
	function handleSubscribedFrame(frame) {
		var sid = frame.sessionId;
		known.forEach(function (view, id) {
			if (view.sessionId === sid) known.delete(id);
		});
		baselineSessions.set(sid, Date.now());
	}

	/**
	 * Subagent tracking: the `subagentTiming` projection exists ONLY on
	 * subagent sessions and is pushed live, so it is the reliable marker.
	 * The display label is fetched once per session from session.history
	 * (the `subagent/descriptor` event lives there; the `subagent` identity
	 * projection is only pushed on change and is usually missed).
	 */
	var subagentSessions = new Map(); /* sessionId -> { label, title, mode, fetching } */
	var labelFetches = new Map(); /* sessionId -> [onDone callbacks] (join in-flight fetches) */
	var sessionTitles = new Map(); /* live title projection per session (any session) */
	var holdMsOverride = null; /* test seam: override the name-hold timeout */

	/* The contact book: every REAL name ever learned, in localStorage and
	 * deliberately OUTSIDE 清空历史's reach (clearing wipes task records,
	 * not names — 09-06 用户报告: clear+reload made the first notification
	 * unnamed because every title source reads back from the cleared
	 * records). LRU by last-seen; hitting the cap only demotes the oldest
	 * name back to the placeholder→self-correct path, never misnames. */
	var TITLE_BOOK_CAP = 500;
	var titleBook = (function () {
		try {
			var raw = localStorage.getItem('dsh-whale:titles');
			var parsed = raw ? JSON.parse(raw) : null;
			return parsed && typeof parsed === 'object' ? parsed : {};
		} catch (e) { return {}; }
	})();
	function rememberTitle(sessionId, title) {
		/* 占位名不落通讯录（11-03 桌宠）：「任务 N」是枚举会话的临时显示名，
		 * 固化进 localStorage 会堵死真名的三条路（bookTitle 兜底/info.title
		 * 填充/correctReports 改写）——页鲸占位「未命名任务」本就不落，桌宠
		 * 占位同待遇。 */
		if (!sessionId || !title || title === '未命名任务' || /^任务 \d+$/.test(title)) return;
		titleBook[sessionId] = { t: title, at: Date.now() };
		var keys = Object.keys(titleBook);
		if (keys.length > TITLE_BOOK_CAP) {
			keys.sort(function (a, b) { return (titleBook[a].at || 0) - (titleBook[b].at || 0); });
			for (var i = 0; i < keys.length - TITLE_BOOK_CAP; i++) delete titleBook[keys[i]];
		}
		try { localStorage.setItem('dsh-whale:titles', JSON.stringify(titleBook)); } catch (e) {}
	}
	function bookTitle(sessionId) {
		var entry = titleBook[sessionId];
		return entry && entry.t ? entry.t : null;
	}

	/** Wipe the contact book AND the in-memory names (09-13 用户拍板: the
	 * missing "forget a conversation" entry). History records still carry
	 * name snapshots that re-seed on the next load — truly forgetting one
	 * conversation is two steps (清历史 first, then this), documented in
	 * the manual row. Returns the number of book entries wiped. */
	function clearTitleBook() {
		var n = Object.keys(titleBook).length;
		titleBook = {};
		try { localStorage.removeItem('dsh-whale:titles'); } catch (e) {}
		sessionTitles.clear();
		return n;
	}
	(function seedTitlesFromBook() {
		for (var sid in titleBook) {
			if (titleBook[sid] && titleBook[sid].t && !sessionTitles.get(sid)) {
				sessionTitles.set(sid, titleBook[sid].t);
			}
		}
		capMap(sessionTitles, 150);
	})();

	/** Rewrite queued/visible reports that used an older name. Fallback
	 * names are upgraded on any title arrival; a REAL-name rename upgrades
	 * when prevTitle is known (BUG-C 2026-11-23: DSH 动态改名). */
	function correctReports(sessionId, title, prevTitle) {
		correctHistoryTitle(sessionId, title); /* history rows saved pre-name follow too */
		rememberTitle(sessionId, title); /* and the contact book learns the real name */
		/* 桌宠占位「[任务 N]」同享晚到改写（11-03）：枚举会话的占位名与
		 * 「未命名任务」语义相同——真实标题到达即改写，两者都不许残留。 */
		function isFallback(text) {
			return text.indexOf('未命名任务') !== -1 || /^\[[任务]+ \d+\]/.test(text);
		}
		function applyTitle(text) {
			return /^\[任务 \d+\]/.test(text)
				? text.replace(/^\[任务 \d+\]/, '[' + title + ']')
				: text.split('未命名任务').join(title);
		}
		/* BUG-C：真名动态改名——把旧名方括号替换为新名（只动本会话条目）。 */
		function applyRename(text) {
			if (!prevTitle || prevTitle === title) return text;
			return text.split('[' + prevTitle + ']').join('[' + title + ']');
		}
		var changed = false;
		for (var i = 0; i < reportQueue.length; i++) {
			var item = reportQueue[i];
			if (item.sessionId !== sessionId) continue;
			if (isFallback(item.text)) {
				item.text = applyTitle(item.text);
				changed = true;
			} else {
				var renamed = applyRename(item.text);
				if (renamed !== item.text) { item.text = renamed; changed = true; }
			}
		}
		/* rewrite the live bubble ONLY when it is showing THIS session's
		 * report — a late title must never rewrite another session's
		 * text or an unrelated bubble (click summary, idle line, …).
		 * Independent of the queue: the start notification no longer
		 * enters the unread queue (不进红标), so its live bubble is the
		 * only thing a late title can still fix. */
		if (document && document.querySelector) {
			var bubble = document.querySelector('.dsh-whale-bubble');
			if (bubble && currentSaySession === sessionId) {
				if (isFallback(bubble.textContent)) bubble.textContent = applyTitle(bubble.textContent);
				else bubble.textContent = applyRename(bubble.textContent);
			}
		}
	}
	/* seam: 桌宠 titles 预填（server-events poll）改写已排队的占位通知（11-03） */
	try { window.__dshWhale._correctReports = correctReports; } catch (e) {}

	function fetchSubagentLabel(sessionId, onDone) {
		if (typeof fetch !== 'function') {
			if (onDone) onDone();
			return;
		}
		var callbacks = labelFetches.get(sessionId);
		if (callbacks) {
			/* a fetch is already in flight: join it */
			if (onDone) callbacks.push(onDone);
			return;
		}
		callbacks = onDone ? [onDone] : [];
		labelFetches.set(sessionId, callbacks);
		var finishFetch = function () {
			labelFetches.delete(sessionId);
			for (var i = 0; i < callbacks.length; i++) {
				try {
					callbacks[i]();
				} catch (error) {
					/* ignore */
				}
			}
		};
		try {
			/*
			 * Name resolution: the descriptor label lives at the HEAD of the
			 * log and is unreachable for long sessions (history paginates from
			 * the tail), and some sessions have no descriptor at all — so the
			 * session TITLE (returned in the tail page's projections block)
			 * is the reliable name. Priority: descriptor label > title.
			 */
			fetch('/api/session.history', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					type: 'client-request',
					rpcId: 'dsh-whale-' + Date.now() + '-' + Math.random().toString(36).slice(2),
					method: 'session.history',
					payload: { sessionId: sessionId, maxMessages: 20 }
				})
			}).then(function (response) {
				return response.json();
			}).then(function (envelope) {
				var value = envelope && envelope.result && envelope.result.value;
				var info = subagentSessions.get(sessionId);
				var events = value && value.events;
				if (info && Array.isArray(events)) {
					for (var i = events.length - 1; i >= 0; i--) {
						var item = events[i];
						var event = item && item.event;
						if (event && event.type === 'subagent/descriptor' &&
							event.data && typeof event.data.label === 'string') {
							info.label = event.data.label;
							return;
						}
					}
				}
			var projections = value && value.projections && value.projections.values;
			if (projections && typeof projections.title === 'string') {
					/* the title is useful for ANY session, not just subagents */
					sessionTitles.set(sessionId, projections.title);
					rememberTitle(sessionId, projections.title);
					if (info) info.title = projections.title;
				}
			}).then(finishFetch, finishFetch);
		} catch (error) {
			finishFetch();
		}
	}

	/** Flush reports held while the session name was still pending, in
	 * EVENT ORDER: a turn/end hold (3s) can expire before the turn/start
	 * hold (8s), so the queue is drained sorted by event seq — otherwise
	 * the "完成" report would surface before its "开工" report. */
	function flushHeld(sessionId) {
		var info = subagentSessions.get(sessionId);
		if (!info || !info._flush) return;
		var held = info._flush;
		info._flush = null;
		held.sort(function (a, b) {
			return (a.seq || 0) - (b.seq || 0);
		});
		for (var i = 0; i < held.length; i++) {
			try {
				held[i].fn();
			} catch (error) {
				/* ignore */
			}
		}
	}

	function handleProjectionFrame(frame) {
		if (frame.key === 'tokenUsage') {
			if (isMainSession(frame.sessionId)) {
				sessionUsage.set(frame.sessionId, frame.value || {});
				capMap(sessionUsage, 150); /* memory audit */
				lastMainSession = frame.sessionId;
			}
			backfillEndPanel(frame.sessionId); /* 用量投影迟到 → 补全完成面板 (用户报告 09-20) */
			touchActivity();
			return;
		}
		if (frame.key === 'contextPressure') {
			if (isMainSession(frame.sessionId)) {
				sessionPressure.set(frame.sessionId, frame.value || {});
				capMap(sessionPressure, 150); /* memory audit */
				lastMainSession = frame.sessionId;
			}
			backfillEndPanel(frame.sessionId); /* 压力投影迟到 → 补全完成面板 */
			maybeWarnPressure();
			/* pressure -> status panel border hue */
			applyPressureHue();
			touchActivity();
			return;
		}
		if (frame.key === 'title') {
			if (typeof frame.value === 'string') {
				var prevTitle = sessionTitles.get(frame.sessionId) || null;
				sessionTitles.set(frame.sessionId, frame.value);
				rememberTitle(frame.sessionId, frame.value);
				capMap(sessionTitles, 150); /* memory audit: one entry per conversation ever seen */
				var tinfo = subagentSessions.get(frame.sessionId);
				if (tinfo) {
					tinfo.title = frame.value;
					flushHeld(frame.sessionId);
				}
				/* late title: fix reports already spoken with the fallback —
				 * for ANY session, not just registered subagent sessions
				 * (attention reports name themselves 未命名任务 while the LLM
				 * title is still generating, 09-05) */
				correctReports(frame.sessionId, frame.value, (prevTitle && prevTitle !== frame.value) ? prevTitle : undefined);
			}
			return;
		}
		if (frame.key === 'subagentTiming') {
			/* spawned subagents (bare-UUID sessions) are sub-tasks: never
			 * track their turns, so they can never announce. Only the user's
			 * own conversations (session- prefix) are the main task. */
			if (!isMainSession(frame.sessionId)) return;
			var info = subagentSessions.get(frame.sessionId);
			if (info === undefined) {
				subagentSessions.set(frame.sessionId, {
					label: '',
					title: sessionTitles.get(frame.sessionId),
					mode: '',
					fetching: false
				});
				capMap(subagentSessions, 150); /* memory audit（2026-11-18 全面分析）：页生命周期无界增长——cap 纪律的漏网之鱼，对齐 sessionTitles 150 先例 */
				fetchSubagentLabel(frame.sessionId);
			}
			return;
		}
		if (frame.key !== 'subagent') return;
		var identity = frame.value;
		if (identity && identity.mode) {
			var existing = subagentSessions.get(frame.sessionId);
			subagentSessions.set(frame.sessionId, {
				label: typeof identity.label === 'string' ? identity.label : (existing ? existing.label : ''),
				title: existing ? existing.title : sessionTitles.get(frame.sessionId),
				mode: identity.mode,
				fetching: existing ? existing.fetching : false
			});
			capMap(subagentSessions, 150); /* memory audit（2026-11-18 全面分析）：同上 */
		}
		/* a null identity never unmarks: sessions do not change nature */
	}

	/** Compose and report one turn event for a known subagent session. */
	function reportTurn(frame) {
		var info = subagentSessions.get(frame.sessionId);
		if (!info) return;
		var event = frame.event;
		var title = truncate(
			info.label
			|| (info.title && !/^任务 \d+$/.test(info.title) ? info.title : null)
			/* 桌宠真名（11-03）：sessionTitles 是预填/实时 title 的直接落点，
			 * 优先级高于固化的 info.title 占位（「任务 N」不许压住真名） */
			|| sessionTitles.get(frame.sessionId)
			|| bookTitle(frame.sessionId)
			|| '未命名任务', 40);
		/* 11-03 诊断缝（真名链路排查，收口后移除）：title 各段实值 */
		try { window.__dshWhale._titleProbe = { sid: frame.sessionId, seq: frame.seq, label: info.label, infoTitle: info.title, mem: sessionTitles.get(frame.sessionId), book: bookTitle(frame.sessionId), chosen: title }; } catch (e) {}
		if (event.type === 'turn/start') {
			bumpWork(1);
			/* P2 清偿批（11-24）：busy 标记改由 handleEventFrame 的 turn/start
			 * 与 turn/end 在同一函数内严格成对增/减（旧布尔位在两会话并行时
			 * 会被先结束的那个摘掉）；本函数只负责播报，不再动 busy。 */
			/* (the task counter was already reset on the live turn/start
			 * event, before the name-hold, so early usage is kept) */
			if (CONFIG.notifyOnStart && !event.replaySuppress) {
				var startMsg = '[' + title + ']开工了 ' + pickTail('running');
				say(startMsg, DURATION_START, frame.sessionId);
				/* 开工通知不计入红标（user request): say only — no
				 * pushReport, so the unread badge counts real outcomes */
			}
		} else if (event.type === 'turn/end') {
			bumpWork(-0.5);
			/* distinguish failure/success from the turn/end reason
			 * (live-verified kinds: "completed" | "aborted"(user stop) |
			 * "error"(LLM-level failure) | "max-tokens") */
			var reason = event.data && event.data.reason && event.data.reason.kind;
			var isError = reason === 'error';
			var isMaxTokens = reason === 'max-tokens';
			var isAborted = reason === 'aborted';
			/* history定位信息: end 事件的宿主时间戳(ms epoch)，供抽屉跳转时
			 * 让目标会话向回翻页覆盖该时刻 */
			var atMs = typeof event.time === 'number' ? event.time : Date.now();
			if (isAborted) {
				/* stopped by the user: not a success — no completion bell, no
				 * gear credit; history keeps a neutral ⏹ entry that still jumps.
				 * 11-14（用户拍板）：中止/截断/失败同族=「任务没正常跑完」，
				 * 统一播任务失败音色（免打扰同失败待遇）。 */
				var stopMsg = '[' + title + ']被中止了 ✋';
				/* 免打扰与失败/完成同待遇：气泡+音效一起静默，红标/历史照记 */
				if (!event.replaySuppress && !dndActive()) {
					say(stopMsg, DURATION_END, frame.sessionId);
					playDing('fail');
				}
				pushReport(stopMsg, DURATION_END, frame.sessionId, undefined, atMs);
				pushHistory({ title: title, sessionId: frame.sessionId, kind: 'killed', at: Date.now(), endTime: atMs, turnTokens: sessionTurnTokens(frame.sessionId) });
			} else if (isError) {
				var endMsg = '[' + title + ']失败了 ' + pickTail('failed') + '（双击通知可回到该对话）';
				if (!event.replaySuppress && !dndActive()) {
					say(endMsg, DURATION_END, frame.sessionId);
					playDing('fail');
					var repFail = statusReport(sessionTurnTokens(frame.sessionId), sessionTotalTokens(frame.sessionId), sessionPressure.get(frame.sessionId));
					if (repFail) showStatusPanel(repFail, DURATION_END);
					armEndBackfill(frame.sessionId, repFail ? repFail.lines.length : 0);
				}
				pushReport(endMsg, DURATION_END, frame.sessionId, undefined, atMs);
				/* a failed task does not count toward the daily gear */
				pushHistory({ title: title, sessionId: frame.sessionId, kind: 'fail', at: Date.now(), endTime: atMs, turnTokens: sessionTurnTokens(frame.sessionId) });
			} else {
				/* batch-fold contract (see server-events consume pre-scan):
				 * a flood batch's OLDER completed turns carry foldSuppress —
				 * they record history + gear credit silently so the unread
				 * badge never explodes; the NEWEST carries foldCount and
				 * announces once for the whole batch. */
				if (event.replaySuppress) {
					/* 重放批（11-03）：DSH 重启后的历史恢复——完成通知**只静默
					 * 记账**：红标（pushReport）照记（未读不丢）、历史/gear 照
					 * 记，但 say/音效/面板全跳过——否则重启前 60s 内的完成会在
					 * 重启后**再响一次**（用户实报「提示音出现两次」）。 */
					var replayMsg = isMaxTokens
						? '[' + title + ']被截断了 ' + pickTail('killed')
						: '[' + title + ']完成了 ' + completedTail();
					pushReport(replayMsg, DURATION_END, frame.sessionId, undefined, atMs);
					pushHistory({
						title: title,
						sessionId: frame.sessionId,
						kind: isMaxTokens ? 'max-tokens' : 'done',
						at: Date.now(),
						endTime: atMs,
						turnTokens: sessionTurnTokens(frame.sessionId)
					});
					gearStats.tasksDone++;
					saveGearStats();
					return;
				}
				if (event.foldSuppress) {
					gearStats.tasksDone++;
					saveGearStats();
					pushHistory({
						title: title,
						sessionId: frame.sessionId,
						kind: 'done',
						at: Date.now(),
						endTime: atMs,
						turnTokens: sessionTurnTokens(frame.sessionId)
					});
					return;
				}
				var endMsg = event.foldCount >= 2
					? '[' + title + ']完成了 ' + event.foldCount + ' 个任务 📦'
					: isMaxTokens
						? '[' + title + ']被截断了 ' + pickTail('killed')
						: '[' + title + ']完成了 ' + completedTail();
				/* tokens 播报与通知一一对应 (user request, 2026-09-02 定稿):
				 * the bubble on top, THIS turn's token report in the panel
				 * below — they appear together, switch together, and the
				 * panel dies WITH the bubble (uiSay hides it). 免打扰 keeps
				 * the pair silent (badge only), exactly like the bubble. */
				if (!dndActive()) {
					say(endMsg, DURATION_END, frame.sessionId);
					/* 截断与失败同族（11-14 用户拍板）：任务没正常跑完=失败
					 * 音色，不再混用完成「叮」 */
					playDing(isMaxTokens ? 'fail' : 'done');
					var rep = statusReport(sessionTurnTokens(frame.sessionId), sessionTotalTokens(frame.sessionId), sessionPressure.get(frame.sessionId));
					// KNOWN-COUPLING: frames->status-panel — push render (completion report opens the panel; the failure twin is the repFail call above)
					if (rep) showStatusPanel(rep, DURATION_END);
					armEndBackfill(frame.sessionId, rep ? rep.lines.length : 0);
				}
				pushReport(endMsg, DURATION_END, frame.sessionId, undefined, atMs);
				/* gear: each successfully finished main task counts */
				gearStats.tasksDone++;
				saveGearStats();
				unlockCheck();
				pushHistory({
					title: title,
					sessionId: frame.sessionId,
					kind: isMaxTokens ? 'max-tokens' : 'done',
					at: Date.now(),
					endTime: atMs,
					turnTokens: sessionTurnTokens(frame.sessionId)
				});
				/* the polled path announced this end: record it so the DOM
				 * chip (which may render a beat later for the visible turn)
				 * does not announce the same end twice (09-06 B3 mirror) */
				seeEndFire(frame.sessionId, 'success', atMs);
			}
		}
	}

	function handleEventFrame(frame) {
		var event = frame.event;
		if (!event || typeof event.type !== 'string') return;
		/* a user message arrived in any conversation: that is activity */
		if (event.type === 'agent/inbox/spliced') {
			touchActivity();
			return;
		}
		/* subagent (bare-UUID) turns are sub-task activity: silent — no
		 * bubble, no unread, no bell. Only the user's own conversations
		 * (session- prefix) are the main task. */
		if (!isMainSession(frame.sessionId)) return;
		/* live status: tool calls / steps — bubble only, throttled,
		 * never unread, never a bell */
		if (event.type === 'tool/call') {
			touchActivity();
			var tname = event.data && typeof event.data.name === 'string' ? event.data.name : '';
			/* track for the stuck watchdog (single-shot frames; a lib job is
			 * its own liveness proof, so slow jobs never flag) */
			var callKey = (event.data && (event.data.callId || event.data.callbackId)) || ('seq-' + (event.seq || 0));
			trackToolCall(callKey, frame.sessionId);
			showStatus(multiRunTag(frame.sessionId) + (tname ? '🔧 正在跑：' + tname : '🔧 正在跑工具'), 2600);
			return;
		}
		if (event.type === 'tool/result') {
			touchActivity();
			var rd = event.data || null;
			/* DSH 0.4.0 nests the call id under message.toolCallId / message.source.callId */
			var rKey = rd && (rd.callId || rd.callbackId ||
				(rd.message && (rd.message.toolCallId || (rd.message.source && rd.message.source.callId))));
			if (rKey) clearTool(rKey);
			else clearSessionTools(frame.sessionId); /* no key: fall back to all */
			return; /* the status bubble expires by itself */
		}
		if (event.type === 'step/start') {
			touchActivity();
			var step = event.data && event.data.step;
			showStatus(multiRunTag(frame.sessionId) + (step ? '📋 第 ' + step + ' 步' : '📋 新步骤'), 2200);
			return;
		}
		/* each model reply carries its own usage; accumulate it for the
		 * current task's token report. The usage lives on data.usage
		 * (verified live: data keys are turn,step,message,usage). */
		if (event.type === 'assistant/message') {
			touchActivity();
			var d = event.data || {};
			var usage = d.usage || (d.message && d.message.usage) || null;
			debugCounters.assistantMsgs++;
			if (usage) {
				var add = (usage.inputTokens || 0) +
					(usage.outputTokens || 0) +
					(usage.cacheReadTokens || 0);
				turnTokenUsage += add;
				/* per-session ledger: another session's turn/start must not
				 * clobber THIS conversation's burn (用户报告 09-20) */
				addSessionTurnTokens(frame.sessionId, add);
				debugCounters.usageEvents++;
				debugCounters.usageSum += add;
			}
			return;
		}
		if (event.type !== 'turn/start' && event.type !== 'turn/end') return;
		touchActivity(true); /* silent wake: 开工了/完成了 announce themselves */
		/* reset the task counter the moment the turn STARTS — the name-hold
		 * can delay reportTurn by seconds, and assistant/message usage may
		 * already be accumulating in that window; clearing here (not in
		 * reportTurn) keeps that early usage. The session tag rides along:
		 * it says WHOSE burn the counter currently holds. */
		if (event.type === 'turn/start') {
			turnTokenUsage = 0;
			turnTokenSession = frame.sessionId;
			/* per-session ledger reset: this session's next report reads its
			 * OWN burn, not whatever the global counter was left holding.
			 * (No cancel of endPanelBackfill here — another session starting
			 * a turn says nothing about THIS completion's pending backfill.) */
			turnTokensBySession.set(frame.sessionId, 0);
			/* stamp the start so a late PREVIOUS-turn chip can be recognized
			 * and discarded by the DOM chip writer (alpha-adapter) */
			turnStartedAtBySession.set(frame.sessionId, event.time || Date.now());
			if (turnStartedAtBySession.size > 100) {
				turnStartedAtBySession.delete(turnStartedAtBySession.keys().next().value);
			}
			/* long-task run timer (>2min ⇒ "⏳ 已运行" line in the panel) */
			startRunTimer(frame.sessionId);
			/* P2 清偿批（11-24）：并发回合计数 +1 —— 与下方 turn/end 的 -1 在
			 * 同一函数内成对（status-panel.markStatusBusy 改为计数实现），
			 * 两会话并行时先结束的那个不再摘掉另一个的脉动。 */
			markStatusBusy(true);
		}
		if (event.type === 'turn/end') {
			/* a finished turn un-sticks any outstanding tool watchdog — this
			 * MUST run before the info lookup, otherwise a turn from an
			 * untracked session would leave the stuck hint on screen forever */
			clearSessionTools(frame.sessionId);
			markStatusBusy(false);
			stopRunTimer(frame.sessionId);
		}
		var info = subagentSessions.get(frame.sessionId);
		if (!info) return;
		if (info.label === '' && !info.title) {
			/* the name races the first turn event: the LLM-generated session
			 * title arrives seconds later, so start reports may wait up to
			 * 8s for it (end reports only 3s — by then the title exists).
			 * The flush drains the WHOLE pending queue in event order, so a
			 * later 3s hold can never out-run an earlier 8s hold. */
			var sessionId = frame.sessionId;
			var holdMs = holdMsOverride || (event.type === 'turn/start' ? 8000 : 3000);
			var flushed = false;
			var flushHeldReports = function () {
				if (flushed) return;
				flushed = true;
				clearTimeout(holdTimer);
				flushHeld(sessionId);
			};
			var holdTimer = setTimeout(flushHeldReports, holdMs);
			if (!info._flush) info._flush = [];
			info._flush.push({
				seq: frame.seq || 0,
				fn: function () { reportTurn(frame); }
			});
			fetchSubagentLabel(sessionId, flushHeldReports);
			return;
		}
		reportTurn(frame);
	}

	/** Compose and announce one attention request (approval / question). */
	function reportAttention(payload) {
		var sessionId = payload.sessionId;
		var name = '';
		var info = subagentSessions.get(sessionId);
		/* 占位过滤（11-14，用户 rc.3 实机「[任务 36] 需要你选择」而侧栏有真名）：
		 * 注册期快照的 info.title 可能是合成占位（「任务 N」——桌宠首轮
		 * turn/start 的 feedEventFrame 命名早于注册）——与 reportTurn 同款
		 * 语义：占位不许压住真名（sessionTitles 已被投影帧更新为真名）。 */
		if (info && info.label) name = info.label;
		if (!name && info && info.title && !/^任务 \d+$/.test(info.title)) name = info.title;
		if (!name) {
			var stored = sessionTitles.get(sessionId) || bookTitle(sessionId);
			if (stored) name = stored;
		}
		var kind; /* history record kind */
		var message;
		/* title unknown (new conversation whose LLM name is not generated
		 * yet): stay on the neutral 未命名任务 — the approval reason / question
		 * TEXT used to stand in here (09-05 user report), which read as a
		 * lost conversation name AND got saved as the history record title,
		 * re-seeding the polluted name via title prefill after every reload
		 * until the next history clear wiped it */
		if (payload.type === 'approval/requested') {
			message = '⚠️ [' + truncate(name || '未命名任务', 40) + ']需要你审核';
			kind = 'approval';
		} else {
			message = '🤔 [' + truncate(name || '未命名任务', 40) + ']需要你选择';
			kind = 'question';
		}
		var duration = DURATION_ATTN;
		say(message, duration, sessionId);
		/* NO token panel here (user request, 2026-09-05): the task is still
		 * running at an approval/question, so a usage readout is premature —
		 * the panel stays completion/failure-only. snapshot=false stores NO
		 * token/pressure either, so READING the report from the red badge
		 * replays text only (the read path resurrected the panel, 09-06).
		 * Attention requests are never DND-gated (same as the bubble/sound). */
		pushReport(message, duration, sessionId, false, typeof payload.time === 'number' ? payload.time : undefined);
		playDing('attention');
				/* approval/question requests belong to the history too (any session) */
		pushHistory({
			title: name || '未命名任务',
			sessionId: sessionId,
			kind: kind,
			at: Date.now(),
			endTime: typeof payload.time === 'number' ? payload.time : undefined,
			turnTokens: null
		});
	}

	/** A task is waiting for the user: approval or a question. */
	function handleAttentionFrame(payload) {
		touchActivity(true); /* silent wake: the ⚠️/🤔 request announces itself */
		var sessionId = payload.sessionId;
		var info = subagentSessions.get(sessionId);
		var known = (info && (info.label || info.title)) || sessionTitles.get(sessionId) || bookTitle(sessionId);
		if (!known) {
			/* the page may have just loaded: fetch the conversation title on
			 * demand (history returns it in the tail-page projections) */
			var reported = false;
			var report = function () {
				if (reported) return;
				reported = true;
				clearTimeout(attTimer);
				reportAttention(payload);
			};
			var attTimer = setTimeout(report, 1500);
			fetchSubagentLabel(sessionId, report);
			return;
		}
		reportAttention(payload);
	}

	function handleMuxPayload(payload) {
		if (payload.type === 'session/jobs') handleJobsFrame(payload);
		else if (payload.type === 'session/subscribed') handleSubscribedFrame(payload);
		else if (payload.type === 'session/projection') handleProjectionFrame(payload);
		else if (payload.type === 'session/event') handleEventFrame(payload);
		else if (payload.type === 'approval/requested' || payload.type === 'question/requested') handleAttentionFrame(payload);
	}
