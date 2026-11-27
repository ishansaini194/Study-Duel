import { useEffect, useMemo, useState } from 'react';
import { Award, CalendarDays, Check, ChevronLeft, Flame, Pause, Play, Settings2, Swords, Trophy } from 'lucide-react';

const TARGET = 8 * 60 * 60;
const STREAK_TARGET = 3 * 60 * 60;
const STORE_KEY = 'study-duel-v1';
const todayKey = () => new Date().toLocaleDateString('en-CA');
const formatTime = (seconds) => {
  const safe = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(safe / 3600).toString().padStart(2, '0');
  const m = Math.floor((safe % 3600) / 60).toString().padStart(2, '0');
  const s = (safe % 60).toString().padStart(2, '0');
  return `${h}:${m}:${s}`;
};
const formatShort = (seconds) => {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
};

function initialData() {
  return { day: todayKey(), total: 0, runningSince: null, history: {}, streak: 0, bestStreak: 0 };
}
function loadData() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY));
    if (!saved) return initialData();
    if (saved.day !== todayKey()) {
      const previousTotal = saved.runningSince ? (saved.total || 0) + Math.max(0, Math.floor((Date.now() - saved.runningSince) / 1000)) : (saved.total || 0);
      const history = { ...(saved.history || {}), [saved.day]: previousTotal };
      const streak = previousTotal >= STREAK_TARGET ? (saved.streak || 0) + 1 : 0;
      return { ...saved, ...initialData(), history, streak, bestStreak: Math.max(saved.bestStreak || 0, streak) };
    }
    return { ...initialData(), ...saved };
  } catch { return initialData(); }
}

export default function App() {
  const [data, setData] = useState(loadData);
  const [now, setNow] = useState(Date.now());
  const [showHistory, setShowHistory] = useState(false);
  const [showSettings, setShowSettings] = useState(false);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => { localStorage.setItem(STORE_KEY, JSON.stringify(data)); }, [data]);

  const mySeconds = data.total + (data.runningSince ? Math.max(0, Math.floor((now - data.runningSince) / 1000)) : 0);
  // Demo-only opponent data. Supabase will replace this with Ruhanika's shared live record.
  const herSeconds = 5 * 3600 + 20 * 60;
  const isRunning = Boolean(data.runningSince);
  const reachedEight = mySeconds >= TARGET;
  const currentStreak = data.streak + (mySeconds >= STREAK_TARGET && data.streak === 0 ? 1 : 0);
  const herReachedEight = herSeconds >= TARGET;
  const progress = Math.min(100, (mySeconds / TARGET) * 100);
  const herProgress = Math.min(100, (herSeconds / TARGET) * 100);

  const start = () => setData(d => ({ ...d, runningSince: Date.now() }));
  const pause = () => setData(d => ({ ...d, total: d.total + Math.max(0, Math.floor((Date.now() - d.runningSince) / 1000)), runningSince: null }));
  const resetDemo = () => { localStorage.removeItem(STORE_KEY); setData(initialData()); };

  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => {
    const d = new Date(); d.setDate(d.getDate() - (6 - i));
    const key = d.toLocaleDateString('en-CA');
    const seconds = key === todayKey() ? mySeconds : (data.history?.[key] || 0);
    return { key, label: new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(d), seconds, today: key === todayKey() };
  }), [data.history, mySeconds]);

  return <div className="app-shell">
    <header className="topbar">
      <a className="brand" href="#home" onClick={() => setShowHistory(false)}><span className="brand-mark"><Swords size={18}/></span><span>study<span className="brand-accent">duel</span></span></a>
      <div className="top-actions"><span className="private-pill"><span className="live-dot"/> PRIVATE DUEL</span><button className="icon-btn" aria-label="Settings" onClick={() => setShowSettings(v => !v)}><Settings2 size={18}/></button></div>
    </header>

    <main className="main-content">
      {showHistory ? <>
        <button className="back-link" onClick={() => setShowHistory(false)}><ChevronLeft size={16}/> Back to today</button>
        <section className="content-card history-card"><div className="section-title-row"><div><p className="eyebrow">YOUR CONSISTENCY</p><h2>Last 7 days</h2></div><span className="muted-small">Your study time</span></div><div className="week-chart">{days.map(day => <div className="chart-day" key={day.key}><div className="bar-wrap"><div className={day.today ? 'bar today-bar' : 'bar'} style={{ height: `${Math.max(4, Math.min(100, day.seconds / TARGET * 100))}%` }}/></div><span className="chart-hours">{day.seconds ? formatShort(day.seconds) : '—'}</span><span className={day.today ? 'chart-label today-label' : 'chart-label'}>{day.label}</span></div>)}</div><div className="history-note"><Flame size={16}/> Your streak is personal: 3 hours a day keeps it going, regardless of Ruhanika's result.</div></section>
      </> : <>
        <section className="opponent-section">
          <div className="section-title-row scoreboard-heading"><div><p className="eyebrow">LIVE COMPARISON</p><h2>Today's scoreboard</h2></div><span className="live-label"><span className="live-dot"/> LIVE</span></div>
          <div className="score-grid">
            <article className="score-card you-card"><div className="player-head"><div className="avatar you-avatar">Y</div><div><h3>You</h3><p>{isRunning ? 'Studying now' : 'Today'}</p></div><span className="you-tag">YOU</span></div><div className="score-time">{formatShort(mySeconds)}</div><div className="score-track"><div style={{ width: `${progress}%` }}/></div><div className="score-foot"><span>{Math.round(progress)}% of 8h</span>{reachedEight && <span className="milestone-mini"><Trophy size={12}/> 8h club</span>}</div></article>
            <article className="score-card her-card"><div className="player-head"><div className="avatar her-avatar">R</div><div><h3>Ruhanika</h3><p>Today</p></div></div><div className="score-time">{formatShort(herSeconds)}</div><div className="score-track"><div style={{ width: `${herProgress}%` }}/></div><div className="score-foot"><span>{Math.round(herProgress)}% of 8h</span>{herReachedEight && <span className="milestone-mini"><Trophy size={12}/> 8h club</span>}</div></article>
          </div>
        </section>

        <section className="timer-card">
          <div className="timer-topline"><span className="section-kicker">YOUR STUDY TIMER</span><span className={isRunning ? 'status running' : 'status paused'}><span/> {isRunning ? 'STUDYING NOW' : 'NOT STUDYING'}</span></div>
          <div className="timer-value">{formatTime(mySeconds)}</div>
          <p className="timer-caption">{isRunning ? 'Keep going. Every minute counts.' : mySeconds ? 'Take your break. Your progress is saved.' : 'Ready when you are.'}</p>
          <div className="timer-progress"><div style={{ width: `${progress}%` }}/></div>
          <div className="progress-meta"><span>{Math.round(progress)}% of your 8-hour milestone</span><span>{formatShort(Math.max(0, TARGET - mySeconds))} to go</span></div>
          <div className="timer-controls">{!isRunning ? <button className="primary-btn" onClick={start}><Play size={17} fill="currentColor"/> {mySeconds > 0 ? 'Resume studying' : 'Start studying'}</button> : <button className="pause-btn" onClick={pause}><Pause size={17} fill="currentColor"/> Pause timer</button>}<span className="saved-note"><Check size={13}/> Progress saves automatically</span></div>
          {reachedEight && <div className="milestone-banner"><Trophy size={16}/> You hit the 8-hour milestone. Brilliant work!</div>}
        </section>

        <section className="bottom-grid"><div className="mini-card streak-card"><div className="mini-card-heading"><div><p className="eyebrow">CONSISTENCY</p><h2>Daily streaks</h2></div><Flame size={20}/></div><div className="streak-people"><div><span className="streak-number">{currentStreak}<small> days</small></span><p>You</p></div><div><span className="streak-number">4<small> days</small></span><p>Ruhanika</p></div></div><div className="streak-foot">Study 3 hours to keep <strong>your own</strong> streak alive.</div></div></section>
        <button className="history-link" onClick={() => setShowHistory(true)}><CalendarDays size={16}/><span><strong>Study history</strong><small>View your last 7 days</small></span><ChevronLeft className="history-chevron" size={17}/></button>
      </>}
      <footer className="footer"><span>Made for two people who are rooting for each other.</span><span>STUDY DUEL · V1</span></footer>
    </main>

    {showSettings && <div className="modal-backdrop" onClick={() => setShowSettings(false)}><div className="settings-modal" onClick={e => e.stopPropagation()}><div className="section-title-row"><h2>Settings</h2><button className="icon-btn" onClick={() => setShowSettings(false)}>×</button></div><p>Prototype settings</p><button className="reset-btn" onClick={resetDemo}>Reset my demo timer</button><small>Reset clears this browser's local prototype data only.</small><div className="demo-warning">Ruhanika's numbers are sample data until we connect the shared database.</div></div></div>}
  </div>;
}
