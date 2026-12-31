/*
 * PHYSICS 042 — Browser SQLite + Offline PWA + Private GitHub Gist Sync Backend
 * Runs ONLY in web/Android PWA (GitHub Pages). On Electron desktop, the real Node API is used.
 */
(function () {
  if (window.physics042Desktop && window.physics042Desktop.isDesktop) return;

  const DEFAULT_GIST_ID = '2cb8384f55c14ca53c0ec7443b4a10c9';
  const SYNC_FILE = 'physics042_sync.json';
  const LS_BOARD = 'physics042_gh_board_v1';
  const LS_JEE_ATTEMPTS = 'physics042_gh_jee_attempts_v1';
  const LS_JEE_REVIEW = 'physics042_gh_jee_review_v1';
  const LS_JEE_MOCKS = 'physics042_gh_jee_mocks_v1';
  const LS_HISTORY = 'physics042_gh_history_v1';
  const LS_GH_CFG = 'physics042_github_sync_cfg_v1';

  const origFetch = window.fetch.bind(window);
  let sqlReadyPromise = null;
  let db = null;
  let syncTimer = null;
  let syncing = false;
  let lastCloudSyncLocal = '';

  function fmtNow() {
    const d = new Date();
    const date = d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
    const time = d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
    return { iso: d.toISOString(), date, time, local: date + ', ' + time };
  }

  function loadJson(k, fb) {
    try { const r = localStorage.getItem(k); return r ? JSON.parse(r) : fb; } catch (_) { return fb; }
  }
  function saveJson(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {}
  }

  function getCfg() {
    const c = loadJson(LS_GH_CFG, {});
    return {
      gistId: (c.gistId || DEFAULT_GIST_ID).trim(),
      token: (c.token || '').trim(),
      autoSync: c.autoSync !== false,
      lastSyncAt: c.lastSyncAt || '',
      lastSyncLocal: c.lastSyncLocal || '',
    };
  }
  function setCfg(patch) {
    const next = { ...getCfg(), ...patch };
    saveJson(LS_GH_CFG, next);
    return next;
  }

  function addEvent(eventType, details) {
    const ts = fmtNow();
    const list = loadJson(LS_HISTORY, []);
    list.unshift({ id: Date.now() + '-' + Math.random().toString(36).slice(2, 6), timestamp: ts.iso, date: ts.date, time: ts.time, local: ts.local, eventType, details });
    saveJson(LS_HISTORY, list.slice(0, 150));
  }

  async function ensureSqlDb() {
    if (db) return db;
    if (sqlReadyPromise) return sqlReadyPromise;
    sqlReadyPromise = (async () => {
      if (typeof window.initSqlJs !== 'function') throw new Error('sql-wasm.js not loaded');
      const SQL = await window.initSqlJs({ locateFile: (f) => 'sql_runtime/' + f });
      const resp = await origFetch('db/physics042_jee.db');
      if (!resp.ok) throw new Error('Failed to load physics042_jee.db');
      const buf = await resp.arrayBuffer();
      db = new SQL.Database(new Uint8Array(buf));
      db.run(`
        CREATE TABLE IF NOT EXISTS jee_attempts (q_id TEXT PRIMARY KEY, user_answer TEXT, is_correct INTEGER, marks_awarded INTEGER, attempted_at TEXT, attempted_local TEXT);
        CREATE TABLE IF NOT EXISTS jee_review (q_id TEXT PRIMARY KEY, status TEXT, error_tag TEXT, note TEXT, wrong_count INTEGER, added_at TEXT, added_local TEXT, resolved_at TEXT);
        CREATE TABLE IF NOT EXISTS jee_mock_history (id INTEGER PRIMARY KEY AUTOINCREMENT, taken_at TEXT, taken_local TEXT, score INTEGER, total_marks INTEGER, right_count INTEGER, wrong_count INTEGER, skipped_count INTEGER, accuracy INTEGER);
      `);
      hydrateSqlFromLocalStorage();
      return db;
    })();
    return sqlReadyPromise;
  }

  function hydrateSqlFromLocalStorage() {
    if (!db) return;
    db.run('DELETE FROM jee_attempts; DELETE FROM jee_review; DELETE FROM jee_mock_history;');
    const atts = loadJson(LS_JEE_ATTEMPTS, []);
    if (atts.length) {
      const s = db.prepare('INSERT OR REPLACE INTO jee_attempts VALUES (?,?,?,?,?,?)');
      for (const a of atts) s.run([a.q_id, String(a.user_answer), a.is_correct ? 1 : 0, Number(a.marks_awarded), a.attempted_at || '', a.attempted_local || '']);
      s.free();
    }
    const revs = loadJson(LS_JEE_REVIEW, []);
    if (revs.length) {
      const s = db.prepare('INSERT OR REPLACE INTO jee_review VALUES (?,?,?,?,?,?,?,?)');
      for (const r of revs) s.run([r.q_id, r.status || 'pending', r.error_tag || 'Concept Gap', r.note || '', Number(r.wrong_count || 1), r.added_at || '', r.added_local || '', r.resolved_at || null]);
      s.free();
    }
    const mocks = loadJson(LS_JEE_MOCKS, []);
    if (mocks.length) {
      const s = db.prepare('INSERT INTO jee_mock_history (taken_at,taken_local,score,total_marks,right_count,wrong_count,skipped_count,accuracy) VALUES (?,?,?,?,?,?,?,?)');
      for (const m of mocks) s.run([m.taken_at || '', m.taken_local || '', m.score, m.total_marks, m.right_count, m.wrong_count, m.skipped_count, m.accuracy]);
      s.free();
    }
  }

  function persistSqlToLocalStorage() {
    if (!db) return;
    saveJson(LS_JEE_ATTEMPTS, qAll('SELECT * FROM jee_attempts'));
    saveJson(LS_JEE_REVIEW, qAll('SELECT * FROM jee_review'));
    saveJson(LS_JEE_MOCKS, qAll('SELECT taken_at,taken_local,score,total_marks,right_count,wrong_count,skipped_count,accuracy FROM jee_mock_history ORDER BY id DESC LIMIT 30'));
  }

  function qAll(sql, binds) {
    const stmt = db.prepare(sql);
    if (binds && binds.length) stmt.bind(binds);
    const out = [];
    while (stmt.step()) out.push(stmt.getAsObject());
    stmt.free();
    return out;
  }
  function qOne(sql, binds) { const r = qAll(sql, binds); return r.length ? r[0] : null; }

  function fmtRow(r) {
    return {
      id: r.id, cls: r.cls, unitCode: r.unit_code, topic: r.topic, type: r.type,
      difficulty: r.difficulty, source: r.source, year: r.year_label, syllabus: r.syllabus,
      q: r.question_text, opts: r.options_json ? JSON.parse(r.options_json) : null,
      ans: r.correct_idx, ansNum: r.ans_num, tol: r.tolerance, unit: r.unit_str || '', exp: r.explanation,
      userAnswer: r.user_answer !== undefined && r.user_answer !== null ? r.user_answer : undefined,
      isCorrect: r.is_correct !== undefined && r.is_correct !== null ? Boolean(r.is_correct) : undefined,
      marksAwarded: r.marks_awarded !== undefined && r.marks_awarded !== null ? Number(r.marks_awarded) : undefined,
      attemptedLocal: r.attempted_local || null,
      reviewStatus: r.review_status || null, errorTag: r.error_tag || null, note: r.note || '',
      wrongCount: r.wrong_count || 0, addedLocal: r.added_local || null, resolvedAt: r.resolved_at || null,
    };
  }

  function getJeeStats() {
    const s = qOne(`SELECT
      (SELECT COUNT(*) FROM questions) AS total,
      (SELECT COUNT(*) FROM questions WHERE cls='XI') AS xi,
      (SELECT COUNT(*) FROM questions WHERE cls='XII') AS xii,
      (SELECT COUNT(*) FROM questions WHERE type='MCQ') AS mcq,
      (SELECT COUNT(*) FROM questions WHERE type='NUM') AS num,
      (SELECT COUNT(*) FROM jee_attempts) AS attempted,
      (SELECT COALESCE(SUM(CASE WHEN is_correct=1 THEN 1 ELSE 0 END),0) FROM jee_attempts) AS right_cnt,
      (SELECT COALESCE(SUM(CASE WHEN is_correct=0 THEN 1 ELSE 0 END),0) FROM jee_attempts) AS wrong_cnt,
      (SELECT COALESCE(SUM(marks_awarded),0) FROM jee_attempts) AS score,
      (SELECT COUNT(*) FROM jee_review WHERE status='pending') AS review_pending,
      (SELECT COUNT(*) FROM jee_review WHERE status='resolved') AS review_resolved,
      (SELECT COUNT(*) FROM jee_mock_history) AS mocks_taken`);
    const att = Number(s.attempted || 0);
    const rt = Number(s.right_cnt || 0);
    return {
      ok: true, total: Number(s.total), xi: Number(s.xi), xii: Number(s.xii),
      mcq: Number(s.mcq), num: Number(s.num), attempted: att, right: rt,
      wrong: Number(s.wrong_cnt || 0), score: Number(s.score || 0),
      accuracy: att > 0 ? Math.round((rt / att) * 100) : 0,
      reviewPending: Number(s.review_pending || 0), reviewResolved: Number(s.review_resolved || 0),
      mocksTaken: Number(s.mocks_taken || 0), dbSizeKB: 540, dbPath: 'Android Browser SQLite (Offline)',
    };
  }

  // ==================== TIMESTAMP-SAFE CLOUD MERGE ====================
  function parseMs(iso) { const t = Date.parse(iso || ''); return isNaN(t) ? 0 : t; }

  function mergeLedger(a, b) {
    const map = new Map();
    for (const x of [...(b || []), ...(a || [])]) {
      if (!x || !x.id) continue;
      const prev = map.get(x.id);
      if (!prev || parseMs(x.updatedAtIso) >= parseMs(prev.updatedAtIso)) map.set(x.id, x);
    }
    return Array.from(map.values()).sort((x, y) => parseMs(y.updatedAtIso) - parseMs(x.updatedAtIso));
  }

  function mergeByKey(a, b, key, tsField) {
    const map = new Map();
    for (const x of [...(b || []), ...(a || [])]) {
      if (!x || !x[key]) continue;
      const prev = map.get(x[key]);
      if (!prev || parseMs(x[tsField]) >= parseMs(prev[tsField])) map.set(x[key], x);
    }
    return Array.from(map.values());
  }

  function mergeMocks(a, b, keyField) {
    const seen = new Set();
    const out = [];
    for (const x of [...(a || []), ...(b || [])]) {
      if (!x) continue;
      const k = x[keyField] || JSON.stringify(x);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(x);
    }
    return out.slice(0, 30);
  }

  function contentSig(obj) {
    return JSON.stringify({ board: (obj && obj.board) || {}, jee: (obj && obj.jee) || {} });
  }

  async function syncWithGitHubGist(silent) {
    const cfg = getCfg();
    if (!cfg.token || !cfg.gistId) {
      return { ok: false, configured: false, error: 'Add your GitHub token (gist scope) in Settings / Sync.' };
    }
    if (syncing) return { ok: true, skipped: true, updatedAtLocal: cfg.lastSyncLocal || lastCloudSyncLocal || '' };
    syncing = true;
    try {
      const headers = {
        Authorization: 'Bearer ' + cfg.token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      };
      const getRes = await origFetch('https://api.github.com/gists/' + encodeURIComponent(cfg.gistId), { headers, cache: 'no-store' });
      if (!getRes.ok) throw new Error('GitHub GET failed (HTTP ' + getRes.status + ')');
      const gist = await getRes.json();
      const fileObj = gist.files && gist.files[SYNC_FILE];
      let remote = {};
      if (fileObj && fileObj.content) {
        try { remote = JSON.parse(fileObj.content); } catch (_) { remote = {}; }
      }

      const localBoard = loadJson(LS_BOARD, {});
      const remoteBoard = (remote && remote.board) || {};
      const localJee = {
        attempts: loadJson(LS_JEE_ATTEMPTS, []),
        review: loadJson(LS_JEE_REVIEW, []),
        mockHistory: loadJson(LS_JEE_MOCKS, []),
      };
      const localSnapshot = {
        board: {
          theme: localBoard.theme || 'dark',
          taskbarCollapsed: Boolean(localBoard.taskbarCollapsed),
          activeModule: localBoard.activeModule || '01',
          activePartByModule: localBoard.activePartByModule || {},
          settings: localBoard.settings || {},
          accountLedger: Array.isArray(localBoard.accountLedger) ? localBoard.accountLedger : [],
          testHistory: Array.isArray(localBoard.testHistory) ? localBoard.testHistory : [],
        },
        jee: localJee,
      };
      const remoteJee = (remote && remote.jee) || {};

      const ts = fmtNow();
      const merged = {
        schemaVersion: 1,
        app: 'PHYSICS 042 — The Revision Series',
        updatedAt: ts.iso,
        updatedAtLocal: ts.local,
        board: {
          theme: localBoard.theme || remoteBoard.theme || 'dark',
          taskbarCollapsed: Boolean(localBoard.taskbarCollapsed),
          activeModule: localBoard.activeModule || remoteBoard.activeModule || '01',
          activePartByModule: { ...(remoteBoard.activePartByModule || {}), ...(localBoard.activePartByModule || {}) },
          settings: { ...(remoteBoard.settings || {}), ...(localBoard.settings || {}) },
          accountLedger: mergeLedger(localBoard.accountLedger, remoteBoard.accountLedger),
          testHistory: mergeMocks(localBoard.testHistory, remoteBoard.testHistory, 'timestamp'),
        },
        jee: {
          attempts: mergeByKey(localJee.attempts, remoteJee.attempts, 'q_id', 'attempted_at'),
          review: mergeByKey(localJee.review, remoteJee.review, 'q_id', 'added_at'),
          mockHistory: mergeMocks(localJee.mockHistory, remoteJee.mockHistory, 'taken_at'),
        },
      };

      const mergedSig = contentSig(merged);
      const localSig = contentSig(localSnapshot);
      const remoteSig = contentSig(remote);
      const remoteChanged = mergedSig !== localSig;
      const needsPush = mergedSig !== remoteSig || !silent;

      if (remoteChanged) {
        saveJson(LS_BOARD, merged.board);
        saveJson(LS_JEE_ATTEMPTS, merged.jee.attempts);
        saveJson(LS_JEE_REVIEW, merged.jee.review);
        saveJson(LS_JEE_MOCKS, merged.jee.mockHistory);
        if (db) hydrateSqlFromLocalStorage();
      }

      let pushed = false;
      if (needsPush) {
        const patchRes = await origFetch('https://api.github.com/gists/' + encodeURIComponent(cfg.gistId), {
          method: 'PATCH',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ files: { [SYNC_FILE]: { content: JSON.stringify(merged, null, 2) } } }),
        });
        if (!patchRes.ok) throw new Error('GitHub PATCH failed (HTTP ' + patchRes.status + ')');
        pushed = true;
      }

      const displayLocal = (remoteChanged || pushed) ? ts.local : (cfg.lastSyncLocal || ts.local);
      if (remoteChanged || pushed) {
        lastCloudSyncLocal = ts.local;
        setCfg({ lastSyncAt: ts.iso, lastSyncLocal: ts.local });
      }

      // Refresh visible UI state ONLY when remote data changed (prevents flashing on idle 5s polls)
      if (remoteChanged) {
        try {
          if (typeof state !== 'undefined' && Array.isArray(merged.board.accountLedger)) {
            state.accountLedger = merged.board.accountLedger;
            if (typeof updateReviewBadges === 'function') updateReviewBadges();
            if (typeof renderTaskbarNav === 'function') renderTaskbarNav();
            if (typeof jeeSqlState !== 'undefined' && jeeSqlState.available) {
              jeeSqlState.stats = getJeeStats();
              if (state.activeModule === '07') {
                if (typeof fetchJeeSqlQuestions === 'function' && jeeState.tab === 'quiz') fetchJeeSqlQuestions(jeeSqlState.page);
                else if (typeof fetchJeeReviewItems === 'function' && jeeState.tab === 'review') fetchJeeReviewItems();
                else if (typeof renderMainWorkspace === 'function') renderMainWorkspace();
              }
            }
          }
          const stEl = document.getElementById('ghSyncStatusText');
          if (stEl) stEl.textContent = 'Synced ✓ • ' + displayLocal;
        } catch (_) {}
      }

      syncing = false;
      if (!silent && typeof showToast === 'function') showToast('Cloud synced with GitHub Gist at ' + ts.time);
      return { ok: true, changed: remoteChanged || pushed, remoteChanged, pushed, updatedAt: ts.iso, updatedAtLocal: displayLocal };
    } catch (err) {
      syncing = false;
      if (!silent && typeof showToast === 'function') showToast('GitHub sync error: ' + err.message);
      return { ok: false, error: err.message };
    }
  }

  function scheduleCloudSync() {
    const cfg = getCfg();
    if (!cfg.token || !cfg.gistId || !cfg.autoSync) return;
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => { syncTimer = null; syncWithGitHubGist(true); }, 400);
  }

  function jsonResp(obj, status = 200) {
    return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
  }

  // Intercept /api/* requests inside Android/Web PWA
  window.fetch = async function (input, init) {
    const rawUrl = typeof input === 'string' ? input : (input && input.url) || '';
    if (!rawUrl.startsWith('/api/')) return origFetch(input, init);

    const urlObj = new URL(rawUrl, window.location.origin);
    const p = urlObj.pathname;
    const method = ((init && init.method) || 'GET').toUpperCase();
    let body = {};
    if (init && init.body && typeof init.body === 'string') {
      try { body = JSON.parse(init.body); } catch (_) {}
    }

    // ---- GitHub Cloud Sync API ----
    if (p === '/api/github/config' && method === 'GET') {
      const c = getCfg();
      return jsonResp({ ok: true, gistId: c.gistId, hasToken: Boolean(c.token), autoSync: c.autoSync, lastSyncLocal: c.lastSyncLocal, pagesUrl: 'https://sys-lokesh.github.io/physics-042/' });
    }
    if (p === '/api/github/config' && method === 'POST') {
      const c = setCfg({
        gistId: (body.gistId || DEFAULT_GIST_ID).trim(),
        ...(body.clearToken ? { token: '' } : (body.token !== undefined && String(body.token).trim() !== '' ? { token: String(body.token).trim() } : {})),
        ...(body.autoSync !== undefined ? { autoSync: Boolean(body.autoSync) } : {}),
      });
      return jsonResp({ ok: true, gistId: c.gistId, hasToken: Boolean(c.token), autoSync: c.autoSync, lastSyncLocal: c.lastSyncLocal, pagesUrl: 'https://sys-lokesh.github.io/physics-042/' });
    }
    if (p === '/api/github/sync' && method === 'POST') {
      return jsonResp(await syncWithGitHubGist(Boolean(body.silent)));
    }

    // ---- Health & Progress API ----
    if (p === '/api/health') {
      const b = loadJson(LS_BOARD, {});
      return jsonResp({ ok: true, backend: 'electron-vault', mode: 'android-pwa', dataDir: 'Phone Storage + Private GitHub Gist', updatedAtLocal: lastCloudSyncLocal || b.updatedAtLocal || fmtNow().local });
    }
    if (p === '/api/progress' && method === 'GET') {
      return jsonResp({ ok: true, data: loadJson(LS_BOARD, {}) });
    }
    if (p === '/api/progress/sync' && method === 'POST') {
      const cur = loadJson(LS_BOARD, {});
      const inc = (body && body.state) || body || {};
      const ts = fmtNow();
      const next = { ...cur, ...inc, testHistory: body.testHistory || cur.testHistory || [], updatedAt: ts.iso, updatedAtLocal: ts.local };
      saveJson(LS_BOARD, next);
      if (body.eventType) addEvent(body.eventType, body.eventDetails || 'Updated');
      scheduleCloudSync();
      return jsonResp({ ok: true, updatedAt: ts.iso, updatedAtLocal: ts.local });
    }
    if (p === '/api/progress/history') {
      return jsonResp({ ok: true, events: loadJson(LS_HISTORY, []), backups: [] });
    }
    if (p === '/api/progress/clear' && method === 'DELETE') {
      saveJson(LS_BOARD, { accountLedger: [], testHistory: [] });
      addEvent('PROGRESS_CLEARED', 'Cleared local ledger');
      scheduleCloudSync();
      return jsonResp({ ok: true });
    }
    if (p === '/api/progress/export') {
      const blob = new Blob([JSON.stringify({ board: loadJson(LS_BOARD, {}), jee: { attempts: loadJson(LS_JEE_ATTEMPTS, []), review: loadJson(LS_JEE_REVIEW, []), mockHistory: loadJson(LS_JEE_MOCKS, []) } }, null, 2)], { type: 'application/json' });
      return new Response(blob, { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    // ---- Browser SQLite JEE API ----
    if (p.startsWith('/api/jee/')) {
      try { await ensureSqlDb(); } catch (e) { return jsonResp({ ok: false, error: e.message }, 500); }
      if (p === '/api/jee/stats') return jsonResp(getJeeStats());
      if (p === '/api/jee/topics') {
        return jsonResp({ ok: true, items: qAll("SELECT topic, cls, unit_code AS unitCode, COUNT(*) AS count FROM questions GROUP BY topic, cls, unit_code ORDER BY cls ASC, unit_code ASC") });
      }
      if (p === '/api/jee/questions') {
        const sp = urlObj.searchParams;
        const w = [], b = [];
        const add = (col, key) => { const v = sp.get(key); if (v && v !== 'all') { w.push(col + ' = ?'); b.push(v); } };
        add('q.cls', 'cls'); add('q.type', 'type'); add('q.topic', 'topic'); add('q.source', 'source'); add('q.syllabus', 'syllabus');
        const st = sp.get('status');
        if (st === 'unattempted') w.push('a.q_id IS NULL');
        else if (st === 'correct') w.push('a.is_correct = 1');
        else if (st === 'wrong') w.push('a.is_correct = 0');
        const srch = (sp.get('search') || '').trim();
        if (srch) { const lk = '%' + srch + '%'; w.push('(q.question_text LIKE ? OR q.topic LIKE ? OR q.id LIKE ? OR q.year_label LIKE ?)'); b.push(lk, lk, lk, lk); }
        const wSql = w.length ? 'WHERE ' + w.join(' AND ') : '';
        const total = Number((qOne('SELECT COUNT(*) AS cnt FROM questions q LEFT JOIN jee_attempts a ON a.q_id = q.id ' + wSql, b) || {}).cnt || 0);
        const limit = Math.min(100, Math.max(5, parseInt(sp.get('limit') || '20', 10) || 20));
        const page = Math.max(1, parseInt(sp.get('page') || '1', 10) || 1);
        const rows = qAll(`SELECT q.*, a.user_answer, a.is_correct, a.marks_awarded, a.attempted_local, r.status AS review_status, r.error_tag, r.note, r.wrong_count FROM questions q LEFT JOIN jee_attempts a ON a.q_id = q.id LEFT JOIN jee_review r ON r.q_id = q.id ${wSql} ORDER BY q.cls ASC, q.unit_code ASC, q.id ASC LIMIT ? OFFSET ?`, [...b, limit, (page - 1) * limit]);
        return jsonResp({ ok: true, items: rows.map(fmtRow), total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) });
      }
      if (p === '/api/jee/mock' && method === 'POST') {
        const items = [
          ...qAll("SELECT * FROM questions WHERE cls='XI' AND type='MCQ' ORDER BY RANDOM() LIMIT 10"),
          ...qAll("SELECT * FROM questions WHERE cls='XII' AND type='MCQ' ORDER BY RANDOM() LIMIT 10"),
          ...qAll("SELECT * FROM questions WHERE cls='XI' AND type='NUM' ORDER BY RANDOM() LIMIT 3"),
          ...qAll("SELECT * FROM questions WHERE cls='XII' AND type='NUM' ORDER BY RANDOM() LIMIT 2"),
        ];
        return jsonResp({ ok: true, items: items.map(fmtRow) });
      }
      if (p === '/api/jee/attempt' && method === 'POST') {
        const q = qOne('SELECT * FROM questions WHERE id = ?', [body.qId]);
        if (!q) return jsonResp({ ok: false, error: 'Not found' }, 404);
        const isCorrect = q.type === 'NUM' ? (!isNaN(Number(body.userAnswer)) && Math.abs(Number(body.userAnswer) - Number(q.ans_num)) <= Number(q.tolerance || 0.1)) : Number(body.userAnswer) === Number(q.correct_idx);
        const marks = isCorrect ? 4 : -1;
        const ts = fmtNow();
        db.run('INSERT OR REPLACE INTO jee_attempts VALUES (?,?,?,?,?,?)', [body.qId, String(body.userAnswer), isCorrect ? 1 : 0, marks, ts.iso, ts.local]);
        if (!isCorrect) {
          const ex = qOne('SELECT wrong_count FROM jee_review WHERE q_id=?', [body.qId]);
          if (ex) db.run("UPDATE jee_review SET status='pending', wrong_count=wrong_count+1, added_at=?, added_local=?, resolved_at=NULL WHERE q_id=?", [ts.iso, ts.local, body.qId]);
          else db.run("INSERT INTO jee_review VALUES (?, 'pending', 'Concept Gap', '', 1, ?, ?, NULL)", [body.qId, ts.iso, ts.local]);
        } else {
          db.run("UPDATE jee_review SET status='resolved', resolved_at=? WHERE q_id=? AND status='pending'", [ts.local, body.qId]);
        }
        persistSqlToLocalStorage();
        addEvent('JEE_ATTEMPT', (isCorrect ? 'Correct: ' : 'Wrong (→ JEE Review): ') + body.qId);
        scheduleCloudSync();
        return jsonResp({ ok: true, qId: body.qId, isCorrect, marks, attemptedLocal: ts.local, stats: getJeeStats() });
      }
      if (p === '/api/jee/review') {
        const sp = urlObj.searchParams;
        const w = [], b = [];
        const add = (col, key) => { const v = sp.get(key); if (v && v !== 'all') { w.push(col + ' = ?'); b.push(v); } };
        add('r.status', 'status'); add('q.cls', 'cls'); add('r.error_tag', 'tag');
        const wSql = w.length ? 'WHERE ' + w.join(' AND ') : '';
        const rows = qAll(`SELECT q.*, r.status AS review_status, r.error_tag, r.note, r.wrong_count, r.added_local, r.resolved_at, a.user_answer, a.is_correct, a.marks_awarded, a.attempted_local FROM jee_review r JOIN questions q ON q.id = r.q_id LEFT JOIN jee_attempts a ON a.q_id = q.id ${wSql} ORDER BY r.added_at DESC`, b);
        const tagCounts = qAll("SELECT error_tag AS tag, COUNT(*) AS cnt FROM jee_review WHERE status='pending' GROUP BY error_tag");
        return jsonResp({ ok: true, items: rows.map(fmtRow), tagCounts, stats: getJeeStats() });
      }
      if (p === '/api/jee/review/update' && method === 'POST') {
        const ts = fmtNow();
        if (body.action === 'add') {
          if (!qOne('SELECT q_id FROM jee_review WHERE q_id=?', [body.qId])) db.run("INSERT INTO jee_review VALUES (?, 'pending', 'Concept Gap', '', 1, ?, ?, NULL)", [body.qId, ts.iso, ts.local]);
          else db.run("UPDATE jee_review SET status='pending', resolved_at=NULL, added_at=?, added_local=? WHERE q_id=?", [ts.iso, ts.local, body.qId]);
        } else if (body.action === 'resolve') db.run("UPDATE jee_review SET status='resolved', resolved_at=?, added_at=? WHERE q_id=?", [ts.local, ts.iso, body.qId]);
        else if (body.action === 'reopen') db.run("UPDATE jee_review SET status='pending', resolved_at=NULL, added_at=? WHERE q_id=?", [ts.iso, body.qId]);
        else if (body.action === 'delete') db.run('DELETE FROM jee_review WHERE q_id=?', [body.qId]);
        else if (body.action === 'update') {
          if (body.errorTag !== undefined) db.run('UPDATE jee_review SET error_tag=?, added_at=? WHERE q_id=?', [String(body.errorTag), ts.iso, body.qId]);
          if (body.note !== undefined) db.run('UPDATE jee_review SET note=?, added_at=? WHERE q_id=?', [String(body.note), ts.iso, body.qId]);
        }
        persistSqlToLocalStorage();
        scheduleCloudSync();
        return jsonResp({ ok: true, stats: getJeeStats() });
      }
      if (p === '/api/jee/mock-history') {
        return jsonResp({ ok: true, items: qAll('SELECT * FROM jee_mock_history ORDER BY id DESC LIMIT 20') });
      }
      if (p === '/api/jee/mock-result' && method === 'POST') {
        const ts = fmtNow();
        db.run('INSERT INTO jee_mock_history (taken_at,taken_local,score,total_marks,right_count,wrong_count,skipped_count,accuracy) VALUES (?,?,?,?,?,?,?,?)', [ts.iso, ts.local, body.score, body.totalMarks, body.rightCount, body.wrongCount, body.skippedCount, body.accuracy]);
        persistSqlToLocalStorage();
        scheduleCloudSync();
        return jsonResp({ ok: true, stats: getJeeStats() });
      }
      if (p === '/api/jee/reset' && method === 'POST') {
        const sc = body.scope || 'attempts';
        if (sc === 'review') db.run('DELETE FROM jee_review');
        else if (sc === 'all') db.run('DELETE FROM jee_attempts; DELETE FROM jee_review; DELETE FROM jee_mock_history;');
        else db.run('DELETE FROM jee_attempts');
        persistSqlToLocalStorage();
        scheduleCloudSync();
        return jsonResp({ ok: true, stats: getJeeStats() });
      }
      if (p === '/api/jee/download-db') {
        const buf = db.export();
        return new Response(new Blob([buf], { type: 'application/octet-stream' }), { status: 200 });
      }
    }

    return jsonResp({ ok: false, error: 'Unknown API route' }, 404);
  };

  window.physics042CloudSync = { syncNow: () => syncWithGitHubGist(false), getCfg, setCfg };

  // Auto-pull on launch, on focus/return, & smart 5-second background sync when configured
  window.addEventListener('DOMContentLoaded', () => {
    const kick = () => {
      const cfg = getCfg();
      if (cfg.token && cfg.gistId && cfg.autoSync && document.visibilityState === 'visible') {
        syncWithGitHubGist(true);
      }
    };
    setTimeout(kick, 800);
    setInterval(kick, 5000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') kick(); });
    window.addEventListener('focus', kick);
  });
})();
