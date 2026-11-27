(() => {
    "use strict";

    const DAY_TARGET = 8 * 3600;
    const STREAK_TARGET = 3 * 3600;
    const TIME_ZONE = "Asia/Kolkata";
    const IST_OFFSET_MS = 330 * 60 * 1000;
    const cfg = window.STUDY_DUEL_CONFIG || {};
    const $ = id => document.getElementById(id);

    let supabase;
    let currentUser = null;
    let currentMember = null;
    let members = [];
    let activeSession = null;
    let activeInterval = null;
    let dailyTotals = {};
    let lastSevenDays = [];
    let channel = null;
    let busy = false;
    let dashboardSnapshotAt = Date.now();
    let toastTimer = null;

    const localDayKey = (date = new Date()) => {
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

    function getTodaySeconds(userId) {
        const today = localDayKey();
        const recorded = dailyTotals[userId]?.[today] || 0;
        // The fetched total includes the active interval up to the last refresh.
        // Add only its overlap with today so a timer crossing IST midnight doesn't
        // carry yesterday's live seconds into today's total.
        const liveExtra = userId === currentUser?.id && activeInterval
            ? Math.max(0, Math.floor((Date.now() - Math.max(dashboardSnapshotAt, startOfDay(new Date()).getTime())) / 1000))
            : 0;
        return recorded + liveExtra;
    }

    function streakFor(userId) {
        let count = 0;
        let day = calendarDate(new Date());
        if ((dailyTotals[userId]?.[localDayKey(day)] || 0) < STREAK_TARGET) {
            day = addDays(day, -1);
        }
        while ((dailyTotals[userId]?.[localDayKey(day)] || 0) >= STREAK_TARGET) {
            count++;
            day = addDays(day, -1);
        }
        return count;
    }

    function renderHistory() {
        const mine = dailyTotals[currentUser.id] || {};
        const rows = lastSevenDays.map(date => {
            const key = localDayKey(date);
            const seconds = mine[key] || 0;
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

        $("today-label").textContent = new Date().toLocaleDateString(undefined, {
            timeZone: TIME_ZONE, weekday: "short", month: "short", day: "numeric"
        });
        $("your-name").textContent = myName;
        $("your-avatar").textContent = myName.charAt(0).toUpperCase();
        $("her-name").textContent = partnerName;
        $("her-avatar").textContent = partnerName.charAt(0).toUpperCase();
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

    async function loadDashboard() {
        const { data: memberRows, error: memberError } = await supabase
            .from("duel_members").select("user_id,display_name").order("joined_at");
        if (memberError) throw memberError;
        members = memberRows || [];
        currentMember = members.find(m => m.user_id === currentUser.id);
        if (!currentMember) {
            throw new Error("This account hasn't been added to the Study Duel yet. Ask Ishan to run the duel_members setup SQL in Supabase.");
        }
        if (members.length !== 2) {
            $("sync-note").textContent = "Waiting for both Study Duel members to be configured.";
        } else {
            $("sync-note").textContent = "Your scores update automatically when either of you studies.";
        }

        const today = startOfDay(new Date());
        const rangeStart = startOfDay(addDays(today, -6));
        const rangeEnd = startOfDay(addDays(today, 1));
        lastSevenDays = Array.from({ length: 7 }, (_, i) => addDays(rangeStart, i));

        const startISO = rangeStart.toISOString();
        const endISO = rangeEnd.toISOString();
        const { data: intervals, error: intervalsError } = await supabase
            .from("study_intervals")
            .select("user_id,started_at,ended_at")
            .lt("started_at", endISO)
            .or(`ended_at.is.null,ended_at.gt.${startISO}`);
        if (intervalsError) throw intervalsError;

        dailyTotals = {};
        for (const member of members) dailyTotals[member.user_id] = {};
        const now = Date.now();
        for (const interval of intervals || []) {
            const start = new Date(interval.started_at).getTime();
            const end = interval.ended_at ? new Date(interval.ended_at).getTime() : now;
            if (!dailyTotals[interval.user_id]) dailyTotals[interval.user_id] = {};
            for (const date of lastSevenDays) {
                const dayStart = startOfDay(date).getTime();
                const dayEnd = startOfDay(addDays(date, 1)).getTime();
                const overlap = Math.max(0, Math.min(end, dayEnd) - Math.max(start, dayStart));
                if (overlap > 0) {
                    const key = localDayKey(date);
                    dailyTotals[interval.user_id][key] = (dailyTotals[interval.user_id][key] || 0) + Math.floor(overlap / 1000);
                }
            }
        }

        dashboardSnapshotAt = Date.now();
        const { data: session, error: sessionError } = await supabase
            .from("study_sessions")
            .select("id,user_id,status,started_at")
            .eq("user_id", currentUser.id)
            .in("status", ["running", "paused"])
            .maybeSingle();
        if (sessionError) throw sessionError;
        activeSession = session || null;

        if (activeSession) {
            const { data: interval, error: intervalError } = await supabase
                .from("study_intervals")
                .select("id,started_at")
                .eq("session_id", activeSession.id)
                .eq("user_id", currentUser.id)
                .is("ended_at", null)
                .maybeSingle();
            if (intervalError) throw intervalError;
            activeInterval = interval || null;
        } else {
            activeInterval = null;
        }
        render();
    }

    async function refreshSafely() {
        try {
            await loadDashboard();
        } catch (error) {
            console.error(error);
            showToast(error.message || "Couldn't refresh the scoreboard.");
        }
    }

    async function startOrPause() {
        if (busy) return;
        setBusy(true);
        try {
            if (activeInterval) {
                const now = new Date().toISOString();
                const { error: pauseError } = await supabase.from("study_sessions")
                    .update({ status: "paused" })
                    .eq("id", activeSession.id)
                    .eq("user_id", currentUser.id);
                if (pauseError) throw pauseError;
                const { error: closeError } = await supabase.from("study_intervals")
                    .update({ ended_at: now })
                    .eq("id", activeInterval.id)
                    .eq("user_id", currentUser.id);
                if (closeError) {
                    await supabase.from("study_sessions")
                        .update({ status: "running" })
                        .eq("id", activeSession.id)
                        .eq("user_id", currentUser.id);
                    throw closeError;
                }
            } else if (activeSession) {
                const { error: resumeError } = await supabase.from("study_sessions")
                    .update({ status: "running" })
                    .eq("id", activeSession.id)
                    .eq("user_id", currentUser.id);
                if (resumeError) throw resumeError;
                const startedAt = new Date().toISOString();
                const { error: intervalError } = await supabase.from("study_intervals").insert({
                    session_id: activeSession.id,
                    user_id: currentUser.id,
                    started_at: startedAt
                });
                if (intervalError) {
                    await supabase.from("study_sessions")
                        .update({ status: "paused" })
                        .eq("id", activeSession.id)
                        .eq("user_id", currentUser.id);
                    throw intervalError;
                }
            } else {
                const startedAt = new Date().toISOString();
                const { data: session, error: sessionError } = await supabase.from("study_sessions")
                    .insert({ user_id: currentUser.id, status: "running", started_at: startedAt })
                    .select("id,user_id,status,started_at")
                    .single();
                if (sessionError) throw sessionError;
                const { error: intervalError } = await supabase.from("study_intervals").insert({
                    session_id: session.id,
                    user_id: currentUser.id,
                    started_at: startedAt
                });
                if (intervalError) {
                    await supabase.from("study_sessions")
                        .update({ status: "completed", ended_at: new Date().toISOString() })
                        .eq("id", session.id);
                    throw intervalError;
                }
            }
            await loadDashboard();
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
        if (busy || !activeSession) return;
        if (!window.confirm("Stop this study session? Your recorded study time will be kept.")) return;
        setBusy(true);
        try {
            const now = new Date().toISOString();
            const { error: stopError } = await supabase.from("study_sessions")
                .update({ status: "completed", ended_at: now })
                .eq("id", activeSession.id)
                .eq("user_id", currentUser.id);
            if (stopError) throw stopError;
            if (activeInterval) {
                const { error } = await supabase.from("study_intervals")
                    .update({ ended_at: now })
                    .eq("id", activeInterval.id)
                    .eq("user_id", currentUser.id);
                if (error) {
                    await supabase.from("study_sessions")
                        .update({ status: "running", ended_at: null })
                        .eq("id", activeSession.id)
                        .eq("user_id", currentUser.id);
                    throw error;
                }
            }
            await loadDashboard();
        } catch (error) {
            console.error(error);
            showToast(error.message || "Couldn't stop the session.");
        } finally {
            setBusy(false);
            render();
        }
    }

    function subscribeRealtime() {
        if (channel) supabase.removeChannel(channel);
        channel = supabase.channel("study-duel-live")
            .on("postgres_changes", { event: "*", schema: "public", table: "study_intervals" }, () => refreshSafely())
            .on("postgres_changes", { event: "*", schema: "public", table: "study_sessions" }, () => refreshSafely())
            .subscribe();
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
            await initializeSignedInUser();
        } catch (error) {
            $("login-error").textContent = error.message || "Sign in failed.";
        } finally {
            setBusy(false);
        }
    }

    async function initializeSignedInUser() {
        try {
            await loadDashboard();
            showApp();
            subscribeRealtime();
        } catch (error) {
            console.error(error);
            await supabase.auth.signOut();
            currentUser = null;
            showLogin(error.message || "Couldn't load your Study Duel account.");
        }
    }

    async function signOut() {
        if (channel) {
            await supabase.removeChannel(channel);
            channel = null;
        }
        const { error } = await supabase.auth.signOut();
        if (error) showToast(error.message);
        currentUser = null;
        currentMember = null;
        activeSession = null;
        activeInterval = null;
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

        supabase.auth.getSession().then(async ({ data, error }) => {
            if (error) {
                showLogin(error.message);
                return;
            }
            if (data.session?.user) {
                currentUser = data.session.user;
                await initializeSignedInUser();
            } else {
                showLogin("");
            }
        });
        supabase.auth.onAuthStateChange((event, session) => {
            if (event === "SIGNED_OUT") {
                currentUser = null;
                currentMember = null;
                activeSession = null;
                activeInterval = null;
                showLogin("");
            }
        });
        document.addEventListener("visibilitychange", () => {
            if (!document.hidden && currentUser) refreshSafely();
        });
        setInterval(() => {
            if (currentUser) render();
        }, 1000);
    }

    init();
})();
