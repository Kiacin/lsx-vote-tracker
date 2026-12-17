(() => {
  const DEFAULT_POLL_MS = 5000;

  const state = {
    groups: [],
    historySpanSec: 0,
    selectedEventId: "all",
    searchQuery: "",
    sortBy: "points",
    onlyMoving: false,
    autoRefresh: true,
    pollIntervalMs: DEFAULT_POLL_MS,
    nextFetchAt: Date.now() + DEFAULT_POLL_MS,
    isFetching: false,
    previousPoints: new Map(), // `${eventId}:${id}` -> number
    previousRanks: new Map(),  // `${eventId}:${id}` -> rank (1-based)
    flashKeys: new Set(),      // keys that increased on latest poll
    rankShifts: new Map(),     // key -> diff (positive = moved up)
    lastStaleError: "",
  };

  const els = {
    liveBadge: document.getElementById("liveBadge"),
    liveBadgeText: document.getElementById("liveBadgeText"),
    updatedAt: document.getElementById("updatedAt"),
    countdownText: document.getElementById("countdownText"),
    pollProgressBar: document.getElementById("pollProgressBar"),
    toggleAutoBtn: document.getElementById("toggleAutoBtn"),
    refreshNowBtn: document.getElementById("refreshNowBtn"),
    staleBanner: document.getElementById("staleBanner"),
    staleMessage: document.getElementById("staleMessage"),
    statCandidates: document.getElementById("statCandidates"),
    statTotalVotes: document.getElementById("statTotalVotes"),
    statMoving: document.getElementById("statMoving"),
    statHistorySpan: document.getElementById("statHistorySpan"),
    categoryTabs: document.getElementById("categoryTabs"),
    searchInput: document.getElementById("searchInput"),
    sortSelect: document.getElementById("sortSelect"),
    onlyMovingCheck: document.getElementById("onlyMovingCheck"),
    groupsContainer: document.getElementById("groupsContainer"),
  };

  const numberFmt = new Intl.NumberFormat("vi-VN");

  function formatNumber(val) {
    if (typeof val !== "number" || Number.isNaN(val)) return "--";
    return numberFmt.format(val);
  }

  function formatDuration(sec) {
    if (typeof sec !== "number" || sec < 0) return "";
    if (sec === 0) return "Mới bật";
    if (sec < 60) return `${sec}s`;
    if (sec < 3600) {
      const mins = Math.floor(sec / 60);
      const rem = sec % 60;
      return rem ? `${mins}m ${rem}s` : `${mins}m`;
    }
    const hrs = Math.floor(sec / 3600);
    const mins = Math.floor((sec % 3600) / 60);
    return mins ? `${hrs}h ${mins}m` : `${hrs}h`;
  }

  function getWindowDelta(candidate, label) {
    const wd = candidate.window_deltas && candidate.window_deltas[label];
    if (!wd || !wd.ready || typeof wd.delta !== "number") return null;
    return wd.delta;
  }

  function computeRatePerMin(candidate) {
    if (!candidate.has_baseline || typeof candidate.delta !== "number" || !candidate.elapsed_sec) {
      return 0;
    }
    return (candidate.delta / candidate.elapsed_sec) * 60;
  }

  function getInitials(name) {
    const words = String(name || "?").trim().split(/\s+/).filter(Boolean);
    if (!words.length) return "?";
    if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
    return (words[0][0] + words[words.length - 1][0]).toUpperCase();
  }

  function createAvatarElement(candidate) {
    const wrap = document.createElement("div");
    wrap.className = "avatar-wrap";

    if (candidate.avatar) {
      const img = document.createElement("img");
      img.src = candidate.avatar;
      img.alt = candidate.name || "Ứng viên";
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";
      img.addEventListener("error", () => {
        wrap.textContent = getInitials(candidate.name);
      });
      wrap.appendChild(img);
    } else {
      wrap.textContent = getInitials(candidate.name);
    }
    return wrap;
  }

  function getGroupLabel(group, index) {
    if (group.eventName && group.eventName.trim()) {
      return group.eventName.trim();
    }
    return group.eventId ? `Hạng mục #${group.eventId}` : `Hạng mục ${index + 1}`;
  }

  function updateLiveBadge(isStale) {
    els.liveBadge.classList.remove("stale", "paused");
    if (!state.autoRefresh) {
      els.liveBadge.classList.add("paused");
      els.liveBadgeText.textContent = "PAUSED";
      return;
    }
    if (isStale) {
      els.liveBadge.classList.add("stale");
      els.liveBadgeText.textContent = "STALE";
      return;
    }
    els.liveBadgeText.textContent = "LIVE";
  }

  function renderTabs() {
    els.categoryTabs.replaceChildren();
    if (state.groups.length <= 1) {
      els.categoryTabs.style.display = "none";
      return;
    }
    els.categoryTabs.style.display = "flex";

    const totalCandidates = state.groups.reduce(
      (sum, g) => sum + (Array.isArray(g.candidates) ? g.candidates.length : 0),
      0
    );

    const makeTab = (id, label, count) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `tab-btn${state.selectedEventId === id ? " active" : ""}`;
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", String(state.selectedEventId === id));

      const textSpan = document.createElement("span");
      textSpan.textContent = label;
      btn.appendChild(textSpan);

      const countSpan = document.createElement("span");
      countSpan.className = "tab-count mono";
      countSpan.textContent = String(count);
      btn.appendChild(countSpan);

      btn.addEventListener("click", () => {
        state.selectedEventId = id;
        renderTabs();
        renderGroups();
      });
      return btn;
    };

    els.categoryTabs.appendChild(makeTab("all", "Tất cả hạng mục", totalCandidates));

    state.groups.forEach((group, idx) => {
      const id = group.eventId || String(idx);
      const count = Array.isArray(group.candidates) ? group.candidates.length : 0;
      els.categoryTabs.appendChild(makeTab(id, getGroupLabel(group, idx), count));
    });
  }

  function buildDeltaPill(candidate) {
    const pill = document.createElement("span");
    pill.className = "delta-pill mono";

    if (!candidate.has_baseline || typeof candidate.delta !== "number") {
      pill.classList.add("waiting");
      pill.textContent = "Chờ mốc...";
      return pill;
    }

    const dur = formatDuration(candidate.elapsed_sec);
    if (candidate.delta > 0) {
      pill.classList.add("up");
      pill.textContent = `+${formatNumber(candidate.delta)} / ${dur}`;
    } else if (candidate.delta < 0) {
      pill.classList.add("down");
      pill.textContent = `${formatNumber(candidate.delta)} / ${dur}`;
    } else {
      pill.classList.add("flat");
      pill.textContent = `0 / ${dur}`;
    }
    return pill;
  }

  function renderPodium(candidates) {
    const top3 = candidates.slice(0, 3);
    if (top3.length < 2) return null;

    const leaderPts = typeof top3[0].points === "number" ? top3[0].points : 0;
    const grid = document.createElement("div");
    grid.className = "podium-grid";

    top3.forEach((c, idx) => {
      const rank = idx + 1;
      const card = document.createElement("div");
      card.className = `podium-card rank-${rank}`;

      card.appendChild(createAvatarElement(c));

      const info = document.createElement("div");
      info.className = "podium-info";

      const rankTag = document.createElement("span");
      rankTag.className = "podium-rank mono";
      rankTag.textContent = `TOP ${rank}`;
      info.appendChild(rankTag);

      const nameEl = document.createElement("div");
      nameEl.className = "podium-name";
      nameEl.title = c.name || "";
      nameEl.textContent = c.name || "(Chưa có tên)";
      info.appendChild(nameEl);

      const ptsEl = document.createElement("div");
      ptsEl.className = "podium-points mono";
      ptsEl.textContent = formatNumber(c.points);
      info.appendChild(ptsEl);

      const gapEl = document.createElement("div");
      gapEl.className = "podium-gap mono";
      if (rank === 1 && typeof top3[1].points === "number" && typeof c.points === "number") {
        gapEl.textContent = `Dẫn #2: +${formatNumber(c.points - top3[1].points)}`;
      } else if (typeof c.points === "number") {
        gapEl.textContent = `Kém #1: -${formatNumber(leaderPts - c.points)}`;
      }
      info.appendChild(gapEl);

      card.appendChild(info);
      grid.appendChild(card);
    });

    return grid;
  }

  function renderGroups() {
    const query = state.searchQuery.trim().toLowerCase();
    const visibleGroups = state.groups.filter((g, idx) => {
      if (state.selectedEventId === "all") return true;
      return (g.eventId || String(idx)) === state.selectedEventId;
    });

    let visibleCandidateCount = 0;
    let visibleVotesSum = 0;
    let visibleMovingCount = 0;

    els.groupsContainer.replaceChildren();

    if (!visibleGroups.length) {
      const empty = document.createElement("div");
      empty.className = "empty-card";
      empty.textContent = state.lastStaleError
        ? "Chưa lấy được dữ liệu hạng mục từ API nguồn. Kiểm tra cảnh báo phía trên hoặc kiểm tra lại tenant/API_URL."
        : "Chưa có dữ liệu hạng mục nào.";
      els.groupsContainer.appendChild(empty);
      updateSummary(0, 0, 0, 0);
      return;
    }

    const fragment = document.createDocumentFragment();
    let renderedGroupsCount = 0;

    visibleGroups.forEach((group, idx) => {
      const rawCandidates = Array.isArray(group.candidates) ? group.candidates : [];
      const groupTotalVotes = rawCandidates.reduce(
        (sum, c) => sum + (typeof c.points === "number" ? c.points : 0),
        0
      );
      const leaderPoints = rawCandidates.length && typeof rawCandidates[0].points === "number"
        ? rawCandidates[0].points
        : 0;

      // Gán thứ hạng gốc theo điểm số trước khi lọc/sắp xếp
      const rankedCandidates = rawCandidates.map((c, rIdx) => ({
        ...c,
        baseRank: rIdx + 1,
      }));

      let filtered = rankedCandidates.filter((c) => {
        if (state.onlyMoving && !(typeof c.delta === "number" && c.delta > 0)) {
          return false;
        }
        if (query) {
          const nameHit = (c.name || "").toLowerCase().includes(query);
          const idHit = (c.id || "").toLowerCase().includes(query);
          return nameHit || idHit;
        }
        return true;
      });

      if (state.sortBy === "delta") {
        filtered = [...filtered].sort((a, b) => (b.delta ?? -Infinity) - (a.delta ?? -Infinity));
      } else if (state.sortBy === "rate") {
        filtered = [...filtered].sort((a, b) => computeRatePerMin(b) - computeRatePerMin(a));
      } else if (state.sortBy.startsWith("w_")) {
        const wLabel = state.sortBy.slice(2);
        filtered = [...filtered].sort(
          (a, b) => (getWindowDelta(b, wLabel) ?? -Infinity) - (getWindowDelta(a, wLabel) ?? -Infinity)
        );
      }

      if (!filtered.length && (query || state.onlyMoving)) {
        return;
      }

      renderedGroupsCount += 1;
      visibleCandidateCount += filtered.length;
      visibleVotesSum += groupTotalVotes;
      visibleMovingCount += rawCandidates.filter(
        (c) => typeof c.delta === "number" && c.delta > 0
      ).length;

      const card = document.createElement("article");
      card.className = "group-card";

      // Header
      const header = document.createElement("div");
      header.className = "group-header";

      const titleWrap = document.createElement("div");
      titleWrap.className = "group-title-wrap";

      const title = document.createElement("h2");
      title.className = "group-title";
      title.textContent = getGroupLabel(group, idx);
      titleWrap.appendChild(title);

      if (group.eventId) {
        const idTag = document.createElement("span");
        idTag.className = "group-id-tag mono";
        idTag.textContent = `eventId: ${group.eventId}`;
        titleWrap.appendChild(idTag);
      }

      const meta = document.createElement("div");
      meta.className = "group-meta";
      const cCountSpan = document.createElement("span");
      cCountSpan.textContent = `${rawCandidates.length} ứng viên`;
      const totalSpan = document.createElement("span");
      totalSpan.appendChild(document.createTextNode("Tổng phiếu: "));
      const totalStrong = document.createElement("strong");
      totalStrong.className = "mono";
      totalStrong.textContent = formatNumber(groupTotalVotes);
      totalSpan.appendChild(totalStrong);
      meta.appendChild(cCountSpan);
      meta.appendChild(totalSpan);

      header.appendChild(titleWrap);
      header.appendChild(meta);
      card.appendChild(header);

      // Podium chỉ hiện khi xem mặc định theo điểm và không lọc tìm kiếm
      if (!query && !state.onlyMoving && state.sortBy === "points") {
        const podium = renderPodium(rawCandidates);
        if (podium) card.appendChild(podium);
      }

      // Danh sách đầy đủ
      const list = document.createElement("div");
      list.className = "candidate-list";

      filtered.forEach((c) => {
        const key = `${c.eventId || group.eventId}:${c.id}`;
        const ptsChangedUp = state.flashKeys.has(key);
        const rankDiff = state.rankShifts.get(key);

        const row = document.createElement("div");
        row.className = `candidate-row${ptsChangedUp ? " flash-up" : ""}`;

        // Rank column
        const rankCol = document.createElement("div");
        rankCol.className = "rank-col";

        const rankBadge = document.createElement("div");
        rankBadge.className = `rank-badge mono${c.baseRank <= 3 ? ` top-${c.baseRank}` : ""}`;
        rankBadge.textContent = `#${c.baseRank}`;
        rankCol.appendChild(rankBadge);

        if (typeof rankDiff === "number" && rankDiff !== 0) {
          const shift = document.createElement("span");
          shift.className = `rank-shift mono ${rankDiff > 0 ? "up" : "down"}`;
          shift.textContent = rankDiff > 0 ? `▲${rankDiff}` : `▼${Math.abs(rankDiff)}`;
          rankCol.appendChild(shift);
        }
        row.appendChild(rankCol);

        // Identity column
        const idCol = document.createElement("div");
        idCol.className = "identity-col";
        idCol.appendChild(createAvatarElement(c));

        const nameBlock = document.createElement("div");
        nameBlock.className = "name-block";

        const candName = document.createElement("div");
        candName.className = "cand-name";
        candName.title = c.name || "";
        candName.textContent = c.name || "(Chưa có tên)";
        nameBlock.appendChild(candName);

        const candSub = document.createElement("div");
        candSub.className = "cand-sub mono";
        if (c.baseRank === 1) {
          candSub.textContent = `ID ${c.id} · Đang dẫn đầu`;
        } else if (typeof c.points === "number") {
          candSub.textContent = `ID ${c.id} · Kém #1: -${formatNumber(leaderPoints - c.points)}`;
        } else {
          candSub.textContent = `ID ${c.id}`;
        }
        nameBlock.appendChild(candSub);

        idCol.appendChild(nameBlock);
        row.appendChild(idCol);

        // Progress column
        const progCol = document.createElement("div");
        progCol.className = "progress-col";

        const ratioLeader = leaderPoints > 0 && typeof c.points === "number"
          ? Math.max(0, Math.min(100, (c.points / leaderPoints) * 100))
          : 0;
        const shareGroup = groupTotalVotes > 0 && typeof c.points === "number"
          ? ((c.points / groupTotalVotes) * 100).toFixed(1)
          : "0.0";

        const track = document.createElement("div");
        track.className = "bar-track";
        const fill = document.createElement("div");
        fill.className = "bar-fill";
        fill.style.width = `${ratioLeader.toFixed(1)}%`;
        track.appendChild(fill);

        const barMeta = document.createElement("div");
        barMeta.className = "bar-meta mono";
        const pctShare = document.createElement("span");
        pctShare.textContent = `${shareGroup}% tổng vote`;
        const pctLead = document.createElement("span");
        pctLead.textContent = `${ratioLeader.toFixed(0)}% vs #1`;
        barMeta.appendChild(pctShare);
        barMeta.appendChild(pctLead);

        progCol.appendChild(track);
        progCol.appendChild(barMeta);
        row.appendChild(progCol);

        // 1h / 3h / 12h / 24h windows column
        const winCol = document.createElement("div");
        winCol.className = "windows-col";
        ["1h", "3h", "12h", "24h"].forEach((wLabel) => {
          const box = document.createElement("div");
          box.className = "win-box";

          const lbl = document.createElement("span");
          lbl.className = "win-label mono";
          lbl.textContent = wLabel;
          box.appendChild(lbl);

          const val = document.createElement("span");
          val.className = "win-val mono";
          const wd = c.window_deltas && c.window_deltas[wLabel];

          if (wd && wd.ready && typeof wd.delta === "number") {
            if (wd.delta > 0) {
              val.classList.add("up");
              val.textContent = `+${formatNumber(wd.delta)}`;
            } else if (wd.delta < 0) {
              val.classList.add("down");
              val.textContent = formatNumber(wd.delta);
            } else {
              val.classList.add("flat");
              val.textContent = "0";
            }
            if (typeof wd.ref_age_sec === "number") {
              box.title = `So với ${formatDuration(wd.ref_age_sec)} trước`;
            }
          } else {
            val.classList.add("pending");
            val.textContent = "Chờ";
            box.title = `Chưa đủ lịch sử ${wLabel} (đã ghi ${formatDuration(state.historySpanSec)})`;
          }

          box.appendChild(val);
          winCol.appendChild(box);
        });
        row.appendChild(winCol);

        // Points & delta column
        const ptsCol = document.createElement("div");
        ptsCol.className = "points-col";

        const ptsVal = document.createElement("div");
        ptsVal.className = "points-value mono";
        ptsVal.textContent = formatNumber(c.points);
        ptsCol.appendChild(ptsVal);

        ptsCol.appendChild(buildDeltaPill(c));

        const rate = computeRatePerMin(c);
        if (rate > 0) {
          const rateEl = document.createElement("span");
          rateEl.className = "rate-text mono";
          rateEl.textContent = `~${formatNumber(Math.round(rate))} vote/phút`;
          ptsCol.appendChild(rateEl);
        }

        row.appendChild(ptsCol);
        list.appendChild(row);
      });

      card.appendChild(list);
      fragment.appendChild(card);
    });

    if (!renderedGroupsCount) {
      const empty = document.createElement("div");
      empty.className = "empty-card";
      empty.textContent = "Không tìm thấy ứng viên nào khớp với bộ lọc hiện tại.";
      els.groupsContainer.appendChild(empty);
    } else {
      els.groupsContainer.appendChild(fragment);
    }

    updateSummary(visibleGroups.length, visibleCandidateCount, visibleVotesSum, visibleMovingCount);
  }

  function updateSummary(groupsCount, candidatesCount, totalVotes, movingCount) {
    els.statCandidates.textContent = formatNumber(candidatesCount);
    els.statTotalVotes.textContent = formatNumber(totalVotes);
    els.statMoving.textContent = formatNumber(movingCount);
    els.statHistorySpan.textContent = state.historySpanSec > 0
      ? formatDuration(state.historySpanSec)
      : "Mới bắt đầu";
  }

  async function fetchVotes() {
    if (state.isFetching) return;
    state.isFetching = true;
    els.refreshNowBtn.disabled = true;

    try {
      const res = await fetch("/api/votes", { cache: "no-store" });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();

      if (typeof data.poll_interval_sec === "number" && data.poll_interval_sec > 0) {
        state.pollIntervalMs = data.poll_interval_sec * 1000;
      }

      const nextGroups = Array.isArray(data.groups) ? data.groups : [];
      const nextFlashKeys = new Set();
      const nextRankShifts = new Map();

      nextGroups.forEach((g) => {
        const cands = Array.isArray(g.candidates) ? g.candidates : [];
        cands.forEach((c, idx) => {
          const key = `${c.eventId || g.eventId}:${c.id}`;
          const prevPts = state.previousPoints.get(key);
          const prevRank = state.previousRanks.get(key);
          const rank = idx + 1;

          if (typeof prevPts === "number" && typeof c.points === "number" && c.points > prevPts) {
            nextFlashKeys.add(key);
          }
          if (typeof prevRank === "number" && prevRank !== rank) {
            nextRankShifts.set(key, prevRank - rank);
          }
          if (typeof c.points === "number") {
            state.previousPoints.set(key, c.points);
          }
          state.previousRanks.set(key, rank);
        });
      });

      state.groups = nextGroups;
      state.historySpanSec = typeof data.history_span_sec === "number" ? data.history_span_sec : 0;
      state.flashKeys = nextFlashKeys;
      state.rankShifts = nextRankShifts;
      state.lastStaleError = data.stale ? (data.error || "API nguồn không phản hồi") : "";
      els.updatedAt.textContent = data.updated_at || "--:--:--";

      if (data.stale) {
        els.staleBanner.classList.remove("hidden");
        els.staleMessage.textContent = data.error
          ? `${data.error}`
          : "API nguồn tạm thời không phản hồi.";
      } else {
        els.staleBanner.classList.add("hidden");
      }

      updateLiveBadge(Boolean(data.stale));
      renderTabs();
      renderGroups();
    } catch (err) {
      els.staleBanner.classList.remove("hidden");
      els.staleMessage.textContent = `Không thể gọi /api/votes (${err.message}).`;
      updateLiveBadge(true);
    } finally {
      state.isFetching = false;
      els.refreshNowBtn.disabled = false;
      state.nextFetchAt = Date.now() + state.pollIntervalMs;
    }
  }

  function tickCountdown() {
    if (!state.autoRefresh) {
      els.countdownText.textContent = "Tắt";
      els.pollProgressBar.style.width = "0%";
      return;
    }
    const remainingMs = Math.max(0, state.nextFetchAt - Date.now());
    const remainingSec = Math.ceil(remainingMs / 1000);
    els.countdownText.textContent = `${remainingSec}s`;

    const elapsedPct = Math.min(
      100,
      Math.max(0, ((state.pollIntervalMs - remainingMs) / state.pollIntervalMs) * 100)
    );
    els.pollProgressBar.style.width = `${elapsedPct}%`;

    if (remainingMs <= 0 && !state.isFetching) {
      fetchVotes();
    }
  }

  els.toggleAutoBtn.addEventListener("click", () => {
    state.autoRefresh = !state.autoRefresh;
    els.toggleAutoBtn.textContent = state.autoRefresh ? "Tạm dừng" : "Tiếp tục";
    els.toggleAutoBtn.setAttribute("aria-pressed", String(!state.autoRefresh));
    updateLiveBadge(false);
    if (state.autoRefresh) {
      state.nextFetchAt = Date.now() + state.pollIntervalMs;
    }
    tickCountdown();
  });

  els.refreshNowBtn.addEventListener("click", () => {
    fetchVotes();
  });

  els.searchInput.addEventListener("input", (e) => {
    state.searchQuery = e.target.value;
    renderGroups();
  });

  els.sortSelect.addEventListener("change", (e) => {
    state.sortBy = e.target.value;
    renderGroups();
  });

  els.onlyMovingCheck.addEventListener("change", (e) => {
    state.onlyMoving = e.target.checked;
    renderGroups();
  });

  fetchVotes();
  setInterval(tickCountdown, 250);
})();
