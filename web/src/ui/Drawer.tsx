import { useEffect, useMemo, useRef, useState } from 'react';
import { roleDef, type Project, type RoleId, type Stage, type Ticket } from '@office/shared';
import { useOffice } from '../state/store';
import { api, paths } from './api';
import { accentCss, kindIcon, kindStatus, kindTitle, ticketKind, canResume, isActive, roleShort } from './format';
import { ClaudeBanner, useClaudeStatus } from './claudeStatus';
import { COMMANDS, MODEL_DESC, isModel, type CommandName } from './slash';
import { Composer, type ComposerHandle } from './Composer';
import { Feed } from './Feed';
import { RawLog } from './RawLog';
import { Changes } from './Changes';
import { GitBanner } from './GitBanner';
import { PlanView } from './PlanView';
import { PipelineBar } from './PipelineBar';
import { EtaBar } from './EtaBar';
import { TeamDialog } from './TeamDialog';
import { rootOf, threadOf, threadsOf } from './threads';
import { PastConversations, threadTitle, visibleThreads } from './PastConversations';
import { loadHistory } from '../state/socket';
import { MemoryPanel } from './MemoryPanel';
import { DevServerPanel, RunButton, isLive, runIntent, startDevServer, stopDevServer } from './DevServer';
import { PullButton, PushButton, branchProject, pullIntent, pullProject, pushIntent, pushProject } from './Push';

export const DRAWER_WIDTH = 560;
/** Full-screen chat: most of the window, a strip of the office stays visible on the left. */
export const FULL_WIDTH = `max(${DRAWER_WIDTH}px, calc(100vw - 96px))`;
type Tab = 'feed' | 'raw' | 'changes' | 'plan' | 'memory' | 'run';
const TABS: { id: Tab; label: string }[] = [
  { id: 'feed', label: 'Feed' }, { id: 'raw', label: 'Raw log' }, { id: 'changes', label: 'Changes' }, { id: 'plan', label: 'Plan' }, { id: 'memory', label: 'Memory' },
  { id: 'run', label: 'Run' },
];

/** Newest first. */
const byNewest = (a: Ticket, b: Ticket) => b.createdAt.localeCompare(a.createdAt);

/** The project's console: header in its accent, ticket picker + pipeline, Feed / Raw log / Changes / Plan, input box. */
export function Drawer({ projectId }: { projectId: string }) {
  const project = useOffice(s => s.projects[projectId]);
  const all = useOffice(s => s.tickets);
  const roleFilter = useOffice(s => s.roleFilter);
  const diffs = useOffice(s => s.diffs);
  const tickets = useMemo(() => Object.values(all).filter(t => t.projectId === projectId).sort(byNewest), [all, projectId]);
  const meta = useOffice(s => s.conversations);
  const threads = useMemo(() => visibleThreads(threadsOf(projectId, all), meta), [all, projectId, meta]);
  const active = tickets.find(isActive);
  const queued = tickets.filter(t => t.status === 'queued');
  /** A ticket of the conversation the owner opened (any ticket of the thread: its root is looked up). */
  const request = useOffice(s => s.openRequest);
  // a requested conversation, else the one this project's drawer showed last
  const [chosen, setChosen] = useState<string | null>(() => (request?.projectId === projectId ? request.rootId : useOffice.getState().lastConv[projectId] ?? null));
  /** /new or /clear: nothing is shown and the next message starts a fresh conversation. */
  const [fresh, setFresh] = useState(false);
  // the open conversation: the one picked, else the one running; nothing → welcome + a fresh composer
  const pickedRoot = fresh ? undefined : (chosen && all[chosen] ? rootOf(chosen, all) : undefined) ?? (active ? rootOf(active.id, all) : undefined);
  // a deleted conversation is closed (back to the welcome view)
  const openRoot = pickedRoot && !meta[pickedRoot]?.deleted ? pickedRoot : undefined;
  const thread = useMemo(() => (openRoot ? threadOf(openRoot, all) : []), [openRoot, all]);
  /** A ticket of this project working in another conversation: its progress shows here too (click opens it). */
  const elsewhere = useMemo(() => Object.values(all).find(t => t.projectId === project.id && isActive(t) && ticketKind(t) === 'ticket'
    && !thread.some(x => x.id === t.id)), [all, project.id, thread]);
  /** The latest ticket of the conversation: header, pipeline, raw log, and what the composer continues. */
  const shown = thread[thread.length - 1];
  const latestWith = (has: (t: Ticket) => boolean) => [...thread].reverse().find(has) ?? shown;
  const [tab, setTab] = useState<Tab>('feed');
  const [team, setTeam] = useState(false);
  const [past, setPast] = useState(false);
  /** ⛶ full-screen chat: the drawer covers most of the window (the office stays visible at the edge). */
  const [full, setFull] = useState(false);
  const [pastFilter, setPastFilter] = useState('');
  const pastBox = useRef<HTMLInputElement>(null);
  const [pastFocus, setPastFocus] = useState(0);
  /** A local card from /status or /help (not persisted). */
  const [card, setCard] = useState<null | 'status' | 'help'>(null);
  /** A command remounts the composer (new key): give the new box the focus. */
  const refocus = useRef(false);
  const [menu, setMenu] = useState<null | 'open' | 'delete' | 'cancel'>(null);
  const [menuError, setMenuError] = useState<string | null>(null);
  /** A menu request (cancel / delete) is in flight: further clicks are ignored. */
  const [menuBusy, setMenuBusy] = useState(false);
  const menuBusyRef = useRef(false);
  const close = () => useOffice.getState().select(null);

  // the role filter is global (a bot click sets it): drop it when it names a role this team doesn't have
  const team0 = project?.team;
  useEffect(() => {
    if (team0 && roleFilter !== 'all' && !team0.includes(roleFilter)) useOffice.getState().setRoleFilter('all');
  }, [team0, roleFilter]);

  useEffect(() => { if (pastFocus) pastBox.current?.focus(); }, [pastFocus]);

  // a notification / the summary board asked for a conversation of this project
  const handled = useRef(request?.n);
  useEffect(() => {
    if (!request || request.n === handled.current) return;
    handled.current = request.n;
    if (request.projectId !== projectId) return;
    setChosen(request.rootId); setFresh(false); setPast(false); setTab('feed');
  }, [request, projectId]);

  // the running conversation on screen stays open once it finishes (approve / accept → done): pin it
  useEffect(() => { if (!chosen && !fresh && openRoot) setChosen(openRoot); }, [chosen, fresh, openRoot]);

  // what is on screen (notifications skip it; its unseen items are cleared)
  useEffect(() => {
    useOffice.getState().setOpenConv(openRoot ? { projectId, rootId: openRoot } : null);
  }, [openRoot, projectId]);
  useEffect(() => () => useOffice.getState().setOpenConv(null), []);

  // opening a conversation: fetch the history of any of its tickets the client has no feed for yet
  useEffect(() => {
    if (!openRoot) return;
    const feed = useOffice.getState().feed;
    if (threadOf(openRoot, useOffice.getState().tickets).some(t => !feed[t.id])) void loadHistory(projectId);
  }, [openRoot, projectId]);

  /** The open conversation's latest ticket while an agent works on it (■ Stop, "Thinking…"). */
  const running = shown?.status === 'running' ? shown : undefined;
  const [stopBusy, setStopBusy] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  useEffect(() => { setStopError(null); setStopBusy(false); }, [running?.id]);
  /** ■ Stop: a chat answer (or planning) stops at once; a change ticket in a work stage goes through the cancel confirm. */
  const stop = async () => {
    if (!running) return;
    if (ticketKind(running) === 'ticket' && running.stage && WORK_STAGES.includes(running.stage)) { setMenuError(null); setMenu('cancel'); return; }
    if (stopBusy) return;
    setStopBusy(true); setStopError(null);
    const r = await api('POST', paths.stop(running.id));
    setStopBusy(false);
    if (!r.ok) setStopError(r.error);
  };
  /** Esc: popups first, then stop a running answer; from the window (not typing) it finally closes the drawer. */
  const escape = (fromComposer: boolean) => {
    if (menu) { setMenu(null); return; }
    if (past) { setPast(false); return; }
    if (card) { setCard(null); return; }
    if (running) { void stop(); return; }
    if (full) { setFull(false); return; }
    if (!fromComposer) close();
  };
  const composer = useRef<ComposerHandle>(null);
  const feeds = useOffice(s => s.feed);
  /** The owner's messages in the open conversation, oldest first (↑ recall in the composer). */
  const yourTexts = useMemo(() => thread.flatMap(t => {
    const f = feeds[t.id] ?? [];
    const own = t.text.trim() && !(f[0]?.kind === 'user' && f[0].text.trim() === t.text.trim()) ? [t.text] : [];
    return [...own, ...f.filter(i => i.kind === 'user').map(i => i.text)];
  }), [thread, feeds]);
  const escapeRef = useRef(escape);
  escapeRef.current = escape;
  const shortcuts = useRef({ fresh: () => {}, slash: () => {} });

  useEffect(() => {
    // never while a dialog is open (it handles its own Escape); the composer handles its own keys
    const key = (e: globalThis.KeyboardEvent) => {
      if (team || document.querySelector('.po-modal')) return;
      // Ctrl+K new conversation, Ctrl+/ the slash menu (also while typing)
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); shortcuts.current.fresh(); return; }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key === '/') { e.preventDefault(); shortcuts.current.slash(); return; }
      if (e.key !== 'Escape' || e.target instanceof HTMLTextAreaElement) return;
      escapeRef.current(false);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [team]);

  if (!project) return null;
  const title = openRoot && thread[0] ? threadTitle({ root: thread[0] }, meta[openRoot]) : shown ? kindTitle(shown) : '';
  const accent = accentCss(project.accent);
  const mode = project.agentsMode ?? 'claude';
  // Initialize git is offered only when no repo was found (never for a parent of repos)
  const needsGit = !project.repos?.length && project.gitKind !== 'multi'
    && /not-a-git-repo/.test(tickets[0]?.status === 'failed' ? tickets[0].reason ?? '' : '');

  /** Runs one menu request at a time; `done` runs on success, the server error shows inline otherwise. */
  const once = async (req: () => ReturnType<typeof api>, done: () => void) => {
    if (menuBusyRef.current) return;
    menuBusyRef.current = true; setMenuBusy(true); setMenuError(null);
    const r = await req();
    menuBusyRef.current = false; setMenuBusy(false);
    if (r.ok) done(); else setMenuError(r.error);
  };
  const remove = () => once(() => api('DELETE', paths.project(project.id)), close);
  const target = active;
  const cancelTicket = () => { if (target) void once(() => api('POST', paths.cancel(target.id)), () => setMenu(null)); };
  /** Back to the welcome view: the next message starts a new conversation (nothing is lost). */
  const startFresh = () => { refocus.current = true; setChosen(null); setFresh(true); setPast(false); useOffice.getState().forgetConv(project.id); };
  shortcuts.current = { fresh: startFresh, slash: () => { setPast(false); setMenu(null); composer.current?.openSlash(); } };

  /** Drawer-side slash commands; a returned string is shown under the composer as a hint. */
  const command = async (name: CommandName, arg: string): Promise<string | void> => {
    switch (name) {
      case 'resume':
        if (!threads.length) return 'No past conversations yet';
        setPastFilter(arg); setPast(true); setPastFocus(n => n + 1);
        return;
      case 'new': case 'clear':
        startFresh();
        return;
      case 'cancel':
        if (!active) return 'Nothing is running';
        setMenuError(null); setMenu('cancel');
        return;
      case 'status': case 'help': setCard(name); return;
      case 'team': setTeam(true); return;
      case 'memory': setTab('memory'); return;
      case 'run': {
        setTab('run');
        const cur = useOffice.getState().devServers[project.id];
        if (isLive(cur)) return `Already running${cur?.url ? ` at ${cur.url}` : ''} — /stop first to restart`;
        const err = await startDevServer(project.id, arg || undefined);
        return err ?? `Starting the dev server${arg ? ` (npm run ${arg})` : ''} — its output is in the Run tab`;
      }
      case 'stop': {
        if (!isLive(useOffice.getState().devServers[project.id])) return 'The dev server is not running';
        return (await stopDevServer(project.id)) ?? 'Stopping the dev server';
      }
      case 'push': return (await pushProject(project.id)).text;
      case 'pull': return (await pullProject(project.id)).text;
      case 'branch':
        if (!arg) return 'Use /branch <name>, e.g. /branch feature/new-menu';
        return (await branchProject(project.id, arg)).text;
      case 'model': {
        const m = arg.toLowerCase();
        if (!isModel(m)) return `Unknown model — pick ${Object.keys(MODEL_DESC).join(', ')}`;
        return (await patchProject({ model: m })) ?? `Model: ${m === 'default' ? "Claude Code's default" : m} (applies to the next run)`;
      }
      case 'autopilot': {
        const a = arg.toLowerCase();
        if (a && a !== 'on' && a !== 'off') return 'Use /autopilot, /autopilot on or /autopilot off';
        return setAutopilot(a ? a === 'on' : !project.autopilot);
      }
      case 'direct': {
        const a = arg.toLowerCase();
        if (a && a !== 'on' && a !== 'off') return 'Use /direct, /direct on or /direct off';
        return setDirect(a ? a === 'on' : !project.direct);
      }
      default: return;
    }
  };

  /** PATCH the project; the server broadcasts project.updated too, but the reply is applied now so the header updates at once. */
  const patchProject = async (body: Partial<Project>): Promise<string | null> => {
    const r = await api<Project>('PATCH', paths.project(project.id), body);
    if (!r.ok) return r.error;
    const u = r.data;
    if (u && typeof u === 'object' && u.id === project.id) useOffice.setState(s => ({ projects: { ...s.projects, [u.id]: u } }));
    return null;
  };
  const setDirect = async (on: boolean): Promise<string> => (await patchProject({ direct: on }))
    ?? (on ? 'Work in my folder on: the team edits your project directly, so ▶ Run shows changes as they are made. No approvals; each ticket ends with one commit. Applies from the next ticket.'
      : 'Work in my folder off: each ticket works on its own branch and merges when it is done (safer: your folder only changes at the end).');
  const setAutopilot = async (on: boolean): Promise<string> => (await patchProject({ autopilot: on }))
    ?? (on ? 'Autopilot on: plans, package installs and final merges are approved for you; a stuck ticket gets one extra round, then waits for you.'
      : 'Autopilot off: the team waits for your approval again.');

  return (
    <aside className={`po-drawer${full ? ' full' : ''}`} style={{ ['--accent' as string]: accent, width: full ? FULL_WIDTH : DRAWER_WIDTH }} aria-label={`${project.name} console`}>
      <header className="po-dh">
        <div className="po-dh-row">
          <span className="po-dh-dot" aria-hidden />
          <h2 className="po-dh-name">{project.name.toUpperCase()}</h2>
          <span className="po-dh-folder" title={project.folder}>{project.folder}</span>
          <span className="po-grow" />
          {!!project.repos?.length && (
            <span className="po-badge po-repos" title={`Multi-repo project: ${project.repos.map(r => r.path).join(', ')}`}>
              {project.repos.map(r => r.name).join(' · ')}
            </span>
          )}
          {project.model && project.model !== 'default' && (
            <span className="po-badge po-model" title="Claude model for this project's runs (change it with /model)">{project.model}</span>
          )}
          {project.direct && (
            <span className="po-badge po-direct" title="Work in my folder: the team edits your project directly and ▶ Run shows it live; no approvals, one commit per ticket (turn it off with /direct off)">in my folder</span>
          )}
          {project.autopilot && (
            <span className="po-badge po-autopilot" title="Autopilot: tickets run without asking (turn it off with /autopilot off)">autopilot</span>
          )}
          <span className={`po-badge ${mode}`} title="Who works this project's tickets (change it in Team)">{mode === 'claude' ? 'Claude Code' : 'Simulated'}</span>
          <RunButton projectId={project.id} onOpen={() => setTab('run')} />
          <PullButton projectId={project.id} />
          <PushButton projectId={project.id} />
          <button type="button" className="po-hbtn" aria-label="New conversation" aria-keyshortcuts="Control+K" title="New conversation (/new · Ctrl+K)" onClick={startFresh}>＋</button>
          <button type="button" className="po-hbtn" onClick={() => setTeam(true)} title="Edit team">Team · {project.team.length}</button>
          <button type="button" className={`po-hbtn${menu ? ' on' : ''}`} aria-label="Project menu" aria-expanded={!!menu} onClick={() => { setMenu(m => (m ? null : 'open')); setMenuError(null); }}>⋯</button>
          <button type="button" className={`po-hbtn${full ? ' on' : ''}`} aria-label={full ? 'Exit full screen' : 'Full screen'} aria-pressed={full}
            title={full ? 'Restore (Esc)' : 'Full-screen chat'} onClick={() => setFull(f => !f)}>⛶</button>
          <button type="button" className="po-hbtn" aria-label="Close console" onClick={close}>✕</button>
        </div>
        {menu && (
          <div className="po-menu" role="menu">
            {menu === 'open' ? <>
              <button type="button" role="menuitem" onClick={() => { setMenu(null); void setAutopilot(!project.autopilot); }}>
                ✈ Autopilot: {project.autopilot ? 'on' : 'off'}
              </button>
              <button type="button" role="menuitem" onClick={() => { setMenu(null); void setDirect(!project.direct); }}>
                ✎ Work in my folder: {project.direct ? 'on' : 'off'}
              </button>
              <button type="button" role="menuitem" disabled={!active} onClick={() => setMenu('cancel')}>⊘ Cancel running ticket…</button>
              <button type="button" role="menuitem" className="danger" onClick={() => setMenu('delete')}>🗑 Delete project…</button>
            </> : menu === 'cancel' ? <div className="po-confirm">
              <span>Cancel <b>{active?.title ?? 'the running ticket'}</b>? The team stops and the ticket ends as cancelled.</span>
              <div className="po-actions">
                <button type="button" className="po-btn ghost" onClick={() => setMenu('open')}>Keep running</button>
                <button type="button" className="po-btn danger" disabled={menuBusy || !active} onClick={cancelTicket}>Cancel ticket</button>
              </div>
            </div> : <div className="po-confirm">
              <span>Delete <b>{project.name}</b>? Its tickets are cancelled and the room is emptied. Files in the folder are kept.</span>
              <div className="po-actions">
                <button type="button" className="po-btn ghost" onClick={() => setMenu('open')}>Keep it</button>
                <button type="button" className="po-btn danger" disabled={menuBusy} onClick={() => void remove()}>Delete project</button>
              </div>
            </div>}
            {menuError && <div className="po-error" role="alert">{menuError}</div>}
          </div>
        )}
      </header>
      {mode === 'claude' && <ClaudeBanner />}
      {needsGit && <GitBanner projectId={project.id} />}

      <div className="po-ticketbar">
        <div className="po-ticket-row">
          <span aria-hidden>{kindIcon(shown)}</span>
          {shown ? <span className="po-ticket-title" title={title}>{title}</span>
            : <span className="po-dim po-grow">no conversations yet — ask below</span>}
          {shown && <span className={`po-chip ${shown.status}`}>{shown.status === 'waiting' ? '⏸ waiting for you' : kindStatus(shown)}</span>}
          {queued.length > 0 && <span className="po-chip queued" title={queued.map(t => t.title).join('\n')}>+{queued.length} queued</span>}
          {threads.length > 0 && (
            <button type="button" className={`po-hbtn${past ? ' on' : ''}`} aria-expanded={past} onClick={() => { setPast(o => !o); setPastFilter(''); }}>
              Past conversations · {threads.length}
            </button>
          )}
        </div>
        {past && <PastConversations projectId={project.id} threads={threads} openRoot={openRoot} filter={pastFilter} onFilter={setPastFilter}
          inputRef={pastBox} onOpen={id => { setChosen(id); setFresh(false); setPast(false); }} onClose={() => setPast(false)} />}
        {(!shown || ticketKind(shown) === 'ticket') && <PipelineBar team={project.team} ticket={shown} />}
        {shown && isActive(shown) && ticketKind(shown) === 'ticket'
          ? <EtaBar ticket={shown} />
          : elsewhere && <EtaBar ticket={elsewhere} label={elsewhere.title} onOpen={() => { setChosen(rootOf(elsewhere.id, all)); setFresh(false); }} />}
        {shown?.status === 'failed' && shown.reason && (
          <div className="po-fail-row">
            <div className="po-error">failed: {shown.reason}</div>
            {canResume(shown) && <ResumeButton ticketId={shown.id} />}
          </div>
        )}
      </div>

      <nav className="po-tabs" role="tablist">
        {TABS.map(t => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={tab === t.id ? 'on' : ''} onClick={() => setTab(t.id)}>{t.label}</button>
        ))}
        <span className="po-grow" />
        <label className="po-filter">
          <span className="po-dim">filter</span>
          <select aria-label="Role filter" value={roleFilter} onChange={e => useOffice.getState().setRoleFilter(e.target.value as RoleId | 'all')}>
            <option value="all">All roles</option>
            {project.team.map(r => <option key={r} value={r}>{roleDef(r).emoji} {roleShort(r)}</option>)}
          </select>
        </label>
      </nav>

      {card && <CommandCard kind={card} project={project} onClose={() => setCard(null)} />}
      <div className="po-body">
        {tab === 'memory' ? <MemoryPanel projectId={project.id} />
          : tab === 'run' ? <DevServerPanel projectId={project.id} />
          : !shown ? <div className="po-scroll"><div className="po-empty po-welcome">
            <div className="po-welcome-title">{project.name} is ready.</div>
            <div>Ask a question, or describe a change — the PM answers, or plans it for your approval.</div>
          </div></div>
          : tab === 'feed' ? <Feed ticketIds={thread.map(t => t.id)} onShow={setTab} onEdit={t => composer.current?.prefill(t)} />
          : tab === 'raw' ? <RawLog ticketId={shown.id} />
          : tab === 'changes' ? <Changes ticketId={latestWith(t => !!diffs[t.id]?.length).id} repos={project.repos?.map(r => r.name)} />
          : <PlanView ticket={latestWith(t => !!t.plan)} />}
      </div>

      {running && <Working ticket={running} busy={stopBusy} error={stopError} onStop={() => void stop()} />}
      <Composer ref={composer} key={openRoot ?? ''} projectId={project.id} history={yourTexts} active={active} latest={shown} refocus={refocus} onEscape={() => escape(true)}
        onCreated={(created, followUp) => {
          // a follow-up stays in this conversation; a new conversation opens once its ticket arrives
          refocus.current = true; setFresh(false); setChosen(followUp ? openRoot ?? null : created?.id ?? null);
        }} onCommand={command}
        intercept={t => {
          const words = project.name.split(/[^a-zA-Z0-9-]+/);
          const i = pullIntent(t, words) ? 'pull' : pushIntent(t, words) ? 'push' : runIntent(t, project.name);
          return i ? command(i, '').then(out => out ?? '') : null;
        }} />
      {team && <TeamDialog project={project} onClose={() => setTeam(false)} />}
    </aside>
  );
}

const SHORTCUTS: [string, string][] = [
  ['Ctrl+K', 'New conversation'], ['Ctrl+/', 'Open the commands'], ['Esc', 'Stop the running answer · close popups'],
  ['↑', 'Recall your previous message (empty box)'], ['@', 'Mention a file'],
];

const WORK_STAGES: Stage[] = ['design', 'build', 'review', 'test', 'docs'];

/** "12s", "2m 05s". */
export const elapsed = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
};

/** "● Thinking… 12s   ■ Stop": shown while an agent works on the open conversation. */
function Working({ ticket, busy, error, onStop }: { ticket: Ticket; busy: boolean; error: string | null; onStop: () => void }) {
  const feed = useOffice(s => s.feed[ticket.id]);
  // counted from the owner's latest message to this ticket (or its creation)
  const since = useMemo(() => {
    const you = [...(feed ?? [])].reverse().find(f => f.kind === 'user');
    const t = Date.parse(you?.ts ?? ticket.createdAt);
    return Number.isFinite(t) ? t : Date.now();
  }, [feed, ticket.createdAt]);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const typing = feed?.[feed.length - 1]?.status === 'streaming';
  return (
    <div className="po-working">
      <span role="status" aria-label="Working" className="po-working-text">
        <span className="po-working-dot" aria-hidden>●</span> {typing ? 'Typing…' : 'Thinking…'} {elapsed(now - since)}
      </span>
      {error && <span className="po-error-text" role="alert">{error}</span>}
      <span className="po-grow" />
      <button type="button" className="po-btn po-stop" aria-keyshortcuts="Escape" disabled={busy} title="Stop (Esc)" onClick={onStop}>■ Stop</button>
    </div>
  );
}

/** Picks an interrupted / failed claude ticket up again; a 409 (e.g. another ticket running) shows inline. */
function ResumeButton({ ticketId }: { ticketId: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const resume = async () => {
    setBusy(true); setError(null);
    const r = await api('POST', paths.resume(ticketId));
    setBusy(false);
    if (!r.ok) setError(r.error);
  };
  return <>
    <button type="button" className="po-btn primary" disabled={busy} onClick={() => void resume()}>Resume ▸</button>
    {error && <span className="po-error-text" role="alert">{error}</span>}
  </>;
}

/** /status and /help: a local card at the top of the feed area (never persisted). */
function CommandCard({ kind, project, onClose }: { kind: 'status' | 'help'; project: Project; onClose: () => void }) {
  return (
    <section className="po-cmdcard" role="region" aria-label={kind === 'status' ? 'Status' : 'Commands'}>
      <div className="po-cmdcard-head">
        <b>{kind === 'status' ? '/status' : 'Commands'}</b>
        <span className="po-grow" />
        <button type="button" className="po-hbtn" aria-label="Close card" onClick={onClose}>✕</button>
      </div>
      {kind === 'status' ? <StatusRows project={project} /> : (
        <dl className="po-cmdcard-grid">
          {COMMANDS.map(c => <div key={c.name}><dt>/{c.name}{c.args ? ` ${c.args}` : ''}</dt><dd>{c.desc}</dd></div>)}
          {SHORTCUTS.map(([k, d]) => <div key={k}><dt>{k}</dt><dd>{d}</dd></div>)}
        </dl>
      )}
    </section>
  );
}

function StatusRows({ project }: { project: Project }) {
  const s = useClaudeStatus();
  const ends = s?.signInEndsAt ? new Date(s.signInEndsAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—';
  const repos = project.repos?.length ? project.repos.map(r => r.name).join(', ')
    : project.gitKind === 'none' ? 'not a git repo' : 'single repo (the folder)';
  const rows: [string, string][] = [
    ['Claude Code', !s ? 'checking…' : s.found ? `found${s.version ? ` · v${s.version}` : ''}` : 'not installed'],
    ['Logged in', !s ? '…' : s.loggedIn ? 'yes' : 'no'],
    ['Account', s?.accountType ?? '—'],
    ['Sign-in ends', ends],
    ['Agents', (project.agentsMode ?? 'claude') === 'claude' ? 'Claude Code' : 'Simulated'],
    ['Model', !project.model || project.model === 'default' ? "default (Claude Code's default)" : project.model],
    ['Repos', repos],
  ];
  return <dl className="po-cmdcard-grid">{rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>;
}

