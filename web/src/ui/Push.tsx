import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, paths } from './api';

export interface PushRepoResult {
  repo: string; ok: boolean; branch?: string; remote?: string; upToDate?: boolean; error?: string;
}

/** One line per repo: what was pushed where, already up to date, or git's error. */
export function pushSummary(results: PushRepoResult[], multi: boolean): string {
  return results.map(r => {
    const who = multi ? `${r.repo}: ` : '';
    if (!r.ok) return `${who}push failed — ${r.error ?? 'unknown error'}`;
    const where = `${r.remote}/${r.branch}`;
    return `${who}${r.upToDate ? `already up to date on ${where}` : `pushed ${r.branch} to ${where}`}`;
  }).join('\n');
}

/** Asks the office server to push the project's checked-out branch(es); resolves to a summary text. */
export async function pushProject(projectId: string): Promise<{ ok: boolean; text: string }> {
  const r = await api<{ ok: boolean; results: PushRepoResult[] }>('POST', paths.push(projectId));
  if (!r.ok) return { ok: false, text: r.error };
  const results = r.data?.results ?? [];
  return { ok: !!r.data?.ok, text: pushSummary(results, results.length > 1) || 'Nothing to push' };
}

export interface BranchRepoResult { repo: string; ok: boolean; branch?: string; previous?: string; created?: boolean; error?: string }

/** /branch: asks the office server to create/switch to the branch in the project's repo(s); resolves to a summary text. */
export async function branchProject(projectId: string, name: string): Promise<{ ok: boolean; text: string }> {
  const r = await api<{ ok: boolean; results: BranchRepoResult[] }>('POST', paths.branch(projectId), { name });
  if (!r.ok) return { ok: false, text: r.error };
  const results = r.data?.results ?? [];
  const multi = results.length > 1;
  const text = results.map(x => {
    const who = multi ? `${x.repo}: ` : '';
    if (!x.ok) return `${who}could not switch to ${name} — ${x.error ?? 'unknown error'}`;
    if (x.previous === x.branch) return `${who}already on ${x.branch}`;
    return `${who}${x.created ? `created ${x.branch} from ${x.previous} and switched to it` : `switched to ${x.branch} (was ${x.previous})`}`;
  }).join('\n');
  return { ok: !!r.data?.ok, text: text || 'Nothing to switch' };
}

const PUSH_VERB = /^(?:push|publish|upload|sync)$/;
const PUSH_FILLER = new Set(['it', 'this', 'that', 'my', 'the', 'our', 'changes', 'change', 'code', 'work', 'commits', 'commit',
  'branch', 'project', 'repo', 'repository', 'to', 'on', 'into', 'github', 'git', 'remote', 'origin', 'now', 'please', 'pls', 'up', 'all',
  'everything', 'online', 'it\'s']);
const POLITE = /^(?:(?:hey|ok|okay|please|pls|plz|can|could|would|will|you|u|just|go|ahead|and|now)\s+)+/;

/**
 * A short chat line that only asks to push ("push it", "push to github", "git push", "commit and push to github").
 * Longer requests ("push the button color darker") stay a request for the team.
 */
export function pushIntent(text: string, branchWords: string[] = []): boolean {
  const t = text.toLowerCase().replace(/[?!.。,]+/g, ' ').replace(/\s+/g, ' ').trim().replace(POLITE, '');
  if (!t) return false;
  let words = t.split(' ');
  if (words[0] === 'git' && words[1] === 'push') words = words.slice(1);
  if (words[0] === 'commit' && words[1] === 'and' && words[2] === 'push') words = words.slice(2);
  if (words.length > 6 || !PUSH_VERB.test(words[0])) return false;
  const rest = words.slice(1);
  if (words[0] !== 'push' && !rest.includes('github') && !rest.includes('remote')) return false; // "sync it" alone is vague
  const own = new Set(branchWords.map(w => w.toLowerCase()));
  return rest.every(w => PUSH_FILLER.has(w) || own.has(w));
}

export interface PullRepoResult {
  repo: string; ok: boolean; branch?: string; remote?: string; upToDate?: boolean; commits?: number; fastForward?: boolean;
  error?: string; conflicts?: string[]; dirty?: string[]; saved?: string[];
}

/** One line per repo: how many commits came in, already up to date, or git's error. */
export function pullSummary(results: PullRepoResult[], multi: boolean, ticket?: { title: string }): string {
  return results.map(r => {
    const who = multi ? `${r.repo}: ` : '';
    if (!r.ok) {
      const fix = r.dirty?.length ? ' Commit them first: ⬇ Pull offers to do it for you.'
        : !r.conflicts?.length ? '' : ticket ? ' — the team is resolving it in a ticket, then it merges in'
          : ' — send the team a ticket naming these files, or resolve them in your git client';
      const kept = r.saved?.length ? ` Your changes were saved as a commit first (${r.saved.join(', ')}).` : '';
      return `${who}pull failed — ${r.error ?? 'unknown error'}${fix}${kept}`;
    }
    const where = `${r.remote}/${r.branch}`;
    if (r.upToDate) return `${who}already up to date with ${where}`;
    const n = r.commits ?? 0;
    const kept = r.saved?.length ? `committed your changes (${r.saved.join(', ')}), then ` : '';
    return `${who}${kept}pulled ${n} commit${n === 1 ? '' : 's'} from ${where}${r.fastForward ? '' : ' (merged with your work)'}`;
  }).join('\n');
}

/** A follow-up the result note offers (e.g. "Commit my changes & pull" after uncommitted changes blocked a pull). */
export interface GitRetry { label: string; act: () => Promise<GitOutcome> }
export interface GitOutcome { ok: boolean; text: string; retry?: GitRetry }

/**
 * Asks the office server to pull the project's checked-out branch(es); resolves to a summary text.
 * commitFirst: save the owner's uncommitted changes as a commit before merging (only when there is something to pull).
 */
export async function pullProject(projectId: string, commitFirst = false): Promise<GitOutcome> {
  const r = await api<{ ok: boolean; results: PullRepoResult[]; ticket?: { id: string; title: string } }>('POST', paths.pull(projectId),
    commitFirst ? { commitFirst: true } : {});
  if (!r.ok) return { ok: false, text: r.error };
  const results = r.data?.results ?? [];
  const dirty = !commitFirst && results.some(x => x.dirty?.length);
  return {
    ok: !!r.data?.ok, text: pullSummary(results, results.length > 1, r.data?.ticket) || 'Nothing to pull',
    ...(dirty ? { retry: { label: 'Commit my changes & pull', act: () => pullProject(projectId, true) } } : {}),
  };
}

const PULL_FILLER = new Set([...PUSH_FILLER, 'from', 'latest', 'newest', 'new', 'updates', 'down', 'in', 'remote\'s']);

/**
 * A short chat line that only asks to pull ("pull", "git pull", "pull from github", "pull the latest changes", "fetch and pull").
 * Longer requests ("pull the user list from the API") stay a request for the team.
 */
export function pullIntent(text: string, branchWords: string[] = []): boolean {
  const t = text.toLowerCase().replace(/[?!.。,]+/g, ' ').replace(/\s+/g, ' ').trim().replace(POLITE, '');
  if (!t) return false;
  let words = t.split(' ');
  if (words[0] === 'git' && words[1] === 'pull') words = words.slice(1);
  if (words[0] === 'fetch' && words[1] === 'and' && words[2] === 'pull') words = words.slice(2);
  if (words.length > 6 || words[0] !== 'pull') return false;
  const own = new Set(branchWords.map(w => w.toLowerCase()));
  return words.slice(1).every(w => PULL_FILLER.has(w) || own.has(w));
}

/** Header control: ⬇ Pull, with the result in a small note under it. */
export function PullButton({ projectId }: { projectId: string }) {
  return <GitButton icon="⬇" label="Pull from GitHub" act={() => pullProject(projectId)} confirmLabel="Pull"
    question="Pull the latest of your checked-out branch from GitHub and merge it in? A conflict changes nothing and opens a ticket for the team."
    title="Fetch and merge the latest of the checked-out branch from GitHub with your git login (/pull)" />;
}

/** Header control: ⬆ Push, with the result in a small note under it. */
export function PushButton({ projectId }: { projectId: string }) {
  return <GitButton icon="⬆" label="Push to GitHub" act={() => pushProject(projectId)} confirmLabel="Push"
    question="Push your checked-out branch to GitHub? Everything committed on it becomes public on the remote."
    title="Push the checked-out branch to GitHub with your git login (/push)" />;
}

/** A header git action: the first click only asks (an accidental click does nothing); Confirm runs it. */
function GitButton({ icon, label, title, question, confirmLabel, act }: {
  icon: string; label: string; title: string; question: string; confirmLabel: string; act: () => Promise<GitOutcome>;
}) {
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState<GitOutcome | null>(null);
  const wrap = useRef<HTMLSpanElement>(null);
  const confirmBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!note?.ok) return;
    const t = setTimeout(() => setNote(null), 8000);
    return () => clearTimeout(t);
  }, [note]);
  useEffect(() => {
    if (!asking) return;
    confirmBtn.current?.focus();
    const away = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setAsking(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setAsking(false); } };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc, true);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc, true); };
  }, [asking]);
  // the header sits in a narrow drawer: place the popup under the button but inside the drawer (or the window)
  const [pos, setPos] = useState<React.CSSProperties>({});
  const open = asking || !!note;
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const btn = wrap.current?.getBoundingClientRect();
      if (!btn) return;
      const box = wrap.current?.closest('.po-drawer')?.getBoundingClientRect() ?? { left: 0, right: window.innerWidth };
      const gutter = 8;
      const room = Math.max(160, box.right - box.left - 2 * gutter);
      const width = Math.min(asking ? 300 : 360, room);
      const left = Math.min(Math.max(btn.right - width, box.left + gutter), box.right - gutter - width);
      setPos({ position: 'fixed', top: btn.bottom + 6, left, right: 'auto', width, maxWidth: room });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open, asking]);
  const run = async (what: () => Promise<GitOutcome> = act) => {
    setAsking(false); setBusy(true); setNote(null);
    setNote(await what());
    setBusy(false);
  };
  return <span className="po-push-wrap" ref={wrap}>
    <button type="button" className={`po-hbtn po-push${asking ? ' on' : ''}`} disabled={busy} aria-label={label} aria-expanded={asking}
      title={title} onClick={() => { setNote(null); setAsking(a => !a); }}>
      {busy ? `${icon}…` : note && !note.ok ? `⚠${icon}` : icon}
    </button>
    {asking && (
      <span className="po-push-msg po-push-ask" style={pos} role="dialog" aria-label={`Confirm ${label}`}>
        <span>{question}</span>
        <span className="po-actions">
          <button type="button" className="po-btn ghost" onClick={() => setAsking(false)}>Cancel</button>
          <button type="button" className="po-btn" ref={confirmBtn} onClick={() => void run()}>{icon} {confirmLabel}</button>
        </span>
      </span>
    )}
    {note && !asking && (note.retry ? (
      <span className="po-push-msg po-push-ask err" style={pos} role="status">
        <span>{note.text}</span>
        <span className="po-actions">
          <button type="button" className="po-btn ghost" onClick={() => setNote(null)}>Dismiss</button>
          <button type="button" className="po-btn" onClick={() => void run(note.retry!.act)}>{note.retry.label}</button>
        </span>
      </span>
    ) : (
      <span className={`po-push-msg${note.ok ? ' ok' : ' err'}`} style={pos} role="status" title="Click to dismiss" onClick={() => setNote(null)}>{note.text}</span>
    ))}
  </span>;
}
