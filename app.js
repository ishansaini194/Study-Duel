(() => {
    "use strict";

    const DAY_TARGET = 8 * 3600;
    const STREAK_TARGET = 3 * 3600;
    const TIME_ZONE = "Asia/Kolkata";
    const IST_OFFSET_MS = 330 * 60 * 1000;
    const cfg = window.STUDY_DUEL_CONFIG || {};
    const $ = id => document.getElementById(id);
    const dashboardSnapshotStorageKey = userId => `study-duel-dashboard:${userId}`;

    let supabase;
    let currentUser = null;
    let currentMember = null;
    let hasDashboardSnapshot = false;
    let members = [];
    let activeSession = null;
    let activeInterval = null;
    let activeIntervalsByUser = {};
    let sessionsByUser = {};
    let serviceWorkerRegistration = null;
    let dailyTotals = {};
    let lastSevenDays = [];
    let channel = null;
    let busy = false;
    let dashboardSnapshotAt = Date.now();
    let serverClockOffsetMs = 0;
    let lastClockSyncAt = 0;
    let clockSyncInFlight = null;
    let dashboardLoadVersion = 0;
    let dashboardLoadQueue = Promise.resolve();
    let channelGeneration = 0;
    let reconnectTimer = null;
    let reconnectAttempts = 0;
    let realtimeConnected = false;
    let renderedDayKey = null;
    let toastTimer = null;

    const localDayKey = (date = new Date(serverNowMs())) => {
        const parts = new Intl.DateTimeFormat("en-CA", {
            timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit"
        }).formatToParts(date);
        const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
        return `${values.year}-${values.month}-${values.day}`;
    };
    const calendarDate = date => {
        const [year, month, day] = localDayKey(date).split("-").map(Number);
        return new Date(Date.UTC(year, month - 1, day));
    };
    const startOfDay = date => new Date(calendarDate(date).getTime() - IST_OFFSET_MS);
    const addDays = (date, n) => {
        const d = calendarDate(date);
        d.setUTCDate(d.getUTCDate() + n);
        return d;
    };
    const serverNowMs = () => Date.now() + serverClockOffsetMs;
    // TEMPORARY: remove these diagnostics after investigating the dashboard load failure.
    function logDashboardSupabaseError(query, error, parameters = null) {
        console.error("[Study Duel diagnostic] Supabase query failed", {
            query,
            parameters,
            code: error?.code ?? null,
            message: error?.message ?? null,
            details: error?.details ?? null,
            hint: error?.hint ?? null,
            status: error?.status ?? null,
            error,
        });
    }
    const setServerClockOffset = offset => {
        dashboardSnapshotAt += offset - serverClockOffsetMs;
        serverClockOffsetMs = offset;
        if (currentUser && currentMember) saveDashboardSnapshot();
    };
    async function getServerTimestamp() {
        const requestStartedAt = Date.now();
        let result;
        try {
            result = await supabase.rpc("study_duel_server_now");
        } catch (error) {
            console.error("The server clock check failed.", error);
            throw new Error("Couldn't verify the Study Duel server clock. Your timer was not changed. Check your connection and try again.");
        }
        const { data, error } = result;
        const responseReceivedAt = Date.now();
        const timestamp = Array.isArray(data) ? data[0] : data;
        const timestampMs = timestamp ? new Date(timestamp).getTime() : NaN;
        if (!error && Number.isFinite(timestampMs)) {
            setServerClockOffset(timestampMs - (requestStartedAt + responseReceivedAt) / 2);
            lastClockSyncAt = responseReceivedAt;
            return new Date(timestampMs).toISOString();
        }
        console.error("The server clock RPC returned no valid timestamp.", error);
        throw new Error("Couldn't verify the Study Duel server clock. Your timer was not changed. Check your connection and try again.");
    }
    function syncServerClock() {
        if (clockSyncInFlight || Date.now() - lastClockSyncAt < 5 * 60 * 1000) return;
        const requestStartedAt = Date.now();
        lastClockSyncAt = requestStartedAt;
        clockSyncInFlight = supabase.rpc("study_duel_server_now")
            .then(({ data, error }) => {
                const responseReceivedAt = Date.now();
                const timestamp = Array.isArray(data) ? data[0] : data;
                const timestampMs = timestamp ? new Date(timestamp).getTime() : NaN;
                if (!error && Number.isFinite(timestampMs)) {
                    setServerClockOffset(timestampMs - (requestStartedAt + responseReceivedAt) / 2);
                    render();
                } else {
                    logDashboardSupabaseError("RPC public.study_duel_server_now (background clock sync)", error);
                    console.warn("Server clock sync failed; timer actions require a successful server clock check.", error);
                }
            })
            .catch(error => {
                logDashboardSupabaseError("RPC public.study_duel_server_now (background clock sync)", error);
                console.warn("Server clock sync failed; timer actions require a successful server clock check.", error);
            })
            .finally(() => { clockSyncInFlight = null; });
    }
    const formatTime = seconds => {
        seconds = Math.max(0, Math.floor(seconds || 0));
        return [Math.floor(seconds / 3600), Math.floor(seconds % 3600 / 60), seconds % 60]
            .map(n => String(n).padStart(2, "0")).join(":");
    };
    const formatHours = seconds => {
        const h = Math.floor(Math.max(0, seconds) / 3600);
        const m = Math.floor(Math.max(0, seconds) % 3600 / 60);
        return h ? `${h}h ${m}m` : `${m}m`;
    };
    const showToast = message => {
        const el = $("toast");
        el.textContent = message;
        el.classList.add("visible");
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => el.classList.remove("visible"), 3500);
    };
    const showLogin = message => {
        $("app").hidden = true;
        $("login-screen").hidden = false;
        $("login-error").textContent = message || "";
    };
    const showApp = () => {
        $("login-screen").hidden = true;
        $("app").hidden = false;
    };
    const setBusy = value => {
        busy = value;
        $("toggle-button").disabled = value;
        $("stop-button").disabled = value || !activeSession;
        $("login-button").disabled = value;
    };
    function setConnectionStatus(label, connected = false) {
        const el = $("connection-status");
        el.textContent = label;
        el.classList.toggle("offline", !connected);
    }
    function saveDashboardSnapshot() {
        if (!currentUser || !currentMember || !hasDashboardSnapshot) return;
        try {
            localStorage.setItem(dashboardSnapshotStorageKey(currentUser.id), JSON.stringify({
                userId: currentUser.id,
                members,
                dailyTotals,
                lastSevenDays: lastSevenDays.map(date => date.toISOString()),
                activeSession,
                activeInterval,
                activeIntervalsByUser,
                sessionsByUser,
                dashboardSnapshotAt,
                serverClockOffsetMs,
            }));
        } catch (error) {
            console.warn("Couldn't cache the last Study Duel snapshot for offline viewing.", error);
        }
    }
    function restoreDashboardSnapshot() {
        if (!currentUser) return false;
        try {
            const raw = localStorage.getItem(dashboardSnapshotStorageKey(currentUser.id));
            if (!raw) return false;
            const snapshot = JSON.parse(raw);
            if (snapshot.userId !== currentUser.id || !Array.isArray(snapshot.members)) return false;
            members = snapshot.members;
            currentMember = members.find(member => member.user_id === currentUser.id) || null;
            if (!currentMember) return false;
            dailyTotals = snapshot.dailyTotals || {};
            activeSession = snapshot.activeSession || null;
            activeInterval = snapshot.activeInterval || null;
            activeIntervalsByUser = snapshot.activeIntervalsByUser || {};
            sessionsByUser = snapshot.sessionsByUser || {};
            dashboardSnapshotAt = Number(snapshot.dashboardSnapshotAt) || Date.now();
            serverClockOffsetMs = Number(snapshot.serverClockOffsetMs) || 0;
            const today = startOfDay(new Date(serverNowMs()));
            const rangeStart = startOfDay(addDays(today, -6));
            lastSevenDays = Array.from({ length: 7 }, (_, index) => addDays(rangeStart, index));
            hasDashboardSnapshot = true;
            $("sync-note").textContent = "Showing the last synced timer state. Timer actions need a live connection.";
            setConnectionStatus(navigator.onLine ? "SYNCING" : "OFFLINE");
            render();
            return true;
        } catch (error) {
            console.warn("Couldn't restore the cached Study Duel snapshot.", error);
            return false;
        }
    }
    function requireOnline() {
        if (navigator.onLine) return true;
        setConnectionStatus("OFFLINE");
        showToast("You're offline. This timer change wasn't saved.");
        return false;
    }

    function getTodaySeconds(userId) {
        const today = localDayKey();
        const recorded = dailyTotals[userId]?.[today] || 0;
        // The fetched total includes the active interval up to the last refresh.
        // Add only its overlap with today so a timer crossing IST midnight doesn't
        // carry yesterday's live seconds into today's total.
        const liveExtra = activeIntervalsByUser[userId]
            ? Math.max(0, Math.floor((serverNowMs() - Math.max(dashboardSnapshotAt, startOfDay(new Date(serverNowMs())).getTime())) / 1000))
            : 0;
        return recorded + liveExtra;
    }

    function streakFor(userId) {
        let count = 0;
        let day = calendarDate(new Date(serverNowMs()));
        const secondsForDay = date => localDayKey(date) === localDayKey()
            ? getTodaySeconds(userId)
            : dailyTotals[userId]?.[localDayKey(date)] || 0;
        if (secondsForDay(day) < STREAK_TARGET) {
            day = addDays(day, -1);
        }
        while (secondsForDay(day) >= STREAK_TARGET) {
            count++;
            day = addDays(day, -1);
        }
        return count;
    }

    function renderHistory() {
        const mine = dailyTotals[currentUser.id] || {};
        const rows = lastSevenDays.map(date => {
            const key = localDayKey(date);
            const seconds = key === localDayKey() ? getTodaySeconds(currentUser.id) : mine[key] || 0;
            const label = key === localDayKey() ? "Today" :
                date.toLocaleDateString(undefined, { timeZone: TIME_ZONE, weekday: "short", month: "short", day: "numeric" });
            const note = seconds >= DAY_TARGET ? "8h milestone ✦" :
                seconds >= STREAK_TARGET ? "Streak kept" : "Below 3h";
            return `<div class="history-row"><span>${label}</span><span class="history-hours">${formatHours(seconds)}</span><span class="history-meta">${note}</span></div>`;
        }).reverse().join("");
        $("history-list").innerHTML = rows || '<div class="empty">No study time recorded yet.</div>';
    }

    function render() {
        if (!currentUser || !currentMember) return;
        const mine = getTodaySeconds(currentUser.id);
        const partner = members.find(m => m.user_id !== currentUser.id);
        const theirs = partner ? getTodaySeconds(partner.user_id) : 0;
        const myName = currentMember.display_name;
        const partnerName = partner?.display_name || "Partner";

        $("today-label").textContent = new Date(serverNowMs()).toLocaleDateString(undefined, {
            timeZone: TIME_ZONE, weekday: "short", month: "short", day: "numeric"
        });
        $("your-name").textContent = myName;
        $("your-avatar").textContent = myName.charAt(0).toUpperCase();
        const myStatus = getMemberStatus(currentUser.id);
        $("your-state").textContent = myStatus;
        $("your-state").classList.toggle("studying", myStatus === "STUDYING");
        $("her-name").textContent = partnerName;
        $("her-avatar").textContent = partnerName.charAt(0).toUpperCase();
        const partnerStatus = partner ? getMemberStatus(partner.user_id) : "INACTIVE";
        $("her-state").textContent = partnerStatus;
        $("her-state").classList.toggle("studying", partnerStatus === "STUDYING");
        $("her-streak-label").textContent = `${partnerName.toUpperCase()}'S STREAK`;

        $("your-total").textContent = formatTime(mine);
        $("her-total").textContent = formatTime(theirs);
        $("live-timer").textContent = formatTime(mine);
        $("your-progress").style.width = `${Math.min(100, mine / DAY_TARGET * 100)}%`;
        $("her-progress").style.width = `${Math.min(100, theirs / DAY_TARGET * 100)}%`;
        $("your-target-copy").textContent = `${formatHours(mine)} of 8 hours`;
        $("her-target-copy").textContent = `${formatHours(theirs)} of 8 hours`;
        $("your-milestone").textContent = `${Math.min(100, Math.floor(mine / DAY_TARGET * 100))}%`;
        $("her-milestone").textContent = `${Math.min(100, Math.floor(theirs / DAY_TARGET * 100))}%`;

        const running = !!activeInterval;
        const paused = !!activeSession && !activeInterval;
        $("timer-status").textContent = running ? "● Studying now" : paused ? "● Paused" : "● Not studying";
        $("timer-status").classList.toggle("running", running);
        $("toggle-button").textContent = running ? "Pause timer　Ⅱ" : paused ? "Resume studying　▶" : "Start studying　▶";
        $("timer-caption").textContent = running ? "Timer running — keep going." : paused ? "Your session is paused." : "Time accumulated today";
        $("stop-button").disabled = busy || !activeSession;

        $("your-streak").textContent = `${streakFor(currentUser.id)} days`;
        $("her-streak").textContent = `${partner ? streakFor(partner.user_id) : 0} days`;

        if (mine >= DAY_TARGET && theirs >= DAY_TARGET) {
            $("milestone-title").textContent = "You both reached the 8-hour milestone. Brilliant!";
            $("milestone-subtitle").textContent = "Both of you achieved today's excellent-study mark.";
        } else if (mine >= DAY_TARGET) {
            $("milestone-title").textContent = `${myName} reached the 8-hour milestone. Brilliant!`;
            $("milestone-subtitle").textContent = "Eight hours is an achievement, not a requirement to win.";
        } else if (theirs >= DAY_TARGET) {
            $("milestone-title").textContent = `${partnerName} reached the 8-hour milestone. Brilliant!`;
            $("milestone-subtitle").textContent = "Eight hours is an achievement, not a requirement to win.";
        } else {
            $("milestone-title").textContent = "Your 8-hour milestone is waiting.";
            $("milestone-subtitle").textContent = "Eight hours is an achievement, not a requirement to win. The person with more hours wins.";
        }
        renderHistory();
    }

    function getMemberStatus(userId) {
        if (activeIntervalsByUser[userId]) return "STUDYING";
        return sessionsByUser[userId]?.status === "paused" ? "PAUSED" : "INACTIVE";
    }

    async function loadDashboardSnapshot() {
        syncServerClock();
        const { data: memberRows, error: memberError } = await supabase
            .from("duel_members").select("user_id,display_name").order("joined_at");
        if (memberError) {
            logDashboardSupabaseError("public.duel_members SELECT user_id,display_name ORDER BY joined_at", memberError);
            throw memberError;
        }
        const nextMembers = memberRows || [];
        const userId = currentUser.id;
        const nextCurrentMember = nextMembers.find(member => member.user_id === userId);
        if (!nextCurrentMember) {
            throw new Error("This account hasn't been added to the Study Duel yet. Ask Ishan to run the duel_members setup SQL in Supabase.");
        }

        const today = startOfDay(new Date(serverNowMs()));
        const rangeStart = startOfDay(addDays(today, -6));
        const rangeEnd = startOfDay(addDays(today, 1));
        const nextLastSevenDays = Array.from({ length: 7 }, (_, i) => addDays(rangeStart, i));

        const startISO = rangeStart.toISOString();
        const endISO = rangeEnd.toISOString();
        const { data: intervals, error: intervalsError } = await supabase
            .from("study_intervals")
            .select("id,session_id,user_id,started_at,ended_at")
            .lt("started_at", endISO)
            .or(`ended_at.is.null,ended_at.gt.${startISO}`);
        if (intervalsError) {
            logDashboardSupabaseError(
                "public.study_intervals SELECT id,session_id,user_id,started_at,ended_at WHERE started_at < endISO AND (ended_at IS NULL OR ended_at > startISO)",
                intervalsError,
                { endISO, startISO },
            );
            throw intervalsError;
        }

        const loadedAt = serverNowMs();
        const nextDailyTotals = {};
        const nextActiveIntervalsByUser = {};
        for (const member of nextMembers) nextDailyTotals[member.user_id] = {};
        for (const interval of intervals || []) {
            const start = new Date(interval.started_at).getTime();
            const end = interval.ended_at ? new Date(interval.ended_at).getTime() : loadedAt;
            if (!nextDailyTotals[interval.user_id]) nextDailyTotals[interval.user_id] = {};
            if (!interval.ended_at) nextActiveIntervalsByUser[interval.user_id] = interval;
            for (const date of nextLastSevenDays) {
                const dayStart = startOfDay(date).getTime();
                const dayEnd = startOfDay(addDays(date, 1)).getTime();
                const overlap = Math.max(0, Math.min(end, dayEnd) - Math.max(start, dayStart));
                if (overlap > 0) {
                    const key = localDayKey(date);
                    nextDailyTotals[interval.user_id][key] = (nextDailyTotals[interval.user_id][key] || 0) + Math.floor(overlap / 1000);
                }
            }
        }

        const memberIds = nextMembers.map(member => member.user_id);
        let { data: sessionRows, error: sessionError } = await supabase
            .from("study_sessions")
            .select("id,user_id,status,started_at")
            .in("user_id", memberIds)
            .in("status", ["running", "paused"])
            .order("started_at", { ascending: false });
        if (sessionError) {
            logDashboardSupabaseError(
                "public.study_sessions SELECT id,user_id,status,started_at WHERE user_id IN memberIds AND status IN (running, paused) ORDER BY started_at DESC",
                sessionError,
                { memberIds, statuses: ["running", "paused"] },
            );
            const ownSession = await supabase.from("study_sessions")
                .select("id,user_id,status,started_at")
                .eq("user_id", userId)
                .in("status", ["running", "paused"])
                .maybeSingle();
            if (ownSession.error) {
                logDashboardSupabaseError(
                    "public.study_sessions SELECT id,user_id,status,started_at WHERE user_id = signed-in user AND status IN (running, paused) LIMIT 1",
                    ownSession.error,
                    { userId, statuses: ["running", "paused"] },
                );
                throw ownSession.error;
            }
            sessionRows = ownSession.data ? [ownSession.data] : [];
        }
        const nextSessionsByUser = {};
        for (const session of sessionRows || []) {
            if (!nextSessionsByUser[session.user_id]) nextSessionsByUser[session.user_id] = session;
        }
        const nextActiveSession = nextSessionsByUser[userId] || null;
        let nextActiveInterval = null;

        if (nextActiveSession) {
            const { data: interval, error: intervalError } = await supabase
                .from("study_intervals")
                .select("id,started_at")
                .eq("session_id", nextActiveSession.id)
                .eq("user_id", userId)
                .is("ended_at", null)
                .maybeSingle();
            if (intervalError) {
                logDashboardSupabaseError(
                    "public.study_intervals SELECT id,started_at WHERE session_id = activeSession.id AND user_id = signed-in user AND ended_at IS NULL LIMIT 1",
                    intervalError,
                    { sessionId: nextActiveSession.id, userId },
                );
                throw intervalError;
            }
            nextActiveInterval = interval || null;
        }

        return {
            userId,
            members: nextMembers,
            currentMember: nextCurrentMember,
            dailyTotals: nextDailyTotals,
            lastSevenDays: nextLastSevenDays,
            activeSession: nextActiveSession,
            activeInterval: nextActiveInterval,
            activeIntervalsByUser: nextActiveIntervalsByUser,
            sessionsByUser: nextSessionsByUser,
            dashboardSnapshotAt: loadedAt,
        };
    }

    function commitDashboardSnapshot(snapshot) {
        members = snapshot.members;
        currentMember = snapshot.currentMember;
        dailyTotals = snapshot.dailyTotals;
        lastSevenDays = snapshot.lastSevenDays;
        activeSession = snapshot.activeSession;
        activeInterval = snapshot.activeInterval;
        activeIntervalsByUser = snapshot.activeIntervalsByUser;
        sessionsByUser = snapshot.sessionsByUser;
        dashboardSnapshotAt = snapshot.dashboardSnapshotAt;
        $("sync-note").textContent = members.length === 2
            ? "Your scores update automatically when either of you studies."
            : "Waiting for both Study Duel members to be configured.";
        hasDashboardSnapshot = true;
        saveDashboardSnapshot();
        render();
    }

    function refreshSafely() {
        const version = ++dashboardLoadVersion;
        const requestedUserId = currentUser?.id;
        const request = dashboardLoadQueue.then(async () => {
            if (version !== dashboardLoadVersion || !requestedUserId || currentUser?.id !== requestedUserId) {
                console.warn("[Study Duel diagnostic] refreshSafely returned false: invalidated or superseded before loading", {
                    version,
                    currentVersion: dashboardLoadVersion,
                    requestedUserId: requestedUserId ?? null,
                    currentUserId: currentUser?.id ?? null,
                    userIdAvailable: Boolean(requestedUserId),
                });
                return false;
            }
            try {
                const snapshot = await loadDashboardSnapshot();
                if (version !== dashboardLoadVersion || currentUser?.id !== requestedUserId) {
                    console.warn("[Study Duel diagnostic] refreshSafely returned false: load completed after invalidation or supersession", {
                        version,
                        currentVersion: dashboardLoadVersion,
                        requestedUserId,
                        currentUserId: currentUser?.id ?? null,
                    });
                    return false;
                }
                commitDashboardSnapshot(snapshot);
                return true;
            } catch (error) {
                console.error("[Study Duel diagnostic] refreshSafely returned false because the dashboard load threw", {
                    requestedUserId: requestedUserId ?? null,
                    currentUserId: currentUser?.id ?? null,
                    error,
                });
                if (version === dashboardLoadVersion && currentUser?.id === requestedUserId) {
                    console.error(error);
                    if (!navigator.onLine) {
                        setConnectionStatus("OFFLINE");
                    } else {
                        showToast(error.message || "Couldn't refresh the scoreboard.");
                    }
                }
                return false;
            }
        });
        dashboardLoadQueue = request.catch(() => false);
        return request;
    }

    async function startOrPause() {
        if (busy || !requireOnline()) return;
        setBusy(true);
        try {
            await getServerTimestamp();
            if (activeInterval) {
                const { error } = await supabase.rpc("study_duel_pause_session", { p_session_id: activeSession.id });
                if (error) throw error;
            } else if (activeSession) {
                const { error } = await supabase.rpc("study_duel_resume_session", { p_session_id: activeSession.id });
                if (error) throw error;
            } else {
                const { error } = await supabase.rpc("study_duel_start_session");
                if (error) throw error;
            }
            await refreshSafely();
        } catch (error) {
            console.error(error);
            if (error.code === "23505") {
                await refreshSafely();
                showToast("A timer was changed in another tab. The current state has been refreshed.");
            } else {
                showToast(error.message || "Timer action failed. Please try again.");
            }
        } finally {
            setBusy(false);
            render();
        }
    }

    async function stopSession() {
        if (busy || !activeSession || !requireOnline()) return;
        if (!window.confirm("Stop this study session? Your recorded study time will be kept.")) return;
        setBusy(true);
        try {
            await getServerTimestamp();
            const { error } = await supabase.rpc("study_duel_stop_session", { p_session_id: activeSession.id });
            if (error) throw error;
            await refreshSafely();
        } catch (error) {
            console.error(error);
            showToast(error.message || "Couldn't stop the session.");
        } finally {
            setBusy(false);
            render();
        }
    }

    function clearReconnectTimer() {
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }

    function scheduleRealtimeReconnect() {
        if (reconnectTimer || !currentUser || !navigator.onLine) return;
        const baseDelay = Math.min(30_000, 1_000 * (2 ** Math.min(reconnectAttempts, 5)));
        const jitter = Math.floor(Math.random() * 1_000);
        reconnectAttempts++;
        setConnectionStatus("RECONNECTING");
        reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            subscribeRealtime();
        }, baseDelay + jitter);
    }

    async function subscribeRealtime() {
        clearReconnectTimer();
        const generation = ++channelGeneration;
        const previous = channel;
        channel = null;
        realtimeConnected = false;
        if (previous) {
            try {
                await supabase.removeChannel(previous);
            } catch (error) {
                console.warn("Couldn't remove the previous Realtime channel cleanly.", error);
            }
        }
        if (generation !== channelGeneration || !currentUser || !navigator.onLine) return;

        const nextChannel = supabase.channel("study-duel-live")
            .on("postgres_changes", { event: "*", schema: "public", table: "study_intervals" }, () => refreshSafely())
            .on("postgres_changes", { event: "*", schema: "public", table: "study_sessions" }, () => refreshSafely())
            .subscribe(status => {
                if (generation !== channelGeneration) return;
                if (status === "SUBSCRIBED") {
                    realtimeConnected = true;
                    reconnectAttempts = 0;
                    clearReconnectTimer();
                    setConnectionStatus("LIVE SYNC", true);
                    refreshSafely();
                } else if (["CHANNEL_ERROR", "TIMED_OUT", "CLOSED"].includes(status)) {
                    realtimeConnected = false;
                    scheduleRealtimeReconnect();
                }
            });
        channel = nextChannel;
    }

    function stopRealtime() {
        channelGeneration++;
        clearReconnectTimer();
        realtimeConnected = false;
        const previous = channel;
        channel = null;
        if (previous) {
            supabase.removeChannel(previous).catch(error => {
                console.warn("Couldn't close the Realtime channel cleanly.", error);
            });
        }
    }

    function invalidateDashboardLoads() {
        dashboardLoadVersion++;
    }

    async function registerServiceWorker() {
        if (!("serviceWorker" in navigator)) throw new Error("Service workers aren't supported in this browser.");
        serviceWorkerRegistration = await navigator.serviceWorker.register("./sw.js", { scope: "./" });
        return navigator.serviceWorker.ready;
    }

    function notificationSupportMessage() {
        if (!window.isSecureContext) return "Push notifications require HTTPS (or localhost while testing).";
        if (!("Notification" in window) || !("PushManager" in window) || !("serviceWorker" in navigator)) {
            return "Push notifications aren't supported by this browser.";
        }
        if (!cfg.vapidPublicKey || cfg.vapidPublicKey.includes("PASTE_")) {
            return "Add the public VAPID key to config.js after configuring the push sender.";
        }
        if (Notification.permission === "denied") {
            return "Notifications are blocked in browser settings. Allow them there, then return here.";
        }
        return "This device can notify you when your partner starts or pauses studying.";
    }

    async function refreshNotificationControl() {
        const button = $("notification-toggle");
        const status = $("notification-status");
        if (!button || !status) return;
        const browserSupported = window.isSecureContext && "Notification" in window &&
            "PushManager" in window && "serviceWorker" in navigator;
        if (!browserSupported) {
            button.disabled = true;
            status.textContent = notificationSupportMessage();
            return;
        }
        try {
            const registration = serviceWorkerRegistration || await registerServiceWorker();
            const subscription = await registration.pushManager.getSubscription();
            if (subscription) {
                button.textContent = "Disable on this device";
                button.disabled = !currentUser;
                status.textContent = Notification.permission === "denied"
                    ? "Browser permission is blocked. You can still remove this device's saved subscription."
                    : "Notifications are enabled on this device for your partner's starts and pauses.";
                return;
            }
            button.textContent = "Enable notifications";
            status.textContent = notificationSupportMessage();
            button.disabled = !currentUser || !cfg.vapidPublicKey ||
                cfg.vapidPublicKey.includes("PASTE_") || Notification.permission === "denied";
        } catch (error) {
            button.disabled = true;
            status.textContent = error.message || "Couldn't prepare push notifications on this device.";
        }
    }

    function base64UrlToUint8Array(value) {
        const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
        const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
        return Uint8Array.from(atob(padded), char => char.charCodeAt(0));
    }

    async function togglePushNotifications() {
        if (!currentUser) return;
        const button = $("notification-toggle");
        button.disabled = true;
        try {
            const registration = serviceWorkerRegistration || await registerServiceWorker();
            const existing = await registration.pushManager.getSubscription();
            if (existing) {
                const { error } = await supabase.from("study_duel_push_subscriptions")
                    .delete()
                    .eq("user_id", currentUser.id)
                    .eq("endpoint", existing.endpoint);
                if (error) throw error;
                await existing.unsubscribe();
                showToast("Notifications disabled on this device.");
            } else {
                if (Notification.permission === "default") {
                    const permission = await Notification.requestPermission();
                    if (permission !== "granted") {
                        await refreshNotificationControl();
                        return;
                    }
                }
                const subscription = await registration.pushManager.subscribe({
                    userVisibleOnly: true,
                    applicationServerKey: base64UrlToUint8Array(cfg.vapidPublicKey),
                });
                const keys = subscription.toJSON().keys || {};
                if (!keys.p256dh || !keys.auth) {
                    await subscription.unsubscribe();
                    throw new Error("This browser didn't return valid push subscription keys.");
                }
                const { error } = await supabase.from("study_duel_push_subscriptions").upsert({
                    user_id: currentUser.id,
                    endpoint: subscription.endpoint,
                    p256dh: keys.p256dh,
                    auth_key: keys.auth,
                    updated_at: new Date().toISOString(),
                }, { onConflict: "endpoint" });
                if (error) {
                    await subscription.unsubscribe();
                    throw error;
                }
                showToast("Notifications enabled on this device.");
            }
        } catch (error) {
            console.error(error);
            showToast(error.message || "Couldn't update notification settings.");
        } finally {
            await refreshNotificationControl();
        }
    }

    async function removeThisDevicePushSubscription() {
        if (!currentUser || !serviceWorkerRegistration) return;
        try {
            const subscription = await serviceWorkerRegistration.pushManager.getSubscription();
            if (!subscription) return;
            if (!navigator.onLine) {
                await subscription.unsubscribe();
                return;
            }
            const { error } = await supabase.from("study_duel_push_subscriptions")
                .delete()
                .eq("user_id", currentUser.id)
                .eq("endpoint", subscription.endpoint);
            if (!error) await subscription.unsubscribe();
        } catch (error) {
            console.warn("Couldn't disable push for this device during sign-out.", error);
        }
    }

    async function refreshOnForeground(forceReconnect = false) {
        if (!currentUser) return;
        if (!navigator.onLine) {
            setConnectionStatus("OFFLINE");
            return;
        }
        setConnectionStatus("SYNCING");
        try {
            const { data, error } = await supabase.auth.getSession();
            if (error) console.warn("Couldn't refresh the saved sign-in state.", error);
            else if (!data.session) {
                const expiredUserId = currentUser.id;
                stopRealtime();
                currentUser = null;
                currentMember = null;
                hasDashboardSnapshot = false;
                activeSession = null;
                activeInterval = null;
                activeIntervalsByUser = {};
                sessionsByUser = {};
                try {
                    localStorage.removeItem(dashboardSnapshotStorageKey(expiredUserId));
                } catch (error) {
                    console.warn("Couldn't clear the expired user's cached dashboard.", error);
                }
                showLogin("Your sign-in expired. Please sign in again.");
                return;
            }
        } catch (error) {
            console.warn("Couldn't refresh the saved sign-in state.", error);
        }
        const refreshed = await refreshSafely();
        if (refreshed) showApp();
        await refreshNotificationControl();
        if (forceReconnect || !realtimeConnected) await subscribeRealtime();
    }

    async function signIn(event) {
        event.preventDefault();
        if (busy) return;
        const email = $("email").value.trim();
        const password = $("password").value;
        $("login-error").textContent = "";
        setBusy(true);
        try {
            const { data, error } = await supabase.auth.signInWithPassword({ email, password });
            if (error) throw error;
            currentUser = data.user;
            await initializeSignedInUser(data.session);
        } catch (error) {
            $("login-error").textContent = error.message || "Sign in failed.";
        } finally {
            setBusy(false);
        }
    }

    async function initializeSignedInUser(session = null) {
        console.info("[Study Duel diagnostic] initializeSignedInUser auth state", {
            userId: currentUser?.id ?? null,
            userIdAvailable: Boolean(currentUser?.id),
            sessionAvailable: Boolean(session),
            sessionUserId: session?.user?.id ?? null,
            sessionMatchesCurrentUser: Boolean(currentUser?.id && session?.user?.id === currentUser.id),
        });
        try {
            const refreshed = await refreshSafely();
            if (!refreshed) {
                console.warn("[Study Duel diagnostic] initializeSignedInUser received refreshSafely=false", {
                    userId: currentUser?.id ?? null,
                    userIdAvailable: Boolean(currentUser?.id),
                    sessionAvailable: Boolean(session),
                });
                throw new Error("Couldn't load your Study Duel dashboard. Check your connection and try again.");
            }
            showApp();
            await subscribeRealtime();
            await refreshNotificationControl();
        } catch (error) {
            console.error(error);
            if (restoreDashboardSnapshot()) {
                showApp();
                if (navigator.onLine) await subscribeRealtime();
                await refreshNotificationControl();
            } else {
                showLogin(navigator.onLine
                    ? error.message || "Couldn't load your Study Duel account."
                    : "Offline and no saved dashboard is available yet. Connect and reload.");
            }
        }
    }

    async function signOut() {
        const signedOutUserId = currentUser?.id;
        invalidateDashboardLoads();
        await removeThisDevicePushSubscription();
        stopRealtime();
        const { error } = await supabase.auth.signOut();
        if (error) showToast(error.message);
        if (signedOutUserId) {
            try {
                localStorage.removeItem(dashboardSnapshotStorageKey(signedOutUserId));
            } catch (storageError) {
                console.warn("Couldn't clear the cached dashboard on sign-out.", storageError);
            }
        }
        currentUser = null;
        currentMember = null;
        hasDashboardSnapshot = false;
        activeSession = null;
        activeInterval = null;
        activeIntervalsByUser = {};
        sessionsByUser = {};
        showLogin("");
    }

    function init() {
        if (!cfg.url || !cfg.publishableKey ||
            cfg.url.includes("PASTE_") || cfg.publishableKey.includes("PASTE_")) {
            showLogin("Add your Supabase project URL and publishable key to config.js first.");
            return;
        }
        if (!window.supabase?.createClient) {
            showLogin("Supabase couldn't load. Check your internet connection and reload.");
            return;
        }
        supabase = window.supabase.createClient(cfg.url, cfg.publishableKey, {
            auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
        });
        $("login-form").addEventListener("submit", signIn);
        $("toggle-button").addEventListener("click", startOrPause);
        $("stop-button").addEventListener("click", stopSession);
        $("signout-button").addEventListener("click", signOut);
        $("notification-toggle").addEventListener("click", togglePushNotifications);

        registerServiceWorker()
            .then(refreshNotificationControl)
            .catch(error => {
                console.warn("Service worker registration failed.", error);
                $("notification-status").textContent = error.message;
                $("notification-toggle").disabled = true;
            });

        supabase.auth.getSession().then(async ({ data, error }) => {
            if (error) {
                showLogin(error.message);
                return;
            }
            if (data.session?.user) {
                currentUser = data.session.user;
                await initializeSignedInUser(data.session);
            } else {
                showLogin("");
            }
        });
        supabase.auth.onAuthStateChange((event, session) => {
            if (event === "SIGNED_OUT") {
                invalidateDashboardLoads();
                if (currentUser) {
                    try {
                        localStorage.removeItem(dashboardSnapshotStorageKey(currentUser.id));
                    } catch (error) {
                        console.warn("Couldn't clear the cached dashboard on sign-out.", error);
                    }
                }
                stopRealtime();
                currentUser = null;
                currentMember = null;
                hasDashboardSnapshot = false;
                activeSession = null;
                activeInterval = null;
                activeIntervalsByUser = {};
                sessionsByUser = {};
                showLogin("");
            }
        });
        document.addEventListener("visibilitychange", () => {
            if (!document.hidden && currentUser) refreshOnForeground(true);
        });
        window.addEventListener("online", () => {
            if (currentUser) refreshOnForeground(true);
        });
        window.addEventListener("offline", () => setConnectionStatus("OFFLINE"));
        window.addEventListener("pageshow", () => {
            if (currentUser) refreshOnForeground(true);
        });
        window.addEventListener("pagehide", clearReconnectTimer);
        setInterval(() => {
            if (currentUser) {
                render();
                const dayKey = localDayKey();
                if (dayKey !== renderedDayKey) {
                    renderedDayKey = dayKey;
                    refreshSafely();
                }
            }
        }, 1000);
    }

    init();
})();
