(function () {
  "use strict";

  const PAYLOAD = window.OCR_LATIN_DATA || { syllabus: {}, words: [] };
  const WORDS = PAYLOAD.words || [];
  const WORD_BY_ID = new Map(WORDS.map((w) => [w.id, w]));

  const ACTIVE_USER_KEY = "habs_ocr_latin_active_user_v3";
  const LOCAL_USERS_KEY = "habs_ocr_latin_users_v3";
  const LOCAL_PAPERS_KEY = "habs_ocr_latin_papers_v3";

  // ==================== DATE UTILITIES ====================
  function toIsoDate(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function todayIso() {
    return toIsoDate(new Date());
  }

  function addDaysIso(n) {
    const d = new Date();
    d.setDate(d.getDate() + n);
    return toIsoDate(d);
  }

  function getUpcomingWednesdayIso() {
    const d = new Date();
    const delta = (3 - d.getDay() + 7) % 7;
    d.setDate(d.getDate() + delta);
    return toIsoDate(d);
  }

  function formatDateFriendly(iso) {
    if (!iso) return "";
    const p = iso.split("-");
    if (p.length !== 3) return iso;
    const d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
    return d.toLocaleDateString("en-GB", {
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
    });
  }

  function daysUntil(iso) {
    if (!iso) return 1;
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const p = iso.split("-");
    const target = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
    return Math.max(1, Math.ceil((target - today) / (1000 * 60 * 60 * 24)));
  }

  // ==================== CORE STATE ====================
  function createFreshUserState() {
    return {
      wordStats: {},
      selectedIds: [1, 2, 4, 5, 6, 9, 10, 11, 17, 18, 19, 20, 26, 32, 35, 42, 50, 80, 91, 105],
      targetDate: getUpcomingWednesdayIso(),
      studyPlan: null,
      testHistory: [],
      revisionLog: [],
    };
  }

  let usersList = [];
  let savedPapers = [];
  let activeUserId = localStorage.getItem(ACTIVE_USER_KEY) || "default-student";
  let activeUserMeta = { id: activeUserId, name: "Student", role: "student" };
  let userState = createFreshUserState();

  // Navigation & Explorer filters
  let activeTab = "vocab";
  let searchQuery = "";
  let posFilter = "all";
  let excludePosMode = false;
  let subFilter = "all";
  let scopeFilter = "all";
  let sortOrder = "id";
  let hideMeanings = false;
  const revealedRowIds = new Set();

  // Revise state
  let reviseDeckSource = "selected";
  let reviseMode = "flash";
  let reviseDir = "lat2eng";
  let revQueue = [];
  let revInitialTotal = 0;
  let revFirstTryRight = 0;
  let revFirstSeen = new Set();
  let revMasteredGained = 0;
  let revCardRevealed = false;
  let revTypeAnswered = false;
  let activePlanDayIndex = null;

  // Prepared Papers & Exam Maker state
  let paperLibraryFilter = "all"; // all | wednesday | exam
  let makerKind = "wednesday"; // wednesday | exam
  let makerWordIds = [];

  // Active runners
  let currentRunningPaper = null; // saved paper object
  let wedQuestions = [];
  let wedIdx = 0;
  let wedScore = 0;
  let wedAnswered = false;
  let wedResults = [];

  let activeExamSession = null;
  let examTimerHandle = null;
  let examSecondsLeft = 0;
  let lastMissedIds = [];

  // Word picker modal
  let pickerContext = "maker"; // maker | revise | plan
  let pickerTempSet = new Set();

  // Photo Analyser modal
  let analyserContext = "maker"; // maker | revise | plan
  let analyserMatches = []; // [{ id, matchType, matchedToken, checked }]

  // ==================== HELPERS ====================
  function stripMacrons(s) {
    return (s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  }

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function primaryCategory(w) {
    return w && w.categories && w.categories.length ? w.categories[0] : "other";
  }

  function getWordStat(id) {
    return userState.wordStats[id] || { level: 0, seen: 0, correct: 0, missed: 0, streak: 0, nextDue: null };
  }

  function getWordLevel(id) {
    return getWordStat(id).level || 0;
  }

  function isWordDue(id) {
    const s = getWordStat(id);
    if (!s.seen) return false;
    if (s.level === 1) return true;
    if (!s.nextDue) return s.level < 3;
    return s.nextDue <= todayIso();
  }

  function statusLabel(lvl) {
    if (lvl >= 3) return "Mastered";
    if (lvl === 2) return "Learning";
    if (lvl === 1) return "Needs Work";
    return "Unseen";
  }

  function recordWordAttempt(id, outcome) {
    const prev = getWordStat(id);
    const next = { ...prev, seen: (prev.seen || 0) + 1 };
    if (outcome === "missed") {
      next.missed = (prev.missed || 0) + 1;
      next.streak = 0;
      next.level = 1;
      next.nextDue = todayIso();
    } else if (outcome === "hard") {
      next.correct = (prev.correct || 0) + 1;
      next.streak = Math.max(1, prev.streak || 0);
      next.level = 2;
      next.nextDue = addDaysIso(1);
      next.lastRevisedDate = todayIso();
    } else {
      next.correct = (prev.correct || 0) + 1;
      next.streak = (prev.streak || 0) + 1;
      const wasMastered = (prev.level || 0) >= 3;
      next.level = 3;
      const days = next.streak === 1 ? 3 : next.streak === 2 ? 7 : next.streak === 3 ? 14 : 30;
      next.nextDue = addDaysIso(days);
      next.lastRevisedDate = todayIso();
      if (!wasMastered) revMasteredGained++;
    }
    userState.wordStats[id] = next;
    persistUserState();
  }

  function normalizeForCheck(s) {
    return stripMacrons(s || "")
      .toLowerCase()
      .replace(/\([^)]*\)/g, "")
      .replace(/^to\s+/, "")
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function isAnswerCorrect(raw, word, dir) {
    const clean = normalizeForCheck(raw);
    if (!clean) return false;
    const official = dir === "lat2eng" ? word.english : word.latin;
    const valid = official
      .split(/[,;/]|\.\.\./)
      .map((p) => normalizeForCheck(p))
      .filter(Boolean);
    valid.push(normalizeForCheck(official));
    return valid.some((v) => v === clean);
  }

  function gcseGradeEstimate(pct) {
    if (pct >= 92) return "Grade 9 standard";
    if (pct >= 84) return "Grade 8 standard";
    if (pct >= 75) return "Grade 7 standard";
    if (pct >= 65) return "Grade 6 standard";
    if (pct >= 55) return "Grade 5 standard";
    if (pct >= 45) return "Grade 4 standard";
    return "Keep revising toward Grade 4+";
  }

  // ==================== SECURE SESSION PERSISTENCE & API ====================
  const SESSION_TOKEN_KEY = "habs_ocr_latin_session_token_v3";
  let sessionToken = localStorage.getItem(SESSION_TOKEN_KEY) || "";
  let isPublicMode = false;

  function authHeaders(extra) {
    const h = Object.assign({}, extra || {});
    if (sessionToken) h["Authorization"] = `Bearer ${sessionToken}`;
    return h;
  }

  function localStateKey(uid) {
    return `habs_ocr_latin_state_v3_${uid}`;
  }

  let saveTimer = null;
  function persistUserState() {
    try {
      localStorage.setItem(localStateKey(activeUserId), JSON.stringify(userState));
    } catch (_) {}
    updateProfileBadge();

    if (!activeUserMeta.verified) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      fetch("/api/state", {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(userState),
      }).catch(() => {});
    }, 220);
  }

  async function loadSavedPapers() {
    let remote = [];
    try {
      const r = await fetch("/api/papers", { headers: authHeaders() });
      if (r.ok) {
        const d = await r.json();
        if (d.ok && Array.isArray(d.papers)) remote = d.papers;
      }
    } catch (_) {}

    if (activeUserMeta.verified) {
      savedPapers = remote;
      return;
    }

    // Guest mode: merge teacher-shared remote papers + guest's own local browser papers
    let localOnly = [];
    try {
      localOnly = JSON.parse(localStorage.getItem(LOCAL_PAPERS_KEY) || "[]").filter(
        (p) => p.ownerId === "guest" && !remote.some((r) => r.id === p.id)
      );
    } catch (_) {}
    savedPapers = [...localOnly, ...remote];
  }

  async function savePaperToStore(paperObj) {
    if (activeUserMeta.verified) {
      try {
        const r = await fetch("/api/papers", {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify(paperObj),
        });
        const d = await r.json();
        if (r.ok && d.ok) {
          savedPapers = d.papers || [];
          return savedPapers.find((p) => p.id === d.id) || paperObj;
        }
        if (d && d.error) alert(d.error);
      } catch (_) {}
    }

    // Guest local browser storage fallback
    const id = paperObj.id || "p-" + Date.now();
    const record = { ...paperObj, id, ownerId: "guest", ownerName: "Guest (This Browser)", shared: false };
    const existingLocal = JSON.parse(localStorage.getItem(LOCAL_PAPERS_KEY) || "[]").filter((x) => x.id !== id);
    existingLocal.unshift(record);
    localStorage.setItem(LOCAL_PAPERS_KEY, JSON.stringify(existingLocal));
    await loadSavedPapers();
    return record;
  }

  async function removePaperFromStore(pid) {
    if (activeUserMeta.verified) {
      try {
        await fetch(`/api/papers/${encodeURIComponent(pid)}`, {
          method: "DELETE",
          headers: authHeaders(),
        });
      } catch (_) {}
    }
    try {
      const remaining = JSON.parse(localStorage.getItem(LOCAL_PAPERS_KEY) || "[]").filter((x) => x.id !== pid);
      localStorage.setItem(LOCAL_PAPERS_KEY, JSON.stringify(remaining));
    } catch (_) {}
    await loadSavedPapers();
  }

  async function loadCurrentSessionAndData() {
    let signedUser = null;
    try {
      const r = await fetch("/api/auth/me", { headers: authHeaders() });
      if (r.ok) {
        const d = await r.json();
        if (d.ok) {
          signedUser = d.user || null;
          isPublicMode = !!d.publicMode;
        }
      }
    } catch (_) {}

    if (signedUser && signedUser.verified) {
      activeUserId = signedUser.id;
      activeUserMeta = signedUser;
    } else {
      activeUserId = "guest";
      activeUserMeta = { id: "guest", name: "Guest", role: "student", email: "", verified: false };
    }

    let loaded = null;
    if (activeUserMeta.verified) {
      try {
        const r = await fetch("/api/state", { headers: authHeaders() });
        if (r.ok) {
          const d = await r.json();
          if (d.ok && d.state && Object.keys(d.state).length) loaded = d.state;
        }
      } catch (_) {}
    }

    if (!loaded) {
      try {
        const raw = localStorage.getItem(localStateKey(activeUserId));
        if (raw) loaded = JSON.parse(raw);
      } catch (_) {}
    }

    userState = Object.assign(createFreshUserState(), loaded || {});
    if (!userState.wordStats) userState.wordStats = {};
    if (!Array.isArray(userState.selectedIds)) userState.selectedIds = [];
    if (!Array.isArray(userState.testHistory)) userState.testHistory = [];
    if (!Array.isArray(userState.revisionLog)) userState.revisionLog = [];

    await loadSavedPapers();
    if (!userState.studyPlan && userState.selectedIds.length) {
      userState.studyPlan = buildStudyPlan(userState.selectedIds, userState.targetDate);
    }

    updateProfileBadge();
    resetRevisionSession();
    refreshAllViews();
  }

  function updateProfileBadge() {
    const mastered = Object.values(userState.wordStats).filter((s) => (s.level || 0) >= 3).length;
    const isVerified = !!activeUserMeta.verified;
    document.getElementById("activeUserNameLabel").textContent = isVerified ? activeUserMeta.name : "Sign In";
    const dot = document.getElementById("profileStatusDot");
    if (dot) dot.style.background = isVerified ? "var(--c-sage)" : "var(--c-amber)";
    document.getElementById("activeUserMasteryMini").textContent = `${mastered}/450`;
    document.getElementById("historyUserName").textContent = activeUserMeta.name;
  }

  // ==================== TAB 1: VOCABULARY LIST ====================
  const SUBFILTER_MAP = {
    verb: [
      { k: "all", label: "All Verbs" },
      { k: "1st conj", label: "1st Conj" },
      { k: "2nd conj", label: "2nd Conj" },
      { k: "3rd conj", label: "3rd Conj" },
      { k: "4th conj", label: "4th Conj" },
      { k: "irregular verb", label: "Irregular" },
      { k: "deponent", label: "Deponent" },
      { k: "+ dative", label: "+ Dative" },
    ],
    noun: [
      { k: "all", label: "All Nouns" },
      { k: "1st decl", label: "1st Decl" },
      { k: "2nd decl", label: "2nd Decl" },
      { k: "3rd decl", label: "3rd Decl" },
      { k: "4th decl", label: "4th Decl" },
      { k: "5th decl", label: "5th Decl" },
      { k: "masculine", label: "Masc" },
      { k: "feminine", label: "Fem" },
      { k: "neuter", label: "Neut" },
    ],
    preposition: [
      { k: "all", label: "All Prepositions" },
      { k: "+ accusative", label: "+ Accusative" },
      { k: "+ ablative", label: "+ Ablative" },
    ],
  };

  function renderSubFilters() {
    const row = document.getElementById("subFilterRow");
    const opts = !excludePosMode ? SUBFILTER_MAP[posFilter] : null;
    if (!opts) {
      row.classList.add("hidden");
      subFilter = "all";
      return;
    }
    row.classList.remove("hidden");
    row.innerHTML = opts
      .map((o) => `<button type="button" class="sub-chip ${subFilter === o.k ? "active" : ""}" data-sub="${escapeHtml(o.k)}">${escapeHtml(o.label)}</button>`)
      .join("");
    row.querySelectorAll("[data-sub]").forEach((btn) => {
      btn.addEventListener("click", () => {
        subFilter = btn.dataset.sub;
        renderSubFilters();
        renderVocabList();
      });
    });
  }

  function getFilteredVocab() {
    const selSet = new Set(userState.selectedIds);
    let q = stripMacrons(searchQuery).trim().toLowerCase();

    let negatedCat = null;
    const negM = q.match(/^(?:not\s+|!|-)([a-z]+)s?$/);
    if (negM) {
      const hit = ["verb", "noun", "adjective", "adverb", "preposition", "pronoun", "conjunction"].find((k) => k.startsWith(negM[1]));
      if (hit) {
        negatedCat = hit;
        q = "";
      }
    }

    const numM = q.match(/^#?(\d+)$/);
    const exactId = numM ? Number(numM[1]) : null;

    const list = WORDS.filter((w) => {
      const lvl = getWordLevel(w.id);
      if (scopeFilter === "restricted" && !w.restricted) return false;
      if (scopeFilter === "selected" && !selSet.has(w.id)) return false;
      if (scopeFilter === "weak" && lvl !== 1 && lvl !== 2) return false;
      if (scopeFilter === "mastered" && lvl < 3) return false;

      if (posFilter !== "all") {
        const has = (w.categories || []).includes(posFilter);
        if (excludePosMode ? has : !has) return false;
      }
      if (negatedCat && (w.categories || []).includes(negatedCat)) return false;
      if (!excludePosMode && subFilter !== "all" && !(w.subtags || []).includes(subFilter)) return false;

      if (exactId !== null) return w.id === exactId;
      if (q) {
        const hay = stripMacrons(`${w.latin} ${w.grammar} ${w.pos} ${w.english} ${(w.subtags || []).join(" ")}`).toLowerCase();
        for (const t of q.split(/\s+/)) {
          if (!hay.includes(t)) return false;
        }
      }
      return true;
    });

    list.sort((a, b) => {
      if (sortOrder === "latin") return a.latin.localeCompare(b.latin);
      if (sortOrder === "english") return a.english.localeCompare(b.english);
      return a.id - b.id;
    });
    return list;
  }

  function updateCounts() {
    let weak = 0, mastered = 0, due = 0;
    WORDS.forEach((w) => {
      const l = getWordLevel(w.id);
      if (l === 1 || l === 2) weak++;
      if (l >= 3) mastered++;
      if (isWordDue(w.id)) due++;
    });

    document.getElementById("scopeSelectedCount").textContent = userState.selectedIds.length;
    document.getElementById("scopeWeakCount").textContent = weak;
    document.getElementById("scopeMasteredCount").textContent = mastered;
    document.getElementById("revSelectedCnt").textContent = userState.selectedIds.length;
    document.getElementById("revWeakCnt").textContent = weak;
    document.getElementById("revDueCnt").textContent = due;
    document.getElementById("planSelectedCount").textContent = `${userState.selectedIds.length} words`;

    const dock = document.getElementById("selectionDock");
    document.getElementById("dockCountNum").textContent = userState.selectedIds.length;
    dock.classList.toggle("hidden", !(userState.selectedIds.length > 0 && activeTab === "vocab"));
  }

  function renderVocabList(withStagger) {
    updateCounts();
    const rows = getFilteredVocab();
    const selSet = new Set(userState.selectedIds);

    document.getElementById("resultsSummaryText").textContent =
      rows.length === WORDS.length ? "Showing all 450 words" : `Showing ${rows.length} of 450 words`;

    const body = document.getElementById("vocabListBody");
    if (!rows.length) {
      body.innerHTML = `<div class="panel empty-panel" style="grid-column: 1 / -1;"><p class="text-muted">No matching words found.</p></div>`;
      return;
    }

    body.innerHTML = rows
      .map((w, idx) => {
        const cat = primaryCategory(w);
        const isSel = selSet.has(w.id);
        const lvl = getWordLevel(w.id);
        const concealed = hideMeanings && !revealedRowIds.has(w.id);
        const animStyle = withStagger && idx < 24 ? ` style="animation-delay:${idx * 16}ms"` : "";
        const animCls = withStagger && idx < 24 ? " animate-in" : "";

        return `
          <article class="word-tile${animCls} ${isSel ? "is-selected" : ""}" data-tile-id="${w.id}"${animStyle}>
            <div class="tile-top">
              <div class="tile-meta-left">
                <span class="tile-pos pos-c-${cat}">${escapeHtml(w.pos)}</span>
                ${w.restricted ? '<span class="tile-rvl-pill" title="Required for English to Latin">Eng to Lat</span>' : ""}
              </div>
              <div class="tile-controls">
                <button type="button" class="status-pill st-${lvl}" data-cycle-lvl="${w.id}" title="Click to update mastery">
                  <span class="st-dot"></span>${statusLabel(lvl)}
                </button>
                <input type="checkbox" class="row-check" data-sel-id="${w.id}" ${isSel ? "checked" : ""} aria-label="Select ${escapeHtml(w.latin)}" />
              </div>
            </div>

            <div class="tile-latin">${escapeHtml(w.latin)}</div>
            ${w.grammar ? `<div class="tile-grammar">${escapeHtml(w.grammar)}</div>` : ""}

            <div class="tile-meaning-wrap ${concealed ? "is-hidden" : ""}" data-rev-row="${w.id}">
              ${concealed ? "Tap to reveal meaning" : escapeHtml(w.english)}
            </div>
          </article>
        `;
      })
      .join("");
  }

  // ==================== TAB 2: REVISE ====================
  function getRevisePool() {
    if (reviseDeckSource === "due") {
      const due = WORDS.filter((w) => isWordDue(w.id)).map((w) => w.id);
      return due.length ? due : userState.selectedIds.slice();
    }
    if (reviseDeckSource === "weak") {
      return WORDS.filter((w) => { const l = getWordLevel(w.id); return l === 1 || l === 2; }).map((w) => w.id);
    }
    if (reviseDeckSource === "planToday") {
      if (userState.studyPlan && userState.studyPlan.days && userState.studyPlan.days.length) {
        const idx = userState.studyPlan.days.findIndex((x) => !evaluatePlanDayProgress(x).isDone);
        const pickIdx = idx >= 0 ? idx : 0;
        activePlanDayIndex = pickIdx;
        const d = userState.studyPlan.days[pickIdx];
        return Array.from(new Set([...(d.newIds || []), ...(d.reviewIds || [])]));
      }
      return userState.selectedIds.slice();
    }
    if (reviseDeckSource === "restricted") return WORDS.filter((w) => w.restricted).map((w) => w.id);
    if (reviseDeckSource === "all") return WORDS.map((w) => w.id);
    return userState.selectedIds.slice();
  }

  function resetRevisionSession() {
    const pool = getRevisePool();
    const ordered = shuffle(pool).sort((a, b) => getWordLevel(a) - getWordLevel(b));
    revQueue = ordered.map((id) => ({ id, isRetry: false }));
    revInitialTotal = revQueue.length;
    revFirstTryRight = 0;
    revFirstSeen = new Set();
    revMasteredGained = 0;
    revCardRevealed = false;
    revTypeAnswered = false;
    renderReviseView();
  }

  function renderReviseView() {
    updateCounts();
    const pool = getRevisePool();
    document.getElementById("reviseTargetDate").value = userState.targetDate;

    let m3 = 0, m2 = 0, m1 = 0, m0 = 0;
    pool.forEach((id) => {
      const l = getWordLevel(id);
      if (l >= 3) m3++;
      else if (l === 2) m2++;
      else if (l === 1) m1++;
      else m0++;
    });

    const d = Math.max(1, pool.length);
    document.getElementById("revBarMastered").style.width = `${(m3 / d) * 100}%`;
    document.getElementById("revBarLearning").style.width = `${(m2 / d) * 100}%`;
    document.getElementById("revBarMissed").style.width = `${(m1 / d) * 100}%`;
    document.getElementById("revStatMastered").textContent = m3;
    document.getElementById("revStatProgress").textContent = m2;
    document.getElementById("revStatWeak").textContent = m1;
    document.getElementById("revStatUnseen").textContent = m0;
    document.getElementById("revSessionCounter").textContent = `${revQueue.length} card${revQueue.length === 1 ? "" : "s"} left`;

    const left = pool.length - m3;
    const days = daysUntil(userState.targetDate);
    const perDay = left <= 0 ? 0 : Math.ceil(left / days);
    document.getElementById("revisePaceText").textContent =
      pool.length === 0
        ? "Choose words or scan a vocab sheet to start revising."
        : left === 0
        ? `All ${pool.length} words mastered ahead of ${formatDateFriendly(userState.targetDate)}.`
        : `${left} of ${pool.length} words left to master (${perDay} per day for ${formatDateFriendly(userState.targetDate)}).`;

    document.querySelectorAll("#reviseDeckPills .sub-chip").forEach((b) => {
      b.classList.toggle("active", b.dataset.rdeck === reviseDeckSource);
    });
    document.getElementById("modeFlashBtn").classList.toggle("active", reviseMode === "flash");
    document.getElementById("modeTypeBtn").classList.toggle("active", reviseMode === "type");
    document.getElementById("revDirBtn").textContent = reviseDir === "lat2eng" ? "Latin to English" : "English to Latin";

    const emptyBox = document.getElementById("reviseEmptyBox");
    const flashStage = document.getElementById("reviseFlashStage");
    const typeStage = document.getElementById("reviseTypeStage");
    const doneBox = document.getElementById("reviseCompleteBox");

    if (!pool.length) {
      emptyBox.classList.remove("hidden");
      flashStage.classList.add("hidden");
      typeStage.classList.add("hidden");
      doneBox.classList.add("hidden");
      return;
    }
    emptyBox.classList.add("hidden");

    if (!revQueue.length) {
      flashStage.classList.add("hidden");
      typeStage.classList.add("hidden");
      doneBox.classList.remove("hidden");
      const acc = revInitialTotal ? Math.round((revFirstTryRight / revInitialTotal) * 100) : 100;
      document.getElementById("revCompleteTitle").textContent = `Revised ${revInitialTotal} Words (${acc}% First-Try)`;
      document.getElementById("revCompleteSub").textContent = `Saved to ${activeUserMeta.name}'s profile. ${revMasteredGained} newly mastered word${revMasteredGained === 1 ? "" : "s"}.`;
      return;
    }

    doneBox.classList.add("hidden");
    const cur = revQueue[0];
    const w = WORD_BY_ID.get(cur.id);

    if (reviseMode === "flash") {
      flashStage.classList.remove("hidden");
      typeStage.classList.add("hidden");
      document.getElementById("fcWordId").textContent = `Word ${w.id}`;
      document.getElementById("fcWordPos").textContent = w.pos;
      document.getElementById("fcBackPosTag").textContent = w.pos;
      document.getElementById("fcRetryTag").classList.toggle("hidden", !cur.isRetry);

      if (reviseDir === "lat2eng") {
        document.getElementById("fcFrontText").textContent = w.latin;
        document.getElementById("fcFrontSub").textContent = w.grammar || w.pos;
        document.getElementById("fcBackText").textContent = w.english;
        document.getElementById("fcBackMeta").textContent = w.restricted ? "English to Latin List" : "Official Meaning";
        document.getElementById("fcBackLatinEcho").textContent = `${w.latin}${w.grammar ? " (" + w.grammar + ")" : ""}`;
      } else {
        document.getElementById("fcFrontText").textContent = w.english;
        document.getElementById("fcFrontSub").textContent = w.pos;
        document.getElementById("fcBackText").textContent = w.latin;
        document.getElementById("fcBackMeta").textContent = "Official Latin Word";
        document.getElementById("fcBackLatinEcho").textContent = w.grammar || w.pos;
      }

      const scene = document.getElementById("flashcardStage");
      scene.classList.toggle("is-flipped", revCardRevealed);
      document.getElementById("fcRevealRow").classList.toggle("hidden", revCardRevealed);
      document.getElementById("fcGradeRow").classList.toggle("hidden", !revCardRevealed);
    } else {
      flashStage.classList.add("hidden");
      typeStage.classList.remove("hidden");
      document.getElementById("trWordId").textContent = `Word ${w.id}`;
      document.getElementById("trWordPos").textContent = w.pos;
      document.getElementById("trRetryTag").classList.toggle("hidden", !cur.isRetry);

      if (reviseDir === "lat2eng") {
        document.getElementById("trPromptText").textContent = w.latin;
        document.getElementById("trPromptSub").textContent = w.grammar || w.pos;
        document.getElementById("trInput").placeholder = "Type English meaning...";
      } else {
        document.getElementById("trPromptText").textContent = w.english;
        document.getElementById("trPromptSub").textContent = w.pos;
        document.getElementById("trInput").placeholder = "Type Latin word...";
      }

      if (!revTypeAnswered) {
        document.getElementById("trInput").value = "";
        document.getElementById("trInput").disabled = false;
        document.getElementById("trSubmitBtn").disabled = false;
        document.getElementById("trFeedback").classList.add("hidden");
        setTimeout(() => document.getElementById("trInput").focus(), 25);
      }
    }
  }

  let revTransitionLock = false;
  function advanceRevision(outcome) {
    if (!revQueue.length || revTransitionLock) return;

    const finishAdvance = () => {
      const item = revQueue.shift();
      if (!revFirstSeen.has(item.id)) {
        revFirstSeen.add(item.id);
        if (outcome !== "missed") revFirstTryRight++;
      }
      recordWordAttempt(item.id, outcome);

      if (outcome === "missed") {
        revQueue.splice(Math.min(revQueue.length, 3), 0, { id: item.id, isRetry: true });
      }

      if (!revQueue.length && revInitialTotal > 0) {
        userState.revisionLog.unshift({
          date: todayIso(),
          count: revInitialTotal,
          accuracy: Math.round((revFirstTryRight / revInitialTotal) * 100),
          masteredGained: revMasteredGained,
        });
        userState.revisionLog = userState.revisionLog.slice(0, 40);

        // Automatically mark the Study Plan day complete when its revision session finishes
        if (
          activePlanDayIndex !== null &&
          userState.studyPlan &&
          userState.studyPlan.days &&
          userState.studyPlan.days[activePlanDayIndex]
        ) {
          userState.studyPlan.days[activePlanDayIndex].autoCompleted = true;
          userState.studyPlan.days[activePlanDayIndex].completedDate = todayIso();
          activePlanDayIndex = null;
        }
        persistUserState();
        renderStudyPlanView();
      }

      revCardRevealed = false;
      revTypeAnswered = false;
      renderReviseView();

      if (reviseMode === "flash") {
        const scene = document.getElementById("flashcardStage");
        scene.classList.remove("swipe-left", "swipe-right", "card-enter");
        void scene.offsetWidth;
        scene.classList.add("card-enter");
      } else {
        const tc = document.getElementById("typeRecallCard");
        tc.style.animation = "none";
        void tc.offsetWidth;
        tc.style.animation = "";
      }
      revTransitionLock = false;
    };

    if (reviseMode === "flash") {
      revTransitionLock = true;
      const scene = document.getElementById("flashcardStage");
      scene.classList.remove("card-enter", "swipe-left", "swipe-right");
      scene.classList.add(outcome === "missed" ? "swipe-left" : "swipe-right");
      setTimeout(finishAdvance, 230);
    } else {
      finishAdvance();
    }
  }

  // ==================== TAB 3: SAVED EXAMS & WEDNESDAY TEST MAKER ====================
  function showTestsSubView(viewName) {
    // viewName: 'library' | 'maker' | 'wedRunner' | 'examPaper' | 'result'
    clearExamTimer();
    document.getElementById("testsLibraryView").classList.toggle("hidden", viewName !== "library");
    document.getElementById("paperMakerView").classList.toggle("hidden", viewName !== "maker");
    document.getElementById("wedRunnerWrap").classList.toggle("hidden", viewName !== "wedRunner");
    document.getElementById("examPaperWrap").classList.toggle("hidden", viewName !== "examPaper");
    document.getElementById("testResultWrap").classList.toggle("hidden", viewName !== "result");
    document.getElementById("testsHeaderActions").classList.toggle("hidden", viewName !== "library");
  }

  function renderSavedPapersLibrary() {
    const grid = document.getElementById("savedPapersGrid");
    const filtered = savedPapers.filter((p) => paperLibraryFilter === "all" || p.kind === paperLibraryFilter);

    // Sync Study Plan saved-paper dropdown too
    const planSel = document.getElementById("planLoadPaperSelect");
    planSel.innerHTML =
      `<option value="">Load Saved Test / Exam...</option>` +
      savedPapers
        .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${p.wordIds.length} words)</option>`)
        .join("");
    syncCustomDropdown(planSel);

    if (!filtered.length) {
      grid.innerHTML = `
        <div class="empty-panel" style="grid-column: 1 / -1; padding: 28px 16px;">
          <h3 class="panel-title">No prepared papers saved yet</h3>
          <p class="text-muted">Click <strong>+ New Wednesday Test</strong> or <strong>+ New Exam</strong> above to name a paper, attach your vocab (by picking words or scanning a photo), and save it here.</p>
        </div>
      `;
    } else {
      grid.innerHTML = filtered
        .map((p) => {
          const totalW = p.wordIds.length;
          const masteredW = p.wordIds.filter((id) => getWordLevel(id) >= 3).length;
          const pctReady = Math.round((masteredW / Math.max(1, totalW)) * 100);

          // Find user's best/latest score on this saved paper
          const attempts = userState.testHistory.filter((h) => h.paperId === p.id);
          const bestPct = attempts.length ? Math.max(...attempts.map((a) => a.percent)) : null;

          return `
            <article class="paper-card">
              <div class="row-between">
                <div class="btn-row">
                  <span class="tag-pill ${p.kind === "exam" ? "tag-amber" : "tag-blue"}">
                    ${p.kind === "exam" ? "GCSE Exam" : "Wednesday Test"}
                  </span>
                  ${p.shared ? '<span class="tag-pill tag-sage">Shared Class Paper</span>' : ""}
                </div>
                <span class="text-muted">${p.scheduledDate ? formatDateFriendly(p.scheduledDate) : ""}</span>
              </div>

              <h3 class="paper-name">${escapeHtml(p.name)}</h3>
              <div class="paper-meta-line">
                ${totalW} official OCR words${bestPct !== null ? ` &middot; Best score: <strong>${bestPct}%</strong>` : ""}
              </div>

              <div class="paper-readiness">
                <div class="row-between" style="font-size: 13.5px; color: var(--ink-muted);">
                  <span>Your mastery: ${masteredW} / ${totalW}</span>
                  <span>${pctReady}%</span>
                </div>
                <div class="meter-track" style="margin: 0; height: 5px;">
                  <div class="meter-fill fill-sage" style="width: ${pctReady}%"></div>
                </div>
              </div>

              <div class="paper-actions">
                <button type="button" class="btn-primary" data-sit-paper="${escapeHtml(p.id)}">Sit Paper</button>
                <button type="button" class="btn-outline" data-revise-paper="${escapeHtml(p.id)}">Revise</button>
                <button type="button" class="btn-text" data-print-paper="${escapeHtml(p.id)}">Print</button>
                ${
                  p.ownerId === activeUserId
                    ? `<button type="button" class="btn-text" data-edit-paper="${escapeHtml(p.id)}">Edit</button>
                       <button type="button" class="btn-text btn-danger-text" data-del-paper="${escapeHtml(p.id)}">Delete</button>`
                    : ""
                }
              </div>
            </article>
          `;
        })
        .join("");
    }

    renderUserHistory();
  }

  function renderUserHistory() {
    const el = document.getElementById("userHistoryList");
    const entries = [];

    userState.testHistory.forEach((h, idx) => {
      entries.push(`
        <div class="history-row">
          <div>
            <strong>${escapeHtml(h.title)}</strong>
            <span class="tag-pill" style="margin-left: 8px;">${h.kind === "exam" ? "Exam" : "Wednesday Test"}</span>
            <div class="text-muted">${formatDateFriendly(h.date)} &middot; ${h.score} / ${h.total} marks</div>
          </div>
          <div class="btn-row">
            <span class="history-score">${h.percent}%</span>
            ${
              h.missedIds && h.missedIds.length
                ? `<button type="button" class="btn-text" data-hist-revise="${idx}">Revise ${h.missedIds.length} Missed</button>`
                : ""
            }
          </div>
        </div>
      `);
    });

    userState.revisionLog.slice(0, 6).forEach((r) => {
      entries.push(`
        <div class="history-row">
          <div>
            <strong>Revision Session (${r.count} words)</strong>
            <span class="tag-pill" style="margin-left: 8px;">Revision</span>
            <div class="text-muted">${formatDateFriendly(r.date)} &middot; ${r.masteredGained} newly mastered</div>
          </div>
          <span class="history-score" style="color: var(--c-blue);">${r.accuracy}%</span>
        </div>
      `);
    });

    el.innerHTML = entries.length
      ? entries.slice(0, 15).join("")
      : `<p class="text-muted">No completed tests or revision sessions recorded yet for ${escapeHtml(activeUserMeta.name)}.</p>`;
  }

  function openPaperMaker(opts) {
    // opts: { kind, paper?, initialWords? }
    const existing = opts.paper || null;
    makerKind = existing ? existing.kind : opts.kind || "wednesday";
    makerWordIds = existing
      ? existing.wordIds.slice()
      : opts.initialWords
      ? opts.initialWords.slice()
      : userState.selectedIds.slice();

    document.getElementById("makerPaperId").value = existing ? existing.id : "";
    document.getElementById("makerNameInput").value = existing
      ? existing.name
      : makerKind === "wednesday"
      ? `Wednesday Vocab Test (${formatDateFriendly(getUpcomingWednesdayIso())})`
      : "OCR GCSE Latin Vocab Exam";
    document.getElementById("makerDateInput").value = existing
      ? existing.scheduledDate
      : makerKind === "wednesday"
      ? getUpcomingWednesdayIso()
      : addDaysIso(7);
    document.getElementById("makerSharedCheck").checked = existing ? !!existing.shared : activeUserMeta.role === "teacher";

    const cfg = (existing && existing.config) || {};
    document.getElementById("makerWedCount").value = String(cfg.wedCount || 999);
    document.getElementById("makerWedDir").value = cfg.wedDir || "lat2eng";
    document.getElementById("makerWedStyle").value = cfg.wedStyle || "type";

    document.getElementById("makerExamSecA").value = String(cfg.examSecA || 999);
    document.getElementById("makerExamSecB").value = String(cfg.examSecB !== undefined ? cfg.examSecB : 10);
    document.getElementById("makerExamTimer").value = String(cfg.examTimer !== undefined ? cfg.examTimer : 15);

    syncMakerKindUi(!!existing);
    syncAllCustomDropdowns();
    renderMakerWordChips();
    showTestsSubView("maker");
    setTimeout(() => document.getElementById("makerNameInput").focus(), 30);
  }

  function syncMakerKindUi(isEditing) {
    document.getElementById("makerKindWedBtn").classList.toggle("active", makerKind === "wednesday");
    document.getElementById("makerKindExamBtn").classList.toggle("active", makerKind === "exam");
    document.getElementById("makerWedSettings").classList.toggle("hidden", makerKind !== "wednesday");
    document.getElementById("makerExamSettings").classList.toggle("hidden", makerKind !== "exam");
    document.getElementById("makerHeading").textContent = isEditing
      ? `Edit ${makerKind === "exam" ? "GCSE Exam" : "Wednesday Vocab Test"}`
      : `Create New ${makerKind === "exam" ? "GCSE Exam" : "Wednesday Vocab Test"}`;
  }

  function renderMakerWordChips() {
    document.getElementById("makerWordCount").textContent = makerWordIds.length;
    const box = document.getElementById("makerWordChips");
    if (!makerWordIds.length) {
      box.innerHTML = `<span class="text-muted">No words attached yet. Click <strong>Pick from 450 List</strong> or <strong>Scan Photo / File</strong> above.</span>`;
      return;
    }
    box.innerHTML = makerWordIds
      .map((id) => {
        const w = WORD_BY_ID.get(id);
        if (!w) return "";
        return `
          <span class="assigned-chip">
            <strong>${escapeHtml(w.latin)}</strong>
            <span class="text-muted" style="margin:0; font-size: 13px;">${escapeHtml(w.english.split(",")[0])}</span>
            <button type="button" class="chip-x" data-rm-maker-word="${w.id}" aria-label="Remove ${escapeHtml(w.latin)}">&times;</button>
          </span>
        `;
      })
      .join("");
  }

  async function collectAndSaveMakerPaper() {
    const name = document.getElementById("makerNameInput").value.trim();
    if (!name) {
      alert("Please enter a name for this test or exam.");
      return null;
    }
    if (!makerWordIds.length) {
      alert("Attach at least one official OCR word using Pick from 450 List or Scan Photo / File.");
      return null;
    }

    const payload = {
      id: document.getElementById("makerPaperId").value || undefined,
      ownerId: activeUserId,
      shared: document.getElementById("makerSharedCheck").checked,
      kind: makerKind,
      name,
      scheduledDate: document.getElementById("makerDateInput").value || todayIso(),
      wordIds: makerWordIds.slice(),
      config: {
        wedCount: Number(document.getElementById("makerWedCount").value || 999),
        wedDir: document.getElementById("makerWedDir").value,
        wedStyle: document.getElementById("makerWedStyle").value,
        examSecA: Number(document.getElementById("makerExamSecA").value || 999),
        examSecB: Number(document.getElementById("makerExamSecB").value || 0),
        examTimer: Number(document.getElementById("makerExamTimer").value || 0),
      },
    };

    const saved = await savePaperToStore(payload);
    renderSavedPapersLibrary();
    return saved;
  }

  // ---- SITTING A SAVED WEDNESDAY TEST OR EXAM ----
  function buildMcqOptions(word, dir) {
    const same = WORDS.filter((w) => w.id !== word.id && primaryCategory(w) === primaryCategory(word));
    const pool = same.length >= 6 ? same : WORDS.filter((w) => w.id !== word.id);
    const correct = dir === "lat2eng" ? word.english : word.latin;
    const used = new Set([correct]);
    const opts = [correct];
    for (const c of shuffle(pool)) {
      const v = dir === "lat2eng" ? c.english : c.latin;
      if (!used.has(v)) {
        used.add(v);
        opts.push(v);
        if (opts.length === 4) break;
      }
    }
    return shuffle(opts);
  }

  function sitSavedPaper(paper) {
    currentRunningPaper = paper;
    const pool = paper.wordIds.map((id) => WORD_BY_ID.get(id)).filter(Boolean);
    if (!pool.length) return alert("This paper has no words attached.");

    if (paper.kind === "wednesday") {
      const cfg = paper.config || {};
      const count = Number(cfg.wedCount || 999);
      const dirMode = cfg.wedDir || "lat2eng";
      const style = cfg.wedStyle || "type";

      const chosen = shuffle(pool).slice(0, count);
      wedQuestions = chosen.map((w, i) => {
        const dir = dirMode === "mixed" ? (i % 2 === 0 ? "lat2eng" : "eng2lat") : dirMode;
        return { word: w, dir, style, options: style === "mcq" ? buildMcqOptions(w, dir) : [] };
      });
      wedIdx = 0;
      wedScore = 0;
      wedResults = [];
      document.getElementById("wedRunnerTitle").textContent = `${paper.name} (${formatDateFriendly(paper.scheduledDate)})`;
      showTestsSubView("wedRunner");
      renderWedQuestion();
    } else {
      startStructuredExamFromPaper(paper);
    }
  }

  function renderWedQuestion() {
    wedAnswered = false;
    const q = wedQuestions[wedIdx];
    const w = q.word;
    document.getElementById("wedProgressText").textContent = `Question ${wedIdx + 1} of ${wedQuestions.length}`;
    document.getElementById("wedLiveScoreText").textContent = `Score: ${wedScore} / ${wedIdx}`;
    document.getElementById("wedPromptMeta").innerHTML = `
      <span class="tag-pill">#${w.id}</span>
      <span class="tag-pill">${escapeHtml(w.pos)}</span>
      <span class="tag-pill">${q.dir === "lat2eng" ? "Latin to English" : "English to Latin"}</span>
    `;

    if (q.dir === "lat2eng") {
      document.getElementById("wedPromptWord").textContent = w.latin;
      document.getElementById("wedPromptSub").textContent = w.grammar || "";
    } else {
      document.getElementById("wedPromptWord").textContent = w.english;
      document.getElementById("wedPromptSub").textContent = w.pos;
    }

    document.getElementById("wedFeedbackBar").classList.add("hidden");
    const mcq = document.getElementById("wedMcqGrid");
    const form = document.getElementById("wedTypeForm");
    if (q.style === "mcq") {
      mcq.classList.remove("hidden");
      form.classList.add("hidden");
      mcq.innerHTML = q.options
        .map((o) => `<button type="button" class="mcq-btn" data-wopt="${escapeHtml(o)}">${escapeHtml(o)}</button>`)
        .join("");
      mcq.querySelectorAll("[data-wopt]").forEach((b) => {
        b.addEventListener("click", () => submitWedAnswer(b.dataset.wopt, b));
      });
    } else {
      mcq.classList.add("hidden");
      form.classList.remove("hidden");
      const inp = document.getElementById("wedTypeInput");
      inp.value = "";
      inp.disabled = false;
      document.getElementById("wedTypeSubmitBtn").disabled = false;
      setTimeout(() => inp.focus(), 25);
    }
  }

  function submitWedAnswer(ansRaw, clickedBtn) {
    if (wedAnswered) return;
    wedAnswered = true;
    const q = wedQuestions[wedIdx];
    const w = q.word;
    const official = q.dir === "lat2eng" ? w.english : w.latin;
    const ok = q.style === "mcq" ? ansRaw === official : isAnswerCorrect(ansRaw, w, q.dir);
    if (ok) wedScore++;
    recordWordAttempt(w.id, ok ? "known" : "missed");
    wedResults.push({ word: w, dir: q.dir, userAnswer: ansRaw || "(blank)", official, correct: ok });

    if (q.style === "mcq") {
      document.querySelectorAll("#wedMcqGrid .mcq-btn").forEach((b) => {
        b.disabled = true;
        if (b.dataset.wopt === official) b.classList.add("ans-right");
        else if (b === clickedBtn && !ok) b.classList.add("ans-wrong");
      });
    } else {
      document.getElementById("wedTypeInput").disabled = true;
      document.getElementById("wedTypeSubmitBtn").disabled = true;
    }

    document.getElementById("wedLiveScoreText").textContent = `Score: ${wedScore} / ${wedIdx + 1}`;
    document.getElementById("wedFeedbackMsg").textContent = ok
      ? `Correct: ${w.latin} = ${w.english}`
      : `Official OCR answer: ${official}`;
    document.getElementById("wedNextBtn").textContent =
      wedIdx + 1 === wedQuestions.length ? "Finish & Save Result" : "Next Question";
    document.getElementById("wedFeedbackBar").classList.remove("hidden");
  }

  function finishWedRunner() {
    const total = wedResults.length;
    const pct = Math.round((wedScore / Math.max(1, total)) * 100);
    const missedIds = wedResults.filter((r) => !r.correct).map((r) => r.word.id);

    userState.testHistory.unshift({
      id: "att-" + Date.now(),
      paperId: currentRunningPaper ? currentRunningPaper.id : null,
      kind: "wednesday",
      title: currentRunningPaper ? currentRunningPaper.name : "Wednesday Vocab Test",
      date: todayIso(),
      score: wedScore,
      total,
      percent: pct,
      missedIds,
    });
    userState.testHistory = userState.testHistory.slice(0, 60);
    persistUserState();
    showGradedResult(currentRunningPaper ? currentRunningPaper.name : "Wednesday Vocab Test", wedScore, total, wedResults);
  }

  function buildExamSections(paper) {
    const pool = paper.wordIds.map((id) => WORD_BY_ID.get(id)).filter(Boolean);
    const cfg = paper.config || {};
    const secACount = Number(cfg.examSecA || 999);
    const secBCount = Number(cfg.examSecB || 0);

    const shuffled = shuffle(pool);
    const secAWords = shuffled.slice(0, secACount);
    let secBWords = [];
    if (secBCount > 0) {
      const rem = shuffled.slice(secAWords.length);
      const restRem = rem.filter((w) => w.restricted);
      const restAll = pool.filter((w) => w.restricted);
      const src = restRem.length >= secBCount ? restRem : rem.length >= secBCount ? rem : restAll.length ? restAll : pool;
      secBWords = shuffle(src).slice(0, secBCount);
    }

    const secA = secAWords.map((w, i) => ({ qNum: i + 1, section: "A", dir: "lat2eng", word: w }));
    const secB = secBWords.map((w, i) => ({ qNum: secA.length + i + 1, section: "B", dir: "eng2lat", word: w }));
    return { secA, secB, all: [...secA, ...secB] };
  }

  function clearExamTimer() {
    if (examTimerHandle) {
      clearInterval(examTimerHandle);
      examTimerHandle = null;
    }
  }

  function startStructuredExamFromPaper(paper) {
    const built = buildExamSections(paper);
    activeExamSession = { paper, ...built };

    document.getElementById("examPaperTitleHeading").textContent = paper.name;
    document.getElementById("examPaperDateLine").textContent = `${activeUserMeta.name} | ${built.all.length} Marks | ${formatDateFriendly(paper.scheduledDate || todayIso())}`;

    let html = `<div class="exam-section-title">Section A: Translate Latin into English (${built.secA.length} marks)</div>`;
    html += built.secA
      .map(
        (q) => `
        <div class="exam-q-row">
          <span class="row-num">${q.qNum}.</span>
          <div class="exam-q-latin">
            ${escapeHtml(q.word.latin)}
            <span class="exam-q-sub">${escapeHtml(q.word.grammar || q.word.pos)}</span>
          </div>
          <input type="text" class="field-input compact-in" name="eq_${q.qNum}" placeholder="English meaning..." autocomplete="off" />
        </div>
      `
      )
      .join("");

    if (built.secB.length) {
      html += `<div class="exam-section-title">Section B: Translate English into Latin (${built.secB.length} marks)</div>`;
      html += built.secB
        .map(
          (q) => `
          <div class="exam-q-row">
            <span class="row-num">${q.qNum}.</span>
            <div class="exam-q-latin">
              ${escapeHtml(q.word.english)}
              <span class="exam-q-sub">${escapeHtml(q.word.pos)}</span>
            </div>
            <input type="text" class="field-input compact-in" name="eq_${q.qNum}" placeholder="Latin word..." autocomplete="off" />
          </div>
        `
        )
        .join("");
    }
    document.getElementById("examQuestionsContainer").innerHTML = html;

    showTestsSubView("examPaper");

    const mins = Number((paper.config && paper.config.examTimer) || 0);
    const badge = document.getElementById("examTimerBadge");
    if (mins > 0) {
      examSecondsLeft = mins * 60;
      badge.classList.remove("hidden");
      const tick = () => {
        badge.textContent = `${Math.floor(examSecondsLeft / 60)}:${String(examSecondsLeft % 60).padStart(2, "0")}`;
      };
      tick();
      examTimerHandle = setInterval(() => {
        examSecondsLeft--;
        tick();
        if (examSecondsLeft <= 0) {
          clearExamTimer();
          gradeStructuredExam();
        }
      }, 1000);
    } else {
      badge.classList.add("hidden");
    }
  }

  function gradeStructuredExam() {
    clearExamTimer();
    if (!activeExamSession) return;

    const fd = new FormData(document.getElementById("examPaperForm"));
    let score = 0;
    const results = [];

    activeExamSession.all.forEach((q) => {
      const ans = String(fd.get(`eq_${q.qNum}`) || "").trim();
      const ok = isAnswerCorrect(ans, q.word, q.dir);
      const official = q.dir === "lat2eng" ? q.word.english : q.word.latin;
      if (ok) score++;
      recordWordAttempt(q.word.id, ok ? "known" : "missed");
      results.push({ word: q.word, dir: q.dir, userAnswer: ans || "(blank)", official, correct: ok });
    });

    const total = results.length;
    const pct = Math.round((score / Math.max(1, total)) * 100);
    const missedIds = results.filter((r) => !r.correct).map((r) => r.word.id);

    userState.testHistory.unshift({
      id: "att-" + Date.now(),
      paperId: activeExamSession.paper.id,
      kind: "exam",
      title: activeExamSession.paper.name,
      date: todayIso(),
      score,
      total,
      percent: pct,
      missedIds,
    });
    userState.testHistory = userState.testHistory.slice(0, 60);
    persistUserState();
    showGradedResult(activeExamSession.paper.name, score, total, results);
  }

  function showGradedResult(title, score, total, results) {
    const pct = Math.round((score / Math.max(1, total)) * 100);
    lastMissedIds = results.filter((r) => !r.correct).map((r) => r.word.id);

    document.getElementById("resultTypeLabel").textContent = `${title} | Saved for ${activeUserMeta.name}`;
    document.getElementById("resultScoreHeading").textContent = `${score} / ${total} (${pct}%)`;
    document.getElementById("resultGradeLine").textContent = `${gcseGradeEstimate(pct)} | ${lastMissedIds.length} word${lastMissedIds.length === 1 ? "" : "s"} to revise`;
    document.getElementById("reviseMissedFromResultBtn").classList.toggle("hidden", !lastMissedIds.length);

    document.getElementById("resultBreakdownList").innerHTML = results
      .map(
        (r, i) => `
        <div class="breakdown-row ${r.correct ? "is-right" : "is-wrong"}">
          <div>
            <strong>${i + 1}. ${escapeHtml(r.dir === "lat2eng" ? r.word.latin : r.word.english)}</strong>
            <span class="text-muted" style="margin-left: 10px;">Your answer: ${escapeHtml(r.userAnswer)}</span>
          </div>
          <div style="color: ${r.correct ? "var(--c-sage)" : "var(--c-coral)"}; font-weight: 600;">
            ${r.correct ? "Correct" : "Official: " + escapeHtml(r.official)}
          </div>
        </div>
      `
      )
      .join("");

    showTestsSubView("result");
  }

  function printSavedPaper(paper) {
    const sheet = document.getElementById("printableSheet");
    if (paper.kind === "wednesday") {
      const cfg = paper.config || {};
      const pool = shuffle(paper.wordIds.map((id) => WORD_BY_ID.get(id)).filter(Boolean)).slice(0, Number(cfg.wedCount || 999));
      const dirMode = cfg.wedDir || "lat2eng";
      sheet.innerHTML = `
        <div class="print-header">
          <h1>Habs GCSE Vocab List (2028 Exam) | ${escapeHtml(paper.name)}</h1>
          <p><strong>Date:</strong> ${formatDateFriendly(paper.scheduledDate)} &nbsp;&nbsp; <strong>Name:</strong> ________________________ &nbsp;&nbsp; <strong>Form:</strong> _______ &nbsp;&nbsp; <strong>Score:</strong> ____ / ${pool.length}</p>
        </div>
        <table class="print-table">
          <thead><tr><th style="width:7%">#</th><th style="width:43%">Prompt</th><th style="width:50%">Answer</th></tr></thead>
          <tbody>
            ${pool
              .map((w, i) => {
                const dir = dirMode === "mixed" ? (i % 2 === 0 ? "lat2eng" : "eng2lat") : dirMode;
                return `<tr><td>${i + 1}</td><td><strong>${escapeHtml(dir === "lat2eng" ? w.latin : w.english)}</strong> (${escapeHtml(w.pos)})</td><td></td></tr>`;
              })
              .join("")}
          </tbody>
        </table>
        <div class="print-break">
          <div class="print-header"><h1>Teacher Mark Scheme | ${escapeHtml(paper.name)}</h1></div>
          <table class="print-table">
            <thead><tr><th>#</th><th>Latin</th><th>Grammar</th><th>Official OCR Meaning</th></tr></thead>
            <tbody>
              ${pool.map((w, i) => `<tr><td>${i + 1}</td><td><strong>${escapeHtml(w.latin)}</strong></td><td>${escapeHtml(w.grammar)} (${escapeHtml(w.pos)})</td><td>${escapeHtml(w.english)}</td></tr>`).join("")}
            </tbody>
          </table>
        </div>
      `;
    } else {
      const built = buildExamSections(paper);
      const mins = Number((paper.config && paper.config.examTimer) || 0);
      sheet.innerHTML = `
        <div class="print-header">
          <h1>Habs GCSE Vocab List (2028 Exam) | ${escapeHtml(paper.name)}</h1>
          <p><strong>Total Marks:</strong> ${built.all.length} &nbsp;&nbsp; ${mins ? `<strong>Time Allowed:</strong> ${mins} minutes &nbsp;&nbsp;` : ""} <strong>Name:</strong> __________________________</p>
        </div>
        <h3>Section A: Latin to English (${built.secA.length} marks)</h3>
        <table class="print-table">
          <thead><tr><th style="width:7%">#</th><th style="width:43%">Latin Word &amp; Form</th><th style="width:50%">English Meaning</th></tr></thead>
          <tbody>
            ${built.secA.map((q) => `<tr><td>${q.qNum}</td><td><strong>${escapeHtml(q.word.latin)}</strong> (${escapeHtml(q.word.grammar || q.word.pos)})</td><td></td></tr>`).join("")}
          </tbody>
        </table>
        ${
          built.secB.length
            ? `<h3>Section B: English to Latin (${built.secB.length} marks)</h3>
               <table class="print-table">
                 <thead><tr><th style="width:7%">#</th><th style="width:43%">English Meaning</th><th style="width:50%">Latin Word</th></tr></thead>
                 <tbody>
                   ${built.secB.map((q) => `<tr><td>${q.qNum}</td><td><strong>${escapeHtml(q.word.english)}</strong> (${escapeHtml(q.word.pos)})</td><td></td></tr>`).join("")}
                 </tbody>
               </table>`
            : ""
        }
        <div class="print-break">
          <div class="print-header"><h1>Official Mark Scheme | ${escapeHtml(paper.name)}</h1></div>
          <table class="print-table">
            <thead><tr><th>#</th><th>Section</th><th>Latin</th><th>Official OCR Meaning</th></tr></thead>
            <tbody>
              ${built.all.map((q) => `<tr><td>${q.qNum}</td><td>${q.section}</td><td><strong>${escapeHtml(q.word.latin)}</strong></td><td>${escapeHtml(q.word.english)}</td></tr>`).join("")}
            </tbody>
          </table>
        </div>
      `;
    }
    window.print();
  }

  // ==================== TAB 4: STUDY PLAN ====================
  function buildStudyPlan(wordIds, targetDateStr) {
    const clean = Array.from(new Set(wordIds)).sort((a, b) => a - b);
    const totalDays = daysUntil(targetDateStr);
    const unmastered = clean.filter((id) => getWordLevel(id) < 3);
    const mastered = clean.filter((id) => getWordLevel(id) >= 3);

    const learnDays = totalDays >= 3 && unmastered.length > 0 ? totalDays - 1 : totalDays;
    const queue = unmastered.length ? unmastered : clean;
    const perDay = Math.max(1, Math.ceil(queue.length / learnDays));

    const days = [];
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    let cursor = 0;
    const seen = [...mastered];

    for (let d = 0; d < totalDays; d++) {
      const dt = new Date(start);
      dt.setDate(start.getDate() + d);
      const iso = toIsoDate(dt);
      const isSafety = totalDays >= 3 && d === totalDays - 1 && cursor >= queue.length;
      const slice = isSafety ? [] : queue.slice(cursor, cursor + perDay);
      cursor += slice.length;
      const revPool = seen.filter((id) => !slice.includes(id));
      const revSlice = isSafety ? clean.slice(0, 25) : revPool.slice(Math.max(0, revPool.length - 6));
      seen.push(...slice);

      if (slice.length || revSlice.length || d === 0) {
        days.push({ dayNum: days.length + 1, dateStr: iso, isSafety, newIds: slice, reviewIds: revSlice, done: false });
      }
    }
    return { targetDate: targetDateStr, wordIds: clean, days };
  }

  function evaluatePlanDayProgress(day) {
    const allIds = Array.from(new Set([...(day.newIds || []), ...(day.reviewIds || [])]));
    const total = allIds.length;
    if (total === 0) {
      return { total: 0, doneCount: 0, pct: 0, isDone: !!day.autoCompleted, state: day.autoCompleted ? "done" : "upcoming" };
    }

    let doneCount = 0;
    allIds.forEach((id) => {
      const st = getWordStat(id);
      if (day.isSafety) {
        // Safety review day requires a recall on or after the day's scheduled date (or full day session)
        if (st.lastRevisedDate && st.lastRevisedDate >= (day.dateStr || todayIso()) && (st.level || 0) >= 2) {
          doneCount++;
        }
      } else {
        // Normal learning day counts a word as revised once recalled at Learning (2) or Mastered (3)
        if ((st.level || 0) >= 2 && (st.correct || 0) >= 1) {
          doneCount++;
        }
      }
    });

    const isDone = !!day.autoCompleted || doneCount >= total;
    if (isDone) doneCount = total;
    const pct = Math.round((doneCount / total) * 100);
    const state = isDone
      ? "done"
      : doneCount > 0
      ? "progress"
      : day.dateStr <= todayIso()
      ? "due"
      : "upcoming";

    return { total, doneCount, pct, isDone, state };
  }

  function renderStudyPlanView() {
    document.getElementById("planSelectedCount").textContent = `${userState.selectedIds.length} words`;
    document.getElementById("planTargetDate").value = userState.targetDate;
    const area = document.getElementById("planResultArea");
    const plan = userState.studyPlan;
    if (!plan || !plan.wordIds || !plan.wordIds.length) {
      area.classList.add("hidden");
      return;
    }

    area.classList.remove("hidden");
    const total = plan.wordIds.length;
    const mastered = plan.wordIds.filter((id) => getWordLevel(id) >= 3).length;
    const left = Math.max(0, total - mastered);
    const dLeft = daysUntil(plan.targetDate);
    const learnDays = dLeft >= 3 && left > 0 ? dLeft - 1 : dLeft;
    const pace = left === 0 ? 0 : Math.ceil(left / learnDays);

    document.getElementById("planStatTotal").textContent = total;
    document.getElementById("planStatMastered").textContent = mastered;
    document.getElementById("planStatLeft").textContent = left;
    document.getElementById("planStatPace").textContent = left === 0 ? "Ready" : `${pace} / day`;

    const completedDaysCount = plan.days.filter((d) => evaluatePlanDayProgress(d).isDone).length;
    document.getElementById("planAdviceLine").textContent =
      left === 0
        ? `All ${total} words mastered ahead of ${formatDateFriendly(plan.targetDate)} (${completedDaysCount} of ${plan.days.length} revision days automatically completed).`
        : `${completedDaysCount} of ${plan.days.length} days completed automatically. Target ${formatDateFriendly(plan.targetDate)}: learn ${pace} word${pace === 1 ? "" : "s"} per day across ${learnDays} day${learnDays === 1 ? "" : "s"}${dLeft >= 3 ? ", with the final day kept as a safety check" : ""}.`;

    document.getElementById("planDaysList").innerHTML = plan.days
      .map((day, idx) => {
        const prog = evaluatePlanDayProgress(day);
        const ids = day.newIds.length ? day.newIds : day.reviewIds;
        const preview = ids.slice(0, 7).map((id) => WORD_BY_ID.get(id)).filter(Boolean);
        const extra = ids.length - preview.length;

        const statusBadge =
          prog.state === "done"
            ? `<span class="tag-pill tag-sage">Completed${day.completedDate ? " (" + formatDateFriendly(day.completedDate) + ")" : ""}</span>`
            : prog.state === "progress"
            ? `<span class="tag-pill tag-blue">In Progress (${prog.doneCount}/${prog.total})</span>`
            : prog.state === "due"
            ? `<span class="tag-pill tag-amber">Due Today</span>`
            : `<span class="tag-pill">Upcoming</span>`;

        const btnLabel =
          prog.state === "done" ? "Revise Again" : prog.state === "progress" ? "Continue Day" : "Revise Day";

        return `
          <div class="day-card ${prog.isDone ? "day-done" : ""}">
            <div class="row-between">
              <strong class="panel-title">Day ${day.dayNum}${day.isSafety ? " Safety Check" : ""}</strong>
              <span class="tag-pill">${formatDateFriendly(day.dateStr)}</span>
            </div>
            <div class="row-between">
              <span class="text-muted" style="margin:0;">${day.isSafety ? `Final recall check (${day.reviewIds.length} words)` : `${day.newIds.length} new${day.reviewIds.length ? ` + ${day.reviewIds.length} review` : ""}`}</span>
              ${statusBadge}
            </div>
            <div class="meter-track" style="margin: 2px 0; height: 5px;">
              <div class="meter-fill ${prog.isDone ? "fill-sage" : "fill-blue"}" style="width: ${prog.pct}%"></div>
            </div>
            <div class="chip-group">
              ${preview.map((w) => `<span class="word-chip-sm">${escapeHtml(w.latin)}</span>`).join("")}
              ${extra > 0 ? `<span class="word-chip-sm">+${extra}</span>` : ""}
            </div>
            <div class="btn-row" style="margin-top: auto;">
              <button type="button" class="${prog.isDone ? "btn-text" : "btn-outline"}" data-plan-revise="${idx}">${btnLabel}</button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  // ==================== ENHANCED PHOTO & FILE ANALYSER MODAL ====================
  function openPhotoAnalyser(context) {
    analyserContext = context;
    analyserMatches = [];
    document.getElementById("analyserPasteInput").value = "";
    document.getElementById("analyserQuickAddInput").value = "";
    document.getElementById("analyserQuickSuggestions").classList.add("hidden");
    document.getElementById("analyserStatusLine").classList.add("hidden");
    document.getElementById("analyserReviewGrid").classList.add("hidden");
    document.getElementById("analyserImgWrap").classList.add("hidden");
    document.getElementById("analyserRawText").textContent = "";
    updateAnalyserConfirmBtn();
    document.getElementById("photoAnalyserModal").classList.remove("hidden");
  }

  function setAnalyserStatus(msg) {
    const el = document.getElementById("analyserStatusLine");
    el.textContent = msg;
    el.classList.remove("hidden");
  }

  function updateAnalyserConfirmBtn() {
    const checkedCount = analyserMatches.filter((m) => m.checked).length;
    document.getElementById("analyserMatchedCount").textContent = checkedCount;
    const btn = document.getElementById("analyserConfirmBtn");
    btn.textContent = `Confirm ${checkedCount} Word${checkedCount === 1 ? "" : "s"}`;
    btn.disabled = checkedCount === 0;
  }

  function renderAnalyserMatches() {
    updateAnalyserConfirmBtn();
    const list = document.getElementById("analyserMatchesList");
    if (!analyserMatches.length) {
      list.innerHTML = `<div class="empty-panel" style="padding: 20px;"><p class="text-muted">No official OCR GCSE words detected yet. You can also add words manually above.</p></div>`;
      return;
    }

    const badgeText = (m) => {
      if (m.matchType === "exact") return { cls: "mb-exact", txt: "Exact" };
      if (m.matchType === "grammar") return { cls: "mb-grammar", txt: `Form: ${m.matchedToken}` };
      if (m.matchType === "english") return { cls: "mb-grammar", txt: `Eng: ${m.matchedToken}` };
      if (m.matchType === "fuzzy") return { cls: "mb-fuzzy", txt: `Smart match (${m.matchedToken})` };
      return { cls: "mb-manual", txt: "Added" };
    };

    list.innerHTML = analyserMatches
      .map((m, idx) => {
        const w = WORD_BY_ID.get(m.id);
        if (!w) return "";
        const b = badgeText(m);
        return `
          <label class="match-row">
            <input type="checkbox" class="row-check" data-am-idx="${idx}" ${m.checked ? "checked" : ""} />
            <span class="row-num">#${w.id}</span>
            <strong style="font-size: 16.5px; color: #ffffff;">${escapeHtml(w.latin)}</strong>
            <span class="text-muted" style="margin:0;">${escapeHtml(w.english)}</span>
            <span class="match-badge ${b.cls}">${escapeHtml(b.txt)}</span>
          </label>
        `;
      })
      .join("");
  }

  async function processUploadedFileInAnalyser(file) {
    if (!file) return;
    setAnalyserStatus(`Analysing ${file.name} with multi-pass Latin OCR...`);

    // Show image preview immediately if image
    const imgWrap = document.getElementById("analyserImgWrap");
    const imgEl = document.getElementById("analyserPreviewImg");
    const isImage = /\.(png|jpg|jpeg|webp|bmp|heic)$/i.test(file.name);

    const dataBase64 = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = reject;
      r.readAsDataURL(file);
    });

    if (isImage && !/\.heic$/i.test(file.name)) {
      imgEl.src = dataBase64;
      imgWrap.classList.remove("hidden");
    } else {
      imgWrap.classList.add("hidden");
    }

    let result = null;
    try {
      const resp = await fetch("/api/extract-vocab", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: file.name, dataBase64 }),
      });
      if (resp.ok) result = await resp.json();
    } catch (_) {}

    // Client-side Tesseract fallback ONLY if server returned 0 words for a browser-readable image
    if ((!result || !result.ok || !result.count) && isImage && !/\.heic$/i.test(file.name)) {
      try {
        setAnalyserStatus("Running enhanced browser OCR scan...");
        if (!window.Tesseract) {
          await new Promise((resolve, reject) => {
            const s = document.createElement("script");
            s.src = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
            s.onload = resolve;
            s.onerror = reject;
            document.head.appendChild(s);
          });
        }
        const tess = await window.Tesseract.recognize(file, "eng");
        const rawTxt = tess?.data?.text || "";
        const resp2 = await fetch("/api/extract-vocab", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: rawTxt }),
        });
        if (resp2.ok) result = await resp2.json();
      } catch (_) {}
    }

    document.getElementById("analyserReviewGrid").classList.remove("hidden");
    if (result && result.ok) {
      document.getElementById("analyserRawText").textContent = result.rawText || "(No raw text returned)";
      analyserMatches = (result.matches || []).map((m) => ({ ...m, checked: true }));
      setAnalyserStatus(
        analyserMatches.length
          ? `Found ${analyserMatches.length} official 2028 OCR GCSE word${analyserMatches.length === 1 ? "" : "s"}. Review, tick/untick, or add any missed words below.`
          : "Scan completed, but no official OCR words matched. Inspect the raw scanned text or add words manually below."
      );
      renderAnalyserMatches();
    } else {
      setAnalyserStatus("Could not read that file. Make sure the local server is running.");
    }
  }

  async function processPastedTextInAnalyser(text) {
    if (!text.trim()) return;
    setAnalyserStatus("Matching official OCR GCSE words...");
    document.getElementById("analyserImgWrap").classList.add("hidden");
    let result = null;
    try {
      const resp = await fetch("/api/extract-vocab", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (resp.ok) result = await resp.json();
    } catch (_) {}

    document.getElementById("analyserReviewGrid").classList.remove("hidden");
    if (result && result.ok) {
      document.getElementById("analyserRawText").textContent = result.rawText || text;
      analyserMatches = (result.matches || []).map((m) => ({ ...m, checked: true }));
      setAnalyserStatus(`Matched ${analyserMatches.length} official OCR GCSE word${analyserMatches.length === 1 ? "" : "s"}.`);
      renderAnalyserMatches();
    }
  }

  function applyVerifiedIdsToContext(ids, label) {
    const clean = Array.from(new Set(ids)).sort((a, b) => a - b);
    if (!clean.length) return;

    if (analyserContext === "maker") {
      makerWordIds = Array.from(new Set([...makerWordIds, ...clean])).sort((a, b) => a - b);
      renderMakerWordChips();
      return;
    }

    userState.selectedIds = clean;
    if (analyserContext === "revise") {
      reviseDeckSource = "selected";
      const notice = document.getElementById("reviseNotice");
      notice.textContent = `Loaded ${clean.length} verified OCR words from ${label}.`;
      notice.classList.remove("hidden");
      resetRevisionSession();
    } else if (analyserContext === "plan") {
      userState.studyPlan = buildStudyPlan(clean, userState.targetDate);
    }
    persistUserState();
    refreshAllViews();
  }

  // ==================== CUSTOM ANIMATED DROPDOWNS ====================
  const customDropdownMap = new Map();

  function closeAllCustomDropdowns(exceptWrap) {
    document.querySelectorAll(".cdd-wrap.is-open").forEach((w) => {
      if (w !== exceptWrap) {
        w.classList.remove("is-open");
        const m = w.querySelector(".cdd-menu");
        if (m) m.classList.add("hidden");
        const t = w.querySelector(".cdd-trigger");
        if (t) t.setAttribute("aria-expanded", "false");
      }
    });
  }

  function syncCustomDropdown(selectEl) {
    if (!selectEl) return;
    const entry = customDropdownMap.get(selectEl);
    if (!entry) return;
    const { triggerLabel, menu } = entry;
    const opts = Array.from(selectEl.options);
    const activeOpt = opts.find((o) => o.value === selectEl.value) || opts[0];
    triggerLabel.textContent = activeOpt ? activeOpt.textContent : "";

    menu.innerHTML = opts
      .map((o) => {
        const isSel = o.value === selectEl.value;
        return `
          <button type="button" class="cdd-option ${isSel ? "is-selected" : ""}" data-cdd-val="${escapeHtml(o.value)}">
            <span>${escapeHtml(o.textContent)}</span>
            ${
              isSel
                ? `<svg class="cdd-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>`
                : ""
            }
          </button>
        `;
      })
      .join("");
  }

  function syncAllCustomDropdowns() {
    customDropdownMap.forEach((_v, sel) => syncCustomDropdown(sel));
  }

  function initCustomDropdowns() {
    document.querySelectorAll("select.field-select").forEach((sel) => {
      if (customDropdownMap.has(sel)) return;
      const wrap = document.createElement("div");
      wrap.className = "cdd-wrap" + (sel.classList.contains("full-w") ? " cdd-full" : "");

      const trigger = document.createElement("button");
      trigger.type = "button";
      trigger.className = "cdd-trigger";
      trigger.setAttribute("aria-haspopup", "listbox");
      trigger.setAttribute("aria-expanded", "false");

      const triggerLabel = document.createElement("span");
      triggerLabel.className = "cdd-label";

      const chev = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      chev.setAttribute("class", "cdd-chevron");
      chev.setAttribute("viewBox", "0 0 24 24");
      chev.setAttribute("fill", "none");
      chev.setAttribute("stroke", "currentColor");
      chev.setAttribute("stroke-width", "2.2");
      chev.innerHTML = '<polyline points="6 9 12 15 18 9"></polyline>';

      trigger.appendChild(triggerLabel);
      trigger.appendChild(chev);

      const menu = document.createElement("div");
      menu.className = "cdd-menu hidden";
      menu.setAttribute("role", "listbox");

      sel.parentNode.insertBefore(wrap, sel);
      wrap.appendChild(sel);
      sel.classList.add("cdd-native-hidden");
      sel.tabIndex = -1;
      wrap.appendChild(trigger);
      wrap.appendChild(menu);

      customDropdownMap.set(sel, { wrap, trigger, triggerLabel, menu });
      syncCustomDropdown(sel);

      trigger.addEventListener("click", (e) => {
        e.stopPropagation();
        const willOpen = !wrap.classList.contains("is-open");
        closeAllCustomDropdowns(wrap);
        wrap.classList.toggle("is-open", willOpen);
        menu.classList.toggle("hidden", !willOpen);
        trigger.setAttribute("aria-expanded", String(willOpen));
      });

      menu.addEventListener("click", (e) => {
        const optBtn = e.target.closest("[data-cdd-val]");
        if (!optBtn) return;
        sel.value = optBtn.dataset.cddVal;
        syncCustomDropdown(sel);
        wrap.classList.remove("is-open");
        menu.classList.add("hidden");
        trigger.setAttribute("aria-expanded", "false");
        sel.dispatchEvent(new Event("change", { bubbles: true }));
      });
    });

    document.addEventListener("click", (e) => {
      if (!e.target.closest(".cdd-wrap")) closeAllCustomDropdowns(null);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeAllCustomDropdowns(null);
    });
  }

  // ==================== WORD PICKER & HABS ACCOUNT MODALS ====================
  function openPickerModal(ctx) {
    pickerContext = ctx;
    pickerTempSet = new Set(ctx === "maker" ? makerWordIds : userState.selectedIds);
    document.getElementById("pickerSearchInput").value = "";
    const posSel = document.getElementById("pickerPosSelect");
    posSel.value = "all";
    syncCustomDropdown(posSel);
    document.getElementById("wordPickerModal").classList.remove("hidden");
    renderPickerList();
  }

  function getFilteredPickerWords() {
    const q = stripMacrons(document.getElementById("pickerSearchInput").value || "").trim().toLowerCase();
    const pos = document.getElementById("pickerPosSelect").value;
    return WORDS.filter((w) => {
      if (pos === "restricted" && !w.restricted) return false;
      if (pos !== "all" && pos !== "restricted" && !(w.categories || []).includes(pos)) return false;
      if (q && !stripMacrons(`${w.id} ${w.latin} ${w.grammar} ${w.pos} ${w.english}`).toLowerCase().includes(q)) return false;
      return true;
    });
  }

  function renderPickerList() {
    document.getElementById("pickerModalCount").textContent = pickerTempSet.size;
    document.getElementById("pickerWordsList").innerHTML = getFilteredPickerWords()
      .map(
        (w) => `
        <label class="picker-row">
          <input type="checkbox" class="row-check" data-pk-id="${w.id}" ${pickerTempSet.has(w.id) ? "checked" : ""} />
          <span class="row-num">${w.id}</span>
          <strong style="min-width: 120px; color: #ffffff;">${escapeHtml(w.latin)}</strong>
          <span class="text-muted" style="margin:0; min-width: 96px;">${escapeHtml(w.pos)}</span>
          <span>${escapeHtml(w.english)}</span>
        </label>
      `
      )
      .join("");
  }

  let pendingVerifyEmail = "";

  async function renderUsersModal() {
    const isSignedIn = !!activeUserMeta.verified;
    document.getElementById("signedInAccountPanel").classList.toggle("hidden", !isSignedIn);
    document.getElementById("authRequestForm").classList.toggle("hidden", isSignedIn);
    document.getElementById("mailConfigDrawer").classList.toggle("hidden", isPublicMode);

    if (isSignedIn) {
      const mCnt = Object.values(userState.wordStats).filter((s) => (s.level || 0) >= 3).length;
      document.getElementById("signedInName").textContent = `${activeUserMeta.name} (${activeUserMeta.role === "teacher" ? "Teacher" : "Student"})`;
      document.getElementById("signedInEmailBadge").textContent = activeUserMeta.email || "";
      document.getElementById("signedInStatsLine").textContent = `Mastered: ${mCnt}/450 · Revision sessions: ${userState.revisionLog.length} · Tests sat: ${userState.testHistory.length}`;
    }

    const teacherSec = document.getElementById("teacherClassSection");
    if (isSignedIn && activeUserMeta.role === "teacher") {
      teacherSec.classList.remove("hidden");
      try {
        const r = await fetch("/api/class-progress", { headers: authHeaders() });
        const d = await r.json();
        const rows = (d && d.ok && d.users) || [];
        document.getElementById("usersDirectoryList").innerHTML = rows.length
          ? rows
              .map(
                (u) => `
                <div class="user-card ${u.id === activeUserId ? "active-u" : ""}">
                  <div>
                    <strong>${escapeHtml(u.name)}</strong>
                    <span class="tag-pill" style="margin-left: 8px;">${u.role === "teacher" ? "Teacher" : "Student"}</span>
                    <span class="tag-pill tag-sage" style="margin-left: 6px;">${escapeHtml(u.email)}</span>
                    <div class="text-muted">Mastered: ${u.masteredCount}/450 &middot; Revisions: ${u.sessionsDone} &middot; Papers sat: ${u.testsTaken} &middot; Latest: ${u.lastScore != null ? u.lastScore + "%" : "None"}</div>
                  </div>
                </div>
              `
              )
              .join("")
          : `<p class="text-muted">No verified student accounts yet.</p>`;
      } catch (_) {}
    } else {
      teacherSec.classList.add("hidden");
    }
  }

  // ==================== ANIMATION HELPERS ====================
  function positionNavIndicator() {
    const nav = document.getElementById("primaryNav");
    const active = nav ? nav.querySelector(".nav-item.active") : null;
    const ind = document.getElementById("navIndicator");
    if (!nav || !active || !ind) return;
    ind.style.left = `${active.offsetLeft}px`;
    ind.style.width = `${active.offsetWidth}px`;
  }

  function spawnClickRipple(e) {
    const target = e.target.closest(".btn-primary, .btn-outline, .chip, .sub-chip, .seg-item, .mcq-btn, .profile-btn, .status-pill, .cdd-trigger");
    if (!target) return;
    const rect = target.getBoundingClientRect();
    const size = Math.max(rect.width, rect.height) * 0.75;
    const ripple = document.createElement("span");
    ripple.className = "click-ripple";
    ripple.style.width = `${size}px`;
    ripple.style.height = `${size}px`;
    ripple.style.left = `${e.clientX - rect.left}px`;
    ripple.style.top = `${e.clientY - rect.top}px`;
    target.appendChild(ripple);
    setTimeout(() => ripple.remove(), 520);
  }

  // ==================== NAVIGATION & EVENT BINDINGS ====================
  function switchTab(tab) {
    activeTab = tab;
    clearExamTimer();
    document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    document.querySelectorAll(".page-view").forEach((v) => v.classList.toggle("active", v.id === `tab-${tab}`));
    requestAnimationFrame(positionNavIndicator);
    updateCounts();
    if (tab === "vocab") renderVocabList(true);
    if (tab === "revise") renderReviseView();
    if (tab === "tests") {
      showTestsSubView("library");
      renderSavedPapersLibrary();
    }
    if (tab === "plan") renderStudyPlanView();
  }

  function refreshAllViews() {
    renderVocabList();
    renderReviseView();
    renderSavedPapersLibrary();
    renderStudyPlanView();
    syncAllCustomDropdowns();
  }

  function initRules() {
    const s = PAYLOAD.syllabus || {};
    document.getElementById("syllabusDefinedNote").textContent = s.definedNote || "";
    document.getElementById("syllabusRestrictedNote").textContent = s.restrictedNote || "";
    document.getElementById("syllabusGlossNote").textContent = s.glossNote || "";
    document.getElementById("syllabusExpectedList").innerHTML = (s.expectedForms || [])
      .map((x) => `<li>${escapeHtml(x)}</li>`)
      .join("");
  }

  function bindEvents() {
    document.querySelectorAll(".nav-item").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));

    // Quiet Terms & Data Policy modal
    const openTerms = () => document.getElementById("termsModal").classList.remove("hidden");
    document.getElementById("openTermsFooterBtn").addEventListener("click", openTerms);
    document.getElementById("openTermsFromAuthBtn").addEventListener("click", (e) => {
      e.preventDefault();
      openTerms();
    });
    document.getElementById("closeTermsModalBtn").addEventListener("click", () => {
      document.getElementById("termsModal").classList.add("hidden");
    });
    document.getElementById("acceptTermsAndCloseBtn").addEventListener("click", () => {
      document.getElementById("authTermsCheckbox").checked = true;
      document.getElementById("termsModal").classList.add("hidden");
    });

    // Habs Email Login & Accounts modal
    const resetAuthForms = () => {
      document.getElementById("authRequestForm").classList.remove("hidden");
      document.getElementById("authVerifyPanel").classList.add("hidden");
      document.getElementById("authErrorLine").classList.add("hidden");
      document.getElementById("authVerifyError").classList.add("hidden");
      document.getElementById("emailPreviewFrame").classList.add("hidden");
    };

    let mailPreset = "gmail";

    async function refreshMailConfigUi() {
      try {
        const r = await fetch("/api/mail-config");
        if (!r.ok) return;
        const d = await r.json();
        if (!d.ok || !d.config) return;
        const c = d.config;
        const statusLbl = document.getElementById("mailStatusLabel");
        if (c.configured) {
          statusLbl.textContent = `Connected (${c.host})`;
          statusLbl.style.color = "var(--c-sage)";
        } else {
          statusLbl.textContent = "Not Connected (Preview Mode)";
          statusLbl.style.color = "var(--c-amber)";
        }
        if (c.host) document.getElementById("mailHostInput").value = c.host;
        if (c.user) document.getElementById("mailUserInput").value = c.user;
      } catch (_) {}
    }

    document.querySelectorAll("[data-mail-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        mailPreset = btn.dataset.mailPreset;
        document.querySelectorAll("[data-mail-preset]").forEach((b) => b.classList.toggle("active", b === btn));
        const isResend = mailPreset === "resend";
        document.getElementById("mailSmtpFields").classList.toggle("hidden", isResend);
        document.getElementById("mailResendFields").classList.toggle("hidden", !isResend);
        if (mailPreset === "gmail") {
          document.getElementById("mailHostInput").value = "smtp.gmail.com";
          document.getElementById("mailUserInput").placeholder = "yourname@gmail.com";
          document.getElementById("mailPassInput").placeholder = "16-character Google App Password";
        } else if (mailPreset === "outlook") {
          document.getElementById("mailHostInput").value = "smtp.office365.com";
          document.getElementById("mailUserInput").placeholder = "yourname@habselstree.org.uk";
          document.getElementById("mailPassInput").placeholder = "SMTP password / app password";
        }
      });
    });

    document.getElementById("mailConfigForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const msgEl = document.getElementById("mailConfigMsg");
      const btn = document.getElementById("saveMailConfigBtn");
      btn.disabled = true;
      btn.textContent = "Saving...";
      try {
        const body =
          mailPreset === "resend"
            ? {
                provider: "resend",
                resendApiKey: document.getElementById("mailResendKeyInput").value.trim(),
                fromEmail: document.getElementById("mailResendFromInput").value.trim(),
              }
            : {
                provider: "smtp",
                host: document.getElementById("mailHostInput").value.trim(),
                port: "587",
                user: document.getElementById("mailUserInput").value.trim(),
                password: document.getElementById("mailPassInput").value.trim(),
                fromEmail: document.getElementById("mailUserInput").value.trim(),
              };

        const r = await fetch("/api/mail-config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const d = await r.json();
        if (!r.ok || !d.ok) throw new Error(d.error || "Could not save mail settings.");
        msgEl.textContent = `Saved! Verification emails from Habs Classics App will now deliver directly via ${d.config.host}.`;
        msgEl.style.color = "var(--c-sage)";
        document.getElementById("mailPassInput").value = "";
        document.getElementById("mailResendKeyInput").value = "";
        await refreshMailConfigUi();
      } catch (err) {
        msgEl.textContent = err.message || "Could not save settings.";
        msgEl.style.color = "var(--c-coral)";
      } finally {
        btn.disabled = false;
        btn.textContent = "Save Email Sender";
      }
    });

    const openUsers = () => {
      resetAuthForms();
      document.getElementById("usersModal").classList.remove("hidden");
      renderUsersModal();
      refreshMailConfigUi();
    };
    document.getElementById("openUsersModalBtn").addEventListener("click", openUsers);
    document.getElementById("openUsersFromHistoryBtn").addEventListener("click", openUsers);
    document.getElementById("closeUsersModalBtn").addEventListener("click", () => document.getElementById("usersModal").classList.add("hidden"));
    document.getElementById("authChangeEmailBtn").addEventListener("click", resetAuthForms);

    document.getElementById("authRequestForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = document.getElementById("authErrorLine");
      errEl.classList.add("hidden");

      const email = document.getElementById("authEmailInput").value.trim().toLowerCase();
      const name = document.getElementById("authNameInput").value.trim();
      const role = document.getElementById("authRoleSelect").value;
      const acceptedTerms = document.getElementById("authTermsCheckbox").checked;

      if (!email.endsWith("@habselstree.org.uk")) {
        errEl.textContent = "Please use your official @habselstree.org.uk email address.";
        errEl.classList.remove("hidden");
        return;
      }
      if (!acceptedTerms) {
        errEl.textContent = "Please tick the Terms & Data Policy box to continue.";
        errEl.classList.remove("hidden");
        return;
      }

      const sendBtn = document.getElementById("authSendCodeBtn");
      sendBtn.disabled = true;
      sendBtn.textContent = "Sending...";

      try {
        const r = await fetch("/api/auth/request-code", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, name, role, acceptedTerms }),
        });
        const data = await r.json();
        if (!r.ok || !data.ok) {
          throw new Error(data.error || "Could not send verification email.");
        }

        pendingVerifyEmail = data.email;
        document.getElementById("authRequestForm").classList.add("hidden");
        document.getElementById("authVerifyPanel").classList.remove("hidden");
        document.getElementById("authCodeInput").value = "";

        const sub = document.getElementById("authVerifySubtitle");
        const prevSec = document.getElementById("emailPreviewSection");
        const prevFrame = document.getElementById("emailPreviewFrame");
        const prevBtn = document.getElementById("toggleEmailPreviewBtn");

        if (data.deliveryMode === "live_email" || data.deliveryMode === "smtp") {
          sub.textContent = `Sent! Check your ${data.email} inbox for the personalised email from Habs Classics App.`;
          prevSec.classList.add("hidden");
        } else {
          sub.textContent = `Connect Gmail or Resend below to send directly to ${data.email}. For now, you can inspect the email preview below.`;
          prevFrame.srcdoc = data.previewHtml || "";
          prevFrame.classList.remove("hidden");
          prevBtn.textContent = "Hide Email Preview";
          prevSec.classList.remove("hidden");
        }
        setTimeout(() => document.getElementById("authCodeInput").focus(), 40);
      } catch (err) {
        errEl.textContent = err.message || "Could not request verification code.";
        errEl.classList.remove("hidden");
      } finally {
        sendBtn.disabled = false;
        sendBtn.textContent = "Send Verification Email";
      }
    });

    document.getElementById("toggleEmailPreviewBtn").addEventListener("click", (e) => {
      const frame = document.getElementById("emailPreviewFrame");
      const hidden = frame.classList.toggle("hidden");
      e.currentTarget.textContent = hidden ? "Open Personalised Email" : "Hide Email Preview";
    });

    document.getElementById("authVerifyForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = document.getElementById("authVerifyError");
      errEl.classList.add("hidden");
      const code = document.getElementById("authCodeInput").value.trim();

      try {
        const r = await fetch("/api/auth/verify-code", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: pendingVerifyEmail, code }),
        });
        const data = await r.json();
        if (!r.ok || !data.ok) {
          throw new Error(data.error || "Invalid verification code.");
        }
        if (data.token) {
          sessionToken = data.token;
          localStorage.setItem(SESSION_TOKEN_KEY, sessionToken);
        }
        await loadCurrentSessionAndData();
        document.getElementById("usersModal").classList.add("hidden");
        resetAuthForms();
      } catch (err) {
        errEl.textContent = err.message || "Could not verify code.";
        errEl.classList.remove("hidden");
      }
    });

    document.getElementById("authLogoutBtn").addEventListener("click", async () => {
      try {
        await fetch("/api/auth/logout", { method: "POST", headers: authHeaders() });
      } catch (_) {}
      sessionToken = "";
      localStorage.removeItem(SESSION_TOKEN_KEY);
      await loadCurrentSessionAndData();
      renderUsersModal();
    });

    document.getElementById("authDeleteAccountBtn").addEventListener("click", async () => {
      if (!confirm("Delete your Habs Classics account and all saved revision history?")) return;
      try {
        await fetch("/api/auth/account", { method: "DELETE", headers: authHeaders() });
      } catch (_) {}
      sessionToken = "";
      localStorage.removeItem(SESSION_TOKEN_KEY);
      await loadCurrentSessionAndData();
      document.getElementById("usersModal").classList.add("hidden");
    });

    // Vocab Explorer events
    const searchInp = document.getElementById("vocabSearchInput");
    const clrBtn = document.getElementById("clearSearchBtn");
    searchInp.addEventListener("input", () => {
      searchQuery = searchInp.value;
      clrBtn.classList.toggle("hidden", !searchQuery);
      renderVocabList();
    });
    clrBtn.addEventListener("click", () => {
      searchInp.value = "";
      searchQuery = "";
      clrBtn.classList.add("hidden");
      renderVocabList();
    });

    document.getElementById("toggleHideMeaningsBtn").addEventListener("click", (e) => {
      hideMeanings = !hideMeanings;
      revealedRowIds.clear();
      e.currentTarget.textContent = hideMeanings ? "Show Meanings" : "Hide Meanings";
      e.currentTarget.classList.toggle("is-active", hideMeanings);
      renderVocabList();
    });
    document.getElementById("toggleRulesBtn").addEventListener("click", () => document.getElementById("rulesDrawer").classList.toggle("hidden"));
    document.getElementById("closeRulesBtn").addEventListener("click", () => document.getElementById("rulesDrawer").classList.add("hidden"));

    document.getElementById("posPillsContainer").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-pos]");
      if (!btn) return;
      posFilter = btn.dataset.pos;
      subFilter = "all";
      document.querySelectorAll("#posPillsContainer .chip").forEach((b) => b.classList.toggle("active", b === btn));
      renderSubFilters();
      renderVocabList(true);
    });

    document.getElementById("excludeModeBtn").addEventListener("click", (e) => {
      excludePosMode = !excludePosMode;
      e.currentTarget.textContent = excludePosMode ? "Exclude (Not)" : "Include";
      e.currentTarget.classList.toggle("exclude-on", excludePosMode);
      renderSubFilters();
      renderVocabList(true);
    });

    document.querySelectorAll(".scope-bar .sub-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        scopeFilter = btn.dataset.scope;
        document.querySelectorAll(".scope-bar .sub-chip").forEach((b) => b.classList.toggle("active", b === btn));
        renderVocabList(true);
      });
    });

    document.getElementById("sortSelect").addEventListener("change", (e) => {
      sortOrder = e.target.value;
      renderVocabList(true);
    });

    document.getElementById("selectShownBtn").addEventListener("click", () => {
      const ids = getFilteredVocab().map((w) => w.id);
      userState.selectedIds = Array.from(new Set([...userState.selectedIds, ...ids])).sort((a, b) => a - b);
      persistUserState();
      renderVocabList(false);
    });

    const clearSel = () => {
      userState.selectedIds = [];
      persistUserState();
      renderVocabList(false);
    };
    document.getElementById("clearSelectionBtn").addEventListener("click", clearSel);
    document.getElementById("dockClearBtn").addEventListener("click", clearSel);

    document.getElementById("vocabListBody").addEventListener("click", (e) => {
      const chk = e.target.closest("[data-sel-id]");
      if (chk) {
        const id = Number(chk.dataset.selId);
        const s = new Set(userState.selectedIds);
        if (chk.checked) s.add(id);
        else s.delete(id);
        userState.selectedIds = Array.from(s).sort((a, b) => a - b);
        persistUserState();
        updateCounts();
        const tile = chk.closest(".word-tile");
        if (tile) {
          tile.classList.toggle("is-selected", chk.checked);
          tile.classList.remove("just-toggled");
          void tile.offsetWidth;
          tile.classList.add("just-toggled");
        }
        return;
      }
      const cyc = e.target.closest("[data-cycle-lvl]");
      if (cyc) {
        const id = Number(cyc.dataset.cycleLvl);
        const st = getWordStat(id);
        const nextLvl = (getWordLevel(id) + 1) % 4;
        userState.wordStats[id] = { ...st, level: nextLvl, seen: Math.max(1, st.seen || 1) };
        persistUserState();
        updateCounts();
        cyc.className = `status-pill st-${nextLvl} status-pop`;
        cyc.innerHTML = `<span class="st-dot"></span>${statusLabel(nextLvl)}`;
        return;
      }
      const rev = e.target.closest("[data-rev-row]");
      if (rev && hideMeanings) {
        const id = Number(rev.dataset.revRow);
        const w = WORD_BY_ID.get(id);
        if (!w) return;
        const willReveal = !revealedRowIds.has(id);
        if (willReveal) revealedRowIds.add(id);
        else revealedRowIds.delete(id);
        rev.classList.toggle("is-hidden", !willReveal);
        rev.classList.remove("just-revealed");
        void rev.offsetWidth;
        if (willReveal) rev.classList.add("just-revealed");
        rev.textContent = willReveal ? w.english : "Tap to reveal meaning";
      }
    });

    // Selection Dock -> straight into Revise, Saved Wednesday Test Maker, Saved Exam Maker, or Study Plan
    document.getElementById("dockReviseBtn").addEventListener("click", () => {
      reviseDeckSource = "selected";
      resetRevisionSession();
      switchTab("revise");
    });
    document.getElementById("dockSaveWedBtn").addEventListener("click", () => {
      switchTab("tests");
      openPaperMaker({ kind: "wednesday", initialWords: userState.selectedIds });
    });
    document.getElementById("dockSaveExamBtn").addEventListener("click", () => {
      switchTab("tests");
      openPaperMaker({ kind: "exam", initialWords: userState.selectedIds });
    });
    document.getElementById("dockPlanBtn").addEventListener("click", () => {
      userState.studyPlan = buildStudyPlan(userState.selectedIds, userState.targetDate);
      persistUserState();
      switchTab("plan");
    });

    // Revise Studio events
    document.getElementById("revisePickWordsBtn").addEventListener("click", () => openPickerModal("revise"));
    document.getElementById("reviseScanPhotoBtn").addEventListener("click", () => openPhotoAnalyser("revise"));

    document.getElementById("reviseDeckPills").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-rdeck]");
      if (!btn) return;
      reviseDeckSource = btn.dataset.rdeck;
      if (reviseDeckSource !== "planToday") activePlanDayIndex = null;
      resetRevisionSession();
    });

    document.getElementById("modeFlashBtn").addEventListener("click", () => { reviseMode = "flash"; revCardRevealed = false; renderReviseView(); });
    document.getElementById("modeTypeBtn").addEventListener("click", () => { reviseMode = "type"; revTypeAnswered = false; renderReviseView(); });
    document.getElementById("revDirBtn").addEventListener("click", () => { reviseDir = reviseDir === "lat2eng" ? "eng2lat" : "lat2eng"; revCardRevealed = false; renderReviseView(); });
    document.getElementById("revShuffleBtn").addEventListener("click", resetRevisionSession);
    document.getElementById("reviseTargetDate").addEventListener("change", (e) => {
      if (e.target.value) {
        userState.targetDate = e.target.value;
        persistUserState();
        renderReviseView();
      }
    });

    const toggleFlipFlash = () => {
      if (!revQueue.length || revTransitionLock) return;
      revCardRevealed = !revCardRevealed;
      renderReviseView();
    };
    document.getElementById("flashcardStage").addEventListener("click", toggleFlipFlash);
    document.getElementById("fcRevealBtn").addEventListener("click", toggleFlipFlash);
    document.getElementById("fcMissedBtn").addEventListener("click", () => advanceRevision("missed"));
    document.getElementById("fcHardBtn").addEventListener("click", () => advanceRevision("hard"));
    document.getElementById("fcKnownBtn").addEventListener("click", () => advanceRevision("known"));

    document.getElementById("trForm").addEventListener("submit", (e) => {
      e.preventDefault();
      if (revTypeAnswered || !revQueue.length) return;
      revTypeAnswered = true;
      const w = WORD_BY_ID.get(revQueue[0].id);
      const ok = isAnswerCorrect(document.getElementById("trInput").value, w, reviseDir);
      const official = reviseDir === "lat2eng" ? w.english : w.latin;
      document.getElementById("trInput").disabled = true;
      document.getElementById("trSubmitBtn").disabled = true;
      const fb = document.getElementById("trFeedback");
      fb.dataset.outcome = ok ? "known" : "missed";
      fb.classList.remove("hidden");
      document.getElementById("trFeedbackMsg").textContent = ok
        ? `Correct! ${w.latin} = ${w.english}`
        : `Missed (will return in this session). Official answer: ${official}`;
      document.getElementById("trNextBtn").focus();
    });
    document.getElementById("trNextBtn").addEventListener("click", () => {
      advanceRevision(document.getElementById("trFeedback").dataset.outcome || "missed");
    });
    document.getElementById("revStartAgainBtn").addEventListener("click", resetRevisionSession);
    document.getElementById("revGoTestsBtn").addEventListener("click", () => switchTab("tests"));

    document.addEventListener("keydown", (e) => {
      if (activeTab !== "revise" || reviseMode !== "flash") return;
      if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
      if (!document.getElementById("photoAnalyserModal").classList.contains("hidden")) return;
      if (!document.getElementById("wordPickerModal").classList.contains("hidden")) return;
      if (e.code === "Space") { e.preventDefault(); toggleFlipFlash(); }
      else if (revCardRevealed && e.key === "1") advanceRevision("missed");
      else if (revCardRevealed && e.key === "2") advanceRevision("hard");
      else if (revCardRevealed && e.key === "3") advanceRevision("known");
    });

    // Exams & Wednesday Test Maker events
    document.getElementById("openNewWedMakerBtn").addEventListener("click", () => openPaperMaker({ kind: "wednesday" }));
    document.getElementById("openNewExamMakerBtn").addEventListener("click", () => openPaperMaker({ kind: "exam" }));
    document.getElementById("closeMakerBtn").addEventListener("click", () => showTestsSubView("library"));
    document.getElementById("makerCancelBtn").addEventListener("click", () => showTestsSubView("library"));

    document.querySelectorAll("[data-pfilter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        paperLibraryFilter = btn.dataset.pfilter;
        document.querySelectorAll("[data-pfilter]").forEach((b) => b.classList.toggle("active", b === btn));
        renderSavedPapersLibrary();
      });
    });

    document.getElementById("makerKindWedBtn").addEventListener("click", () => {
      makerKind = "wednesday";
      if (!document.getElementById("makerPaperId").value) {
        document.getElementById("makerDateInput").value = getUpcomingWednesdayIso();
      }
      syncMakerKindUi(!!document.getElementById("makerPaperId").value);
    });
    document.getElementById("makerKindExamBtn").addEventListener("click", () => {
      makerKind = "exam";
      syncMakerKindUi(!!document.getElementById("makerPaperId").value);
    });

    document.getElementById("makerPickWordsBtn").addEventListener("click", () => openPickerModal("maker"));
    document.getElementById("makerScanPhotoBtn").addEventListener("click", () => openPhotoAnalyser("maker"));
    document.getElementById("makerUseSelectedBtn").addEventListener("click", () => {
      if (!userState.selectedIds.length) return alert("Tick some words on the Vocab tab first.");
      makerWordIds = Array.from(new Set([...makerWordIds, ...userState.selectedIds])).sort((a, b) => a - b);
      renderMakerWordChips();
    });

    document.getElementById("makerWordChips").addEventListener("click", (e) => {
      const rm = e.target.closest("[data-rm-maker-word]");
      if (!rm) return;
      const id = Number(rm.dataset.rmMakerWord);
      makerWordIds = makerWordIds.filter((x) => x !== id);
      renderMakerWordChips();
    });

    document.getElementById("paperMakerForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const saved = await collectAndSaveMakerPaper();
      if (saved) showTestsSubView("library");
    });

    document.getElementById("makerSaveAndSitBtn").addEventListener("click", async () => {
      const saved = await collectAndSaveMakerPaper();
      if (saved) sitSavedPaper(saved);
    });

    document.getElementById("savedPapersGrid").addEventListener("click", async (e) => {
      const sit = e.target.closest("[data-sit-paper]");
      if (sit) {
        const p = savedPapers.find((x) => x.id === sit.dataset.sitPaper);
        if (p) sitSavedPaper(p);
        return;
      }
      const rev = e.target.closest("[data-revise-paper]");
      if (rev) {
        const p = savedPapers.find((x) => x.id === rev.dataset.revisePaper);
        if (p) {
          userState.selectedIds = p.wordIds.slice();
          if (p.scheduledDate) userState.targetDate = p.scheduledDate;
          reviseDeckSource = "selected";
          persistUserState();
          resetRevisionSession();
          const notice = document.getElementById("reviseNotice");
          notice.textContent = `Revising ${p.wordIds.length} words from "${p.name}".`;
          notice.classList.remove("hidden");
          switchTab("revise");
        }
        return;
      }
      const pr = e.target.closest("[data-print-paper]");
      if (pr) {
        const p = savedPapers.find((x) => x.id === pr.dataset.printPaper);
        if (p) printSavedPaper(p);
        return;
      }
      const ed = e.target.closest("[data-edit-paper]");
      if (ed) {
        const p = savedPapers.find((x) => x.id === ed.dataset.editPaper);
        if (p) openPaperMaker({ paper: p });
        return;
      }
      const del = e.target.closest("[data-del-paper]");
      if (del) {
        await removePaperFromStore(del.dataset.delPaper);
        renderSavedPapersLibrary();
      }
    });

    document.getElementById("wedTypeForm").addEventListener("submit", (e) => {
      e.preventDefault();
      submitWedAnswer(document.getElementById("wedTypeInput").value, null);
    });
    document.getElementById("wedNextBtn").addEventListener("click", () => {
      if (wedIdx + 1 >= wedQuestions.length) finishWedRunner();
      else { wedIdx++; renderWedQuestion(); }
    });
    document.getElementById("exitWedRunnerBtn").addEventListener("click", () => showTestsSubView("library"));

    document.getElementById("examPaperForm").addEventListener("submit", (e) => {
      e.preventDefault();
      gradeStructuredExam();
    });
    document.getElementById("cancelExamBtn").addEventListener("click", () => showTestsSubView("library"));
    document.getElementById("backToTestsBtn").addEventListener("click", () => {
      showTestsSubView("library");
      renderSavedPapersLibrary();
    });

    document.getElementById("reviseMissedFromResultBtn").addEventListener("click", () => {
      if (!lastMissedIds.length) return;
      userState.selectedIds = Array.from(new Set(lastMissedIds)).sort((a, b) => a - b);
      reviseDeckSource = "selected";
      persistUserState();
      resetRevisionSession();
      switchTab("revise");
    });

    document.getElementById("userHistoryList").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-hist-revise]");
      if (!btn) return;
      const h = userState.testHistory[Number(btn.dataset.histRevise)];
      if (h && h.missedIds && h.missedIds.length) {
        userState.selectedIds = Array.from(new Set(h.missedIds)).sort((a, b) => a - b);
        reviseDeckSource = "selected";
        persistUserState();
        resetRevisionSession();
        switchTab("revise");
      }
    });

    // Study Plan events
    document.getElementById("planPickBtn").addEventListener("click", () => openPickerModal("plan"));
    document.getElementById("planScanPhotoBtn").addEventListener("click", () => openPhotoAnalyser("plan"));
    document.getElementById("planLoadPaperSelect").addEventListener("change", (e) => {
      const p = savedPapers.find((x) => x.id === e.target.value);
      if (!p) return;
      userState.selectedIds = p.wordIds.slice();
      if (p.scheduledDate) userState.targetDate = p.scheduledDate;
      userState.studyPlan = buildStudyPlan(userState.selectedIds, userState.targetDate);
      persistUserState();
      renderStudyPlanView();
      e.target.value = "";
    });

    document.querySelectorAll(".date-quick-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const q = btn.dataset.quick;
        if (q === "wednesday") userState.targetDate = getUpcomingWednesdayIso();
        else if (q === "2028") userState.targetDate = "2028-05-15";
        else userState.targetDate = addDaysIso(Number(q));
        document.getElementById("planTargetDate").value = userState.targetDate;
        persistUserState();
      });
    });

    document.getElementById("generatePlanBtn").addEventListener("click", () => {
      if (!userState.selectedIds.length) return alert("Select words or scan a photo first.");
      userState.targetDate = document.getElementById("planTargetDate").value || getUpcomingWednesdayIso();
      userState.studyPlan = buildStudyPlan(userState.selectedIds, userState.targetDate);
      persistUserState();
      renderStudyPlanView();
    });

    document.getElementById("planDaysList").addEventListener("click", (e) => {
      if (!userState.studyPlan) return;
      const rBtn = e.target.closest("[data-plan-revise]");
      if (rBtn) {
        const dayIdx = Number(rBtn.dataset.planRevise);
        const day = userState.studyPlan.days[dayIdx];
        if (!day) return;
        activePlanDayIndex = dayIdx;
        userState.selectedIds = Array.from(new Set([...(day.newIds || []), ...(day.reviewIds || [])]));
        reviseDeckSource = "selected";
        persistUserState();
        resetRevisionSession();
        const notice = document.getElementById("reviseNotice");
        notice.textContent = `Revising Day ${day.dayNum} (${userState.selectedIds.length} words). Finishing this session will automatically mark Day ${day.dayNum} as Completed.`;
        notice.classList.remove("hidden");
        switchTab("revise");
      }
    });

    // Photo & File Analyser Modal events
    document.getElementById("closeAnalyserBtn").addEventListener("click", () => {
      document.getElementById("photoAnalyserModal").classList.add("hidden");
    });

    const aDrop = document.getElementById("analyserDropzone");
    const aInput = document.getElementById("analyserFileInput");
    aInput.addEventListener("change", () => {
      if (aInput.files[0]) processUploadedFileInAnalyser(aInput.files[0]);
      aInput.value = "";
    });
    aDrop.addEventListener("dragover", (e) => { e.preventDefault(); aDrop.classList.add("drag-over"); });
    aDrop.addEventListener("dragleave", () => aDrop.classList.remove("drag-over"));
    aDrop.addEventListener("drop", (e) => {
      e.preventDefault();
      aDrop.classList.remove("drag-over");
      if (e.dataTransfer?.files?.[0]) processUploadedFileInAnalyser(e.dataTransfer.files[0]);
    });

    document.getElementById("analyserScanTextBtn").addEventListener("click", () => {
      processPastedTextInAnalyser(document.getElementById("analyserPasteInput").value);
    });

    document.getElementById("analyserMatchesList").addEventListener("change", (e) => {
      const inp = e.target.closest("[data-am-idx]");
      if (!inp) return;
      analyserMatches[Number(inp.dataset.amIdx)].checked = inp.checked;
      updateAnalyserConfirmBtn();
    });

    document.getElementById("analyserSelectAllBtn").addEventListener("click", () => {
      analyserMatches.forEach((m) => (m.checked = true));
      renderAnalyserMatches();
    });
    document.getElementById("analyserClearBtn").addEventListener("click", () => {
      analyserMatches.forEach((m) => (m.checked = false));
      renderAnalyserMatches();
    });

    // Quick add missed word inside Photo Analyser
    const qaInp = document.getElementById("analyserQuickAddInput");
    const qaSug = document.getElementById("analyserQuickSuggestions");
    qaInp.addEventListener("input", () => {
      const q = stripMacrons(qaInp.value).trim().toLowerCase();
      if (q.length < 2) {
        qaSug.classList.add("hidden");
        return;
      }
      const existingIds = new Set(analyserMatches.map((m) => m.id));
      const hits = WORDS.filter(
        (w) => !existingIds.has(w.id) && stripMacrons(`${w.latin} ${w.english}`).toLowerCase().includes(q)
      ).slice(0, 8);

      if (!hits.length) {
        qaSug.classList.add("hidden");
        return;
      }
      qaSug.innerHTML = hits
        .map(
          (w) => `
          <button type="button" class="quick-sug-item" data-qa-id="${w.id}">
            <strong>#${w.id} ${escapeHtml(w.latin)}</strong>
            <span class="text-muted" style="margin:0;">${escapeHtml(w.english)}</span>
          </button>
        `
        )
        .join("");
      qaSug.classList.remove("hidden");
    });

    qaSug.addEventListener("click", (e) => {
      const b = e.target.closest("[data-qa-id]");
      if (!b) return;
      const id = Number(b.dataset.qaId);
      analyserMatches.unshift({ id, matchType: "manual", matchedToken: "added", checked: true });
      qaInp.value = "";
      qaSug.classList.add("hidden");
      renderAnalyserMatches();
    });

    document.getElementById("analyserConfirmBtn").addEventListener("click", () => {
      const ids = analyserMatches.filter((m) => m.checked).map((m) => m.id);
      document.getElementById("photoAnalyserModal").classList.add("hidden");
      applyVerifiedIdsToContext(ids, "Photo / File Analyser");
    });

    // Word Picker Modal
    document.getElementById("closePickerModalBtn").addEventListener("click", () => document.getElementById("wordPickerModal").classList.add("hidden"));
    document.getElementById("pickerSearchInput").addEventListener("input", renderPickerList);
    document.getElementById("pickerPosSelect").addEventListener("change", renderPickerList);
    document.getElementById("pickerWordsList").addEventListener("change", (e) => {
      const inp = e.target.closest("[data-pk-id]");
      if (!inp) return;
      const id = Number(inp.dataset.pkId);
      if (inp.checked) pickerTempSet.add(id);
      else pickerTempSet.delete(id);
      document.getElementById("pickerModalCount").textContent = pickerTempSet.size;
    });
    document.getElementById("addRangeBtn").addEventListener("click", () => {
      const a = Math.max(1, Math.min(450, Number(document.getElementById("rangeFromInput").value || 1)));
      const b = Math.max(1, Math.min(450, Number(document.getElementById("rangeToInput").value || 25)));
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) pickerTempSet.add(i);
      renderPickerList();
    });
    document.getElementById("pickerSelectFilteredBtn").addEventListener("click", () => {
      getFilteredPickerWords().forEach((w) => pickerTempSet.add(w.id));
      renderPickerList();
    });
    document.getElementById("pickerClearAllBtn").addEventListener("click", () => {
      pickerTempSet.clear();
      renderPickerList();
    });
    document.getElementById("applyPickerBtn").addEventListener("click", () => {
      document.getElementById("wordPickerModal").classList.add("hidden");
      const ids = Array.from(pickerTempSet).sort((a, b) => a - b);
      if (pickerContext === "maker") {
        makerWordIds = ids;
        renderMakerWordChips();
      } else {
        analyserContext = pickerContext;
        applyVerifiedIdsToContext(ids, "list selection");
      }
    });
  }

  // ==================== BOOT ====================
  async function boot() {
    initRules();
    initCustomDropdowns();
    bindEvents();
    document.addEventListener("pointerdown", spawnClickRipple);
    window.addEventListener("resize", positionNavIndicator);
    await loadCurrentSessionAndData();
    syncAllCustomDropdowns();
    requestAnimationFrame(positionNavIndicator);
    setTimeout(positionNavIndicator, 250);
  }

  boot();
})();
