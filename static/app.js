(() => {
  const DEFAULT_POLL_MS = 5000;
  const CHART_COLORS = [
    "#34d399",
    "#38bdf8",
    "#fbbf24",
    "#f472b6",
    "#a78bfa",
    "#fb923c",
    "#2dd4bf",
    "#f87171",
    "#60a5fa",
    "#c084fc",
  ];

  const VND_PER_VOTE = 300; // 3.000đ / 10 vote

  const MINUTE_WINDOWS = [
    { key: "1m", label: "1P" },
    { key: "5m", label: "5P" },
    { key: "10m", label: "10P" },
    { key: "30m", label: "30P" },
  ];

  const state = {
    groups: [],
    historySpanSec: 0,
    selectedEventId: "all",
    activeView: "leaderboard", // 'leaderboard' | 'minutes' | 'charts'
    searchQuery: "",
    sortBy: "points",
    onlyMoving: false,
    minutesSearchQuery: "",
    minutesSortBy: "w_1m",
    autoRefresh: true,
    pollIntervalMs: DEFAULT_POLL_MS,
    nextFetchAt: Date.now() + DEFAULT_POLL_MS,
    isFetching: false,
    previousPoints: new Map(),
    previousRanks: new Map(),
    flashKeys: new Set(),
    rankShifts: new Map(),
    lastStaleError: "",
    // Chart state
    chartRange: "all",
    chartMode: "gain", // 'gain' | 'total'
    chartData: null,
    selectedChartIds: null, // Set of cids; null = auto Top 5
    hoverIndex: null,
  };

  const els = {
    liveBadge: document.getElementById("liveBadge"),
    liveBadgeText: document.getElementById("liveBadgeText"),
    updatedAt: document.getElementById("updatedAt"),
    countdownText: document.getElementById("countdownText"),
    toggleAutoBtn: document.getElementById("toggleAutoBtn"),
    refreshNowBtn: document.getElementById("refreshNowBtn"),
    staleBanner: document.getElementById("staleBanner"),
    staleMessage: document.getElementById("staleMessage"),
    statCandidates: document.getElementById("statCandidates"),
    statTotalVotes: document.getElementById("statTotalVotes"),
    statMoving: document.getElementById("statMoving"),
    statTotalMoney: document.getElementById("statTotalMoney"),
    tabLeaderboardBtn: document.getElementById("tabLeaderboardBtn"),
    tabMinutesBtn: document.getElementById("tabMinutesBtn"),
    tabChartsBtn: document.getElementById("tabChartsBtn"),
    leaderboardView: document.getElementById("leaderboardView"),
    minutesView: document.getElementById("minutesView"),
    chartsView: document.getElementById("chartsView"),
    categoryTabs: document.getElementById("categoryTabs"),
    searchInput: document.getElementById("searchInput"),
    sortSelect: document.getElementById("sortSelect"),
    onlyMovingCheck: document.getElementById("onlyMovingCheck"),
    groupsContainer: document.getElementById("groupsContainer"),
    minutesSearchInput: document.getElementById("minutesSearchInput"),
    minutesSortSelect: document.getElementById("minutesSortSelect"),
    minutesSpanTag: document.getElementById("minutesSpanTag"),
    minutesListContainer: document.getElementById("minutesListContainer"),
    chartSubtitle: document.getElementById("chartSubtitle"),
    chartRangeGroup: document.getElementById("chartRangeGroup"),
    chartModeGroup: document.getElementById("chartModeGroup"),
    chartArtistChips: document.getElementById("chartArtistChips"),
    voteLineCanvas: document.getElementById("voteLineCanvas"),
    chartTooltip: document.getElementById("chartTooltip"),
    gainBarsContainer: document.getElementById("gainBarsContainer"),
    raceSubtitle: document.getElementById("raceSubtitle"),
  };

  const numberFmt = new Intl.NumberFormat("vi-VN");

  function formatNumber(val) {
    if (typeof val !== "number" || Number.isNaN(val)) return "--";
    return numberFmt.format(val);
  }

  function formatMoneyFromVotes(votes) {
    if (typeof votes !== "number" || Number.isNaN(votes)) return "--";
    return `${numberFmt.format(Math.round(votes * VND_PER_VOTE))}đ`;
  }

  function formatCompactMoney(votes) {
    if (typeof votes !== "number" || Number.isNaN(votes)) return "--";
    const vnd = Math.round(votes * VND_PER_VOTE);
    const abs = Math.abs(vnd);
    const sign = vnd > 0 ? "+" : vnd < 0 ? "-" : "";
    if (abs >= 1_000_000) {
      return `${sign}${(abs / 1_000_000).toFixed(2).replace(".", ",")}tr`;
    }
    if (abs >= 1_000) {
      return `${sign}${Math.round(abs / 1_000)}k`;
    }
    return `${sign}${abs}đ`;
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

  function formatShortDuration(sec) {
    if (typeof sec !== "number" || sec <= 0) return "";
    if (sec < 60) return `${sec}s`;
    if (sec < 3600) return `${Math.floor(sec / 60)}p`;
    return `${Math.floor(sec / 3600)}h`;
  }

  function formatClock(unixSec) {
    const d = new Date(unixSec * 1000);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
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

      const moneyEl = document.createElement("div");
      moneyEl.className = "podium-money mono";
      moneyEl.textContent = `~${formatMoneyFromVotes(c.points)}`;
      info.appendChild(moneyEl);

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
      updateSummary(0, 0, 0);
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
      const runnerUpPoints = rawCandidates.length > 1 && typeof rawCandidates[1].points === "number"
        ? rawCandidates[1].points
        : 0;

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

      if (!query && !state.onlyMoving && state.sortBy === "points") {
        const podium = renderPodium(rawCandidates);
        if (podium) card.appendChild(podium);
      }

      const list = document.createElement("div");
      list.className = "candidate-list";

      filtered.forEach((c) => {
        const key = `${c.eventId || group.eventId}:${c.id}`;
        const ptsChangedUp = state.flashKeys.has(key);
        const rankDiff = state.rankShifts.get(key);

        const row = document.createElement("div");
        row.className = `candidate-row${ptsChangedUp ? " flash-up" : ""}`;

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

        // Quy đổi tiền (3.000đ / 10 vote = 300đ / vote)
        row.appendChild(buildMoneyGrid(c, leaderPoints, runnerUpPoints));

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

    updateSummary(visibleCandidateCount, visibleVotesSum, visibleMovingCount);
  }

  function buildMoneyGrid(candidate, leaderPoints, runnerUpPoints) {
    const col = document.createElement("div");
    col.className = "money-col";

    // 1. Tổng tiền đã nạp ước tính
    const totalBox = document.createElement("div");
    totalBox.className = "money-box total";
    totalBox.title = "Ước tính theo giá 3.000đ / 10 vote (300đ / vote)";
    const totalLbl = document.createElement("span");
    totalLbl.className = "win-label mono";
    totalLbl.textContent = "TIỀN (3K/10V)";
    const totalVal = document.createElement("span");
    totalVal.className = "money-val gold mono";
    totalVal.textContent = formatMoneyFromVotes(candidate.points);
    totalBox.appendChild(totalLbl);
    totalBox.appendChild(totalVal);
    col.appendChild(totalBox);

    // 2. Cách biệt quy đổi ra tiền
    const gapBox = document.createElement("div");
    gapBox.className = "money-box";
    const gapLbl = document.createElement("span");
    gapLbl.className = "win-label mono";
    const gapVal = document.createElement("span");
    gapVal.className = "money-val mono";

    if (candidate.baseRank === 1) {
      gapLbl.textContent = "HƠN #2";
      const diff = typeof candidate.points === "number" ? Math.max(0, candidate.points - runnerUpPoints) : 0;
      gapVal.classList.add("up");
      gapVal.textContent = `+${formatMoneyFromVotes(diff)}`;
    } else if (typeof candidate.points === "number") {
      gapLbl.textContent = "KÉM #1";
      const diff = Math.max(0, leaderPoints - candidate.points);
      gapVal.classList.add("gap");
      gapVal.textContent = `-${formatMoneyFromVotes(diff)}`;
    } else {
      gapLbl.textContent = "CHÊNH";
      gapVal.classList.add("flat");
      gapVal.textContent = "--";
    }
    gapBox.appendChild(gapLbl);
    gapBox.appendChild(gapVal);
    col.appendChild(gapBox);

    // 3. Tiền vừa bơm ở nhịp gần nhất
    const deltaBox = document.createElement("div");
    deltaBox.className = "money-box";
    const deltaLbl = document.createElement("span");
    deltaLbl.className = "win-label mono";
    deltaLbl.textContent = "VỪA BƠM";
    const deltaVal = document.createElement("span");
    deltaVal.className = "money-val mono";

    if (candidate.has_baseline && typeof candidate.delta === "number") {
      if (candidate.delta > 0) {
        deltaVal.classList.add("up");
        deltaVal.textContent = `+${formatMoneyFromVotes(candidate.delta)}`;
      } else {
        deltaVal.classList.add("flat");
        deltaVal.textContent = "0đ";
      }
    } else {
      deltaVal.classList.add("flat");
      deltaVal.textContent = "--";
    }
    deltaBox.appendChild(deltaLbl);
    deltaBox.appendChild(deltaVal);
    col.appendChild(deltaBox);

    return col;
  }

  function buildWindowsGrid(candidate, specs, className) {
    const winCol = document.createElement("div");
    winCol.className = className;

    specs.forEach(({ key, label }) => {
      const box = document.createElement("div");
      box.className = "win-box";

      const lbl = document.createElement("span");
      lbl.className = "win-label mono";
      const wd = candidate.window_deltas && candidate.window_deltas[key];

      if (wd && wd.ready && wd.partial && typeof wd.ref_age_sec === "number") {
        lbl.classList.add("partial");
        lbl.textContent = `${label}·${formatShortDuration(wd.ref_age_sec)}`;
      } else {
        lbl.textContent = label;
      }
      box.appendChild(lbl);

      const val = document.createElement("span");
      val.className = "win-val mono";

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
          box.title = wd.partial
            ? `Chưa đủ ${label} — đang tính từ mốc ${formatDuration(wd.ref_age_sec)} trước`
            : `So với ${formatDuration(wd.ref_age_sec)} trước`;
        }
      } else {
        val.classList.add("pending");
        val.textContent = "--";
        box.title = "Đang thu thập mốc đầu tiên";
      }

      box.appendChild(val);

      if (wd && wd.ready && typeof wd.delta === "number" && wd.delta > 0) {
        const sub = document.createElement("span");
        sub.className = "win-sub mono";
        sub.textContent = formatCompactMoney(wd.delta);
        box.appendChild(sub);
      }

      winCol.appendChild(box);
    });

    return winCol;
  }

  function renderMinutesView() {
    els.minutesListContainer.replaceChildren();
    els.minutesSpanTag.textContent = state.historySpanSec > 0
      ? `Lịch sử: ${formatDuration(state.historySpanSec)}`
      : "Mới bắt đầu";

    const rawCandidates = state.groups.flatMap((g) =>
      (Array.isArray(g.candidates) ? g.candidates : []).map((c, idx) => ({
        ...c,
        baseRank: idx + 1,
      }))
    );

    const q = state.minutesSearchQuery.trim().toLowerCase();
    let list = rawCandidates.filter((c) => {
      if (!q) return true;
      return (c.name || "").toLowerCase().includes(q) || (c.id || "").toLowerCase().includes(q);
    });

    if (state.minutesSortBy.startsWith("w_")) {
      const wKey = state.minutesSortBy.slice(2);
      list = [...list].sort(
        (a, b) => (getWindowDelta(b, wKey) ?? -Infinity) - (getWindowDelta(a, wKey) ?? -Infinity)
      );
    }

    if (!list.length) {
      const empty = document.createElement("div");
      empty.className = "empty-card";
      empty.textContent = "Không có dữ liệu phù hợp.";
      els.minutesListContainer.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    list.forEach((c) => {
      const row = document.createElement("div");
      row.className = "hourly-row";

      const rankCol = document.createElement("div");
      rankCol.className = "rank-col";
      const rankBadge = document.createElement("div");
      rankBadge.className = `rank-badge mono${c.baseRank <= 3 ? ` top-${c.baseRank}` : ""}`;
      rankBadge.textContent = `#${c.baseRank}`;
      rankCol.appendChild(rankBadge);
      row.appendChild(rankCol);

      const idCol = document.createElement("div");
      idCol.className = "identity-col";
      idCol.appendChild(createAvatarElement(c));
      const nameBlock = document.createElement("div");
      nameBlock.className = "name-block";
      const candName = document.createElement("div");
      candName.className = "cand-name";
      candName.textContent = c.name || "(Chưa có tên)";
      const candSub = document.createElement("div");
      candSub.className = "cand-sub mono";
      candSub.textContent = `Tổng: ${formatNumber(c.points)} (~${formatMoneyFromVotes(c.points)})`;
      nameBlock.appendChild(candName);
      nameBlock.appendChild(candSub);
      idCol.appendChild(nameBlock);
      row.appendChild(idCol);

      row.appendChild(buildWindowsGrid(c, MINUTE_WINDOWS, "hourly-windows"));

      const ptsCol = document.createElement("div");
      ptsCol.className = "points-col";
      const ptsVal = document.createElement("div");
      ptsVal.className = "points-value mono";
      ptsVal.textContent = formatNumber(c.points);
      ptsCol.appendChild(ptsVal);
      ptsCol.appendChild(buildDeltaPill(c));
      row.appendChild(ptsCol);

      frag.appendChild(row);
    });

    els.minutesListContainer.appendChild(frag);
  }

  function updateSummary(candidatesCount, totalVotes, movingCount) {
    els.statCandidates.textContent = formatNumber(candidatesCount);
    els.statTotalVotes.textContent = formatNumber(totalVotes);
    els.statMoving.textContent = formatNumber(movingCount);
    els.statTotalMoney.textContent = formatMoneyFromVotes(totalVotes);
  }

  // ==================== CHARTS ====================

  function getSelectedChartCandidates() {
    if (!state.chartData || !Array.isArray(state.chartData.candidates)) return [];
    const cands = state.chartData.candidates;
    if (state.selectedChartIds === null) {
      state.selectedChartIds = new Set(cands.slice(0, 5).map((c) => c.id));
    }
    return cands.filter((c) => state.selectedChartIds.has(c.id));
  }

  function getArtistColor(indexInFullList) {
    return CHART_COLORS[indexInFullList % CHART_COLORS.length];
  }

  function renderArtistChips() {
    els.chartArtistChips.replaceChildren();
    if (!state.chartData || !Array.isArray(state.chartData.candidates)) return;

    const cands = state.chartData.candidates;
    if (state.selectedChartIds === null) {
      state.selectedChartIds = new Set(cands.slice(0, 5).map((c) => c.id));
    }

    cands.forEach((cand, idx) => {
      const active = state.selectedChartIds.has(cand.id);
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `artist-chip${active ? " active" : ""}`;

      const dot = document.createElement("span");
      dot.className = "chip-dot";
      dot.style.backgroundColor = getArtistColor(idx);
      chip.appendChild(dot);

      const label = document.createElement("span");
      label.textContent = `#${cand.rank} ${cand.name}`;
      chip.appendChild(label);

      chip.addEventListener("click", () => {
        if (state.selectedChartIds.has(cand.id)) {
          state.selectedChartIds.delete(cand.id);
        } else {
          state.selectedChartIds.add(cand.id);
        }
        renderArtistChips();
        drawLineChart();
      });

      els.chartArtistChips.appendChild(chip);
    });
  }

  function getDisplayValuesForCandidate(cand) {
    const raw = Array.isArray(cand.series) ? cand.series : [];
    if (state.chartMode === "total") return raw;
    const base = raw.find((v) => typeof v === "number");
    if (typeof base !== "number") return raw;
    return raw.map((v) => (typeof v === "number" ? v - base : null));
  }

  function drawLineChart() {
    const canvas = els.voteLineCanvas;
    if (!canvas || !state.chartData) return;

    const wrap = canvas.parentElement;
    const width = wrap.clientWidth;
    const height = wrap.clientHeight;
    if (!width || !height) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);

    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const timestamps = state.chartData.timestamps || [];
    const allCands = state.chartData.candidates || [];
    const activeCands = getSelectedChartCandidates();

    if (timestamps.length < 2 || !activeCands.length) {
      ctx.fillStyle = "#94a3b8";
      ctx.font = "500 13px 'Be Vietnam Pro', sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(
        !activeCands.length
          ? "Chọn ít nhất 1 nghệ sĩ phía trên để vẽ biểu đồ."
          : "Đang chờ thêm mốc dữ liệu để vẽ đường biểu đồ...",
        width / 2,
        height / 2
      );
      return;
    }

    const pad = { top: 20, right: 20, bottom: 34, left: 68 };
    const plotW = Math.max(40, width - pad.left - pad.right);
    const plotH = Math.max(40, height - pad.top - pad.bottom);

    let minY = Infinity;
    let maxY = -Infinity;
    const seriesList = activeCands.map((cand) => {
      const fullIdx = allCands.findIndex((x) => x.id === cand.id);
      const vals = getDisplayValuesForCandidate(cand);
      vals.forEach((v) => {
        if (typeof v === "number") {
          minY = Math.min(minY, v);
          maxY = Math.max(maxY, v);
        }
      });
      return { cand, color: getArtistColor(fullIdx), vals };
    });

    if (!Number.isFinite(minY) || !Number.isFinite(maxY)) return;
    if (minY === maxY) {
      minY = Math.max(0, minY - 10);
      maxY = maxY + 10;
    } else {
      const span = maxY - minY;
      minY = state.chartMode === "gain" ? Math.min(0, minY) : Math.max(0, minY - span * 0.08);
      maxY = maxY + span * 0.08;
    }

    const xFor = (i) => pad.left + (i / (timestamps.length - 1)) * plotW;
    const yFor = (val) => pad.top + plotH - ((val - minY) / (maxY - minY)) * plotH;

    // Horizontal grid & Y labels
    ctx.strokeStyle = "rgba(148, 163, 184, 0.12)";
    ctx.lineWidth = 1;
    ctx.font = "500 11px 'JetBrains Mono', monospace";
    ctx.fillStyle = "#94a3b8";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";

    const yTicks = 5;
    for (let t = 0; t <= yTicks; t += 1) {
      const val = minY + ((maxY - minY) * t) / yTicks;
      const y = yFor(val);
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(pad.left + plotW, y);
      ctx.stroke();

      const labelText = state.chartMode === "gain" && val > 0
        ? `+${formatNumber(Math.round(val))}`
        : formatNumber(Math.round(val));
      ctx.fillText(labelText, pad.left - 8, y);
    }

    // X time ticks
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const xTickCount = Math.min(6, timestamps.length);
    for (let k = 0; k < xTickCount; k += 1) {
      const idx = xTickCount === 1 ? 0 : Math.round((k / (xTickCount - 1)) * (timestamps.length - 1));
      const x = xFor(idx);
      ctx.fillText(formatClock(timestamps[idx]), x, pad.top + plotH + 10);
    }

    // Draw lines
    seriesList.forEach(({ color, vals }) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.4;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.beginPath();
      let started = false;
      vals.forEach((v, idx) => {
        if (typeof v !== "number") return;
        const x = xFor(idx);
        const y = yFor(v);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      });
      ctx.stroke();

      // End dot
      const lastIdx = vals.length - 1;
      if (lastIdx >= 0 && typeof vals[lastIdx] === "number") {
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(xFor(lastIdx), yFor(vals[lastIdx]), 4, 0, Math.PI * 2);
        ctx.fill();
      }
    });

    // Hover crosshair
    if (state.hoverIndex !== null && state.hoverIndex >= 0 && state.hoverIndex < timestamps.length) {
      const hx = xFor(state.hoverIndex);
      ctx.strokeStyle = "rgba(241, 245, 249, 0.35)";
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(hx, pad.top);
      ctx.lineTo(hx, pad.top + plotH);
      ctx.stroke();
      ctx.setLineDash([]);

      seriesList.forEach(({ color, vals }) => {
        const v = vals[state.hoverIndex];
        if (typeof v === "number") {
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(hx, yFor(v), 4.5, 0, Math.PI * 2);
          ctx.fill();
        }
      });
    }
  }

  function renderGainBars() {
    els.gainBarsContainer.replaceChildren();
    if (!state.chartData || !Array.isArray(state.chartData.candidates)) return;

    const sorted = [...state.chartData.candidates]
      .sort((a, b) => (b.gain ?? 0) - (a.gain ?? 0))
      .slice(0, 10);

    const maxGain = sorted.length ? Math.max(1, sorted[0].gain || 0) : 1;

    sorted.forEach((cand, idx) => {
      const row = document.createElement("div");
      row.className = "gain-bar-row";

      const rk = document.createElement("span");
      rk.className = "gain-rank mono";
      rk.textContent = `#${idx + 1}`;
      row.appendChild(rk);

      const nm = document.createElement("span");
      nm.className = "gain-name";
      nm.textContent = cand.name;
      nm.title = `${cand.name} (Tổng: ${formatNumber(cand.points)})`;
      row.appendChild(nm);

      const track = document.createElement("div");
      track.className = "gain-track";
      const fill = document.createElement("div");
      fill.className = "gain-fill";
      const pct = cand.gain > 0 ? Math.max(3, (cand.gain / maxGain) * 100) : 0;
      fill.style.width = `${pct.toFixed(1)}%`;
      track.appendChild(fill);
      row.appendChild(track);

      const val = document.createElement("span");
      val.className = "gain-val mono";
      val.textContent = cand.gain > 0 ? `+${formatNumber(cand.gain)}` : formatNumber(cand.gain || 0);
      row.appendChild(val);

      els.gainBarsContainer.appendChild(row);
    });
  }

  function updateChartTooltip(clientX, clientY) {
    if (!state.chartData || !state.chartData.timestamps || !state.chartData.timestamps.length) {
      els.chartTooltip.classList.add("hidden");
      return;
    }

    const canvas = els.voteLineCanvas;
    const rect = canvas.getBoundingClientRect();
    const padLeft = 68;
    const padRight = 20;
    const plotW = Math.max(40, rect.width - padLeft - padRight);
    const relX = clientX - rect.left - padLeft;

    if (relX < -10 || relX > plotW + 10) {
      state.hoverIndex = null;
      els.chartTooltip.classList.add("hidden");
      drawLineChart();
      return;
    }

    const timestamps = state.chartData.timestamps;
    const ratio = Math.max(0, Math.min(1, relX / plotW));
    const idx = Math.round(ratio * (timestamps.length - 1));
    state.hoverIndex = idx;
    drawLineChart();

    const allCands = state.chartData.candidates || [];
    const activeCands = getSelectedChartCandidates();
    if (!activeCands.length) {
      els.chartTooltip.classList.add("hidden");
      return;
    }

    els.chartTooltip.replaceChildren();
    const timeHeader = document.createElement("div");
    timeHeader.className = "tt-time mono";
    timeHeader.textContent = `Lúc ${formatClock(timestamps[idx])}`;
    els.chartTooltip.appendChild(timeHeader);

    activeCands.forEach((cand) => {
      const fullIdx = allCands.findIndex((x) => x.id === cand.id);
      const vals = getDisplayValuesForCandidate(cand);
      const val = vals[idx];

      const row = document.createElement("div");
      row.className = "tt-row";

      const nameWrap = document.createElement("span");
      nameWrap.className = "tt-name";
      const dot = document.createElement("span");
      dot.className = "chip-dot";
      dot.style.backgroundColor = getArtistColor(fullIdx);
      nameWrap.appendChild(dot);
      nameWrap.appendChild(document.createTextNode(cand.name));
      row.appendChild(nameWrap);

      const num = document.createElement("strong");
      num.className = "mono";
      if (typeof val === "number") {
        num.textContent = state.chartMode === "gain" && val > 0
          ? `+${formatNumber(val)}`
          : formatNumber(val);
      } else {
        num.textContent = "--";
      }
      row.appendChild(num);

      els.chartTooltip.appendChild(row);
    });

    els.chartTooltip.classList.remove("hidden");
    const tipW = els.chartTooltip.offsetWidth || 190;
    const leftPos = clientX - rect.left + 14 + tipW > rect.width
      ? Math.max(8, clientX - rect.left - tipW - 14)
      : clientX - rect.left + 14;
    const topPos = Math.max(8, Math.min(rect.height - 120, clientY - rect.top - 20));
    els.chartTooltip.style.left = `${leftPos}px`;
    els.chartTooltip.style.top = `${topPos}px`;
  }

  async function fetchChartHistory() {
    try {
      const res = await fetch(`/api/history?range=${encodeURIComponent(state.chartRange)}`, {
        cache: "no-store",
      });
      if (!res.ok) return;
      const data = await res.json();
      state.chartData = data;
      const span = typeof data.history_span_sec === "number" ? data.history_span_sec : 0;
      const ptsCount = Array.isArray(data.timestamps) ? data.timestamps.length : 0;
      els.chartSubtitle.textContent = `Đã ghi ${formatDuration(span)} · ${ptsCount} mốc thời gian`;
      renderArtistChips();
      drawLineChart();
      renderGainBars();
    } catch (err) {
      els.chartSubtitle.textContent = `Không tải được lịch sử (${err.message})`;
    }
  }

  function switchView(viewName) {
    state.activeView = viewName;
    const isBoard = viewName === "leaderboard";
    const isMinutes = viewName === "minutes";
    const isCharts = viewName === "charts";

    els.leaderboardView.classList.toggle("hidden", !isBoard);
    els.minutesView.classList.toggle("hidden", !isMinutes);
    els.chartsView.classList.toggle("hidden", !isCharts);

    els.tabLeaderboardBtn.classList.toggle("active", isBoard);
    els.tabMinutesBtn.classList.toggle("active", isMinutes);
    els.tabChartsBtn.classList.toggle("active", isCharts);

    els.tabLeaderboardBtn.setAttribute("aria-selected", String(isBoard));
    els.tabMinutesBtn.setAttribute("aria-selected", String(isMinutes));
    els.tabChartsBtn.setAttribute("aria-selected", String(isCharts));

    if (isMinutes) {
      renderMinutesView();
    } else if (isCharts) {
      fetchChartHistory();
    }
  }

  // ==================== POLLING ====================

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
      if (state.activeView === "minutes") {
        renderMinutesView();
      } else if (state.activeView === "charts") {
        fetchChartHistory();
      }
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
      return;
    }
    const remainingMs = Math.max(0, state.nextFetchAt - Date.now());
    const remainingSec = Math.ceil(remainingMs / 1000);
    els.countdownText.textContent = `${remainingSec}s`;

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

  els.tabLeaderboardBtn.addEventListener("click", () => switchView("leaderboard"));
  els.tabMinutesBtn.addEventListener("click", () => switchView("minutes"));
  els.tabChartsBtn.addEventListener("click", () => switchView("charts"));

  els.minutesSearchInput.addEventListener("input", (e) => {
    state.minutesSearchQuery = e.target.value;
    renderMinutesView();
  });

  els.minutesSortSelect.addEventListener("change", (e) => {
    state.minutesSortBy = e.target.value;
    renderMinutesView();
  });

  els.chartRangeGroup.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-range]");
    if (!btn) return;
    state.chartRange = btn.dataset.range;
    els.chartRangeGroup.querySelectorAll(".seg-btn").forEach((b) => {
      b.classList.toggle("active", b === btn);
    });
    fetchChartHistory();
  });

  els.chartModeGroup.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-mode]");
    if (!btn) return;
    state.chartMode = btn.dataset.mode;
    els.chartModeGroup.querySelectorAll(".seg-btn").forEach((b) => {
      b.classList.toggle("active", b === btn);
    });
    drawLineChart();
  });

  document.querySelector(".chart-presets").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-preset]");
    if (!btn || !state.chartData || !Array.isArray(state.chartData.candidates)) return;
    const cands = state.chartData.candidates;
    const preset = btn.dataset.preset;
    if (preset === "top3") state.selectedChartIds = new Set(cands.slice(0, 3).map((c) => c.id));
    else if (preset === "top5") state.selectedChartIds = new Set(cands.slice(0, 5).map((c) => c.id));
    else if (preset === "top8") state.selectedChartIds = new Set(cands.slice(0, 8).map((c) => c.id));
    else if (preset === "clear") state.selectedChartIds = new Set();
    renderArtistChips();
    drawLineChart();
  });

  els.voteLineCanvas.addEventListener("mousemove", (e) => {
    updateChartTooltip(e.clientX, e.clientY);
  });

  els.voteLineCanvas.addEventListener("mouseleave", () => {
    state.hoverIndex = null;
    els.chartTooltip.classList.add("hidden");
    drawLineChart();
  });

  window.addEventListener("resize", () => {
    if (state.activeView === "charts") {
      drawLineChart();
    }
  });

  fetchVotes();
  setInterval(tickCountdown, 250);
})();
