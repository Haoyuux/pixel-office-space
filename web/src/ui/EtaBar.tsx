import { useEffect, useState } from 'react';
import type { Ticket } from '@office/shared';
import { api, paths } from './api';
import { STAGE_LABEL } from './format';

/** GET /api/tickets/:id/eta (server/src/eta.ts). */
export interface TicketEta {
  steps: { stage: keyof typeof STAGE_LABEL; state: 'done' | 'active' | 'todo'; estMs: number }[];
  leftMs: number; finishAt?: string; progress: number; waiting?: string; rough: boolean; at: string;
}

const GATE_WAIT: Record<string, string> = {
  plan: 'your plan approval', final: 'your final review', stuck: 'your decision (stuck)', install: 'your install approval',
};

/** "about 1 min", "about 18 min", "about 1 h 05 min". */
export function aboutLeft(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  return m < 60 ? `about ${m} min` : `about ${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

/** "12:34" in the viewer's own clock. */
export const clock = (d: Date) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** The line under the bar: where it is, what is left, and when it should be done. */
export function etaText(eta: TicketEta, now: number): string {
  const total = eta.steps.length;
  const i = eta.steps.findIndex(s => s.state === 'active');
  const step = i >= 0 ? `${STAGE_LABEL[eta.steps[i].stage] ?? eta.steps[i].stage} · step ${i + 1} of ${total}` : `${total} steps`;
  if (eta.waiting) {
    const after = eta.waiting === 'final' ? 'then it merges' : `then ${aboutLeft(eta.leftMs)} of work`;
    return `Waiting for ${GATE_WAIT[eta.waiting] ?? 'you'} · ${after}`;
  }
  // count down locally between refreshes (the server estimate is from eta.at)
  const left = Math.max(0, eta.leftMs - (now - Date.parse(eta.at)));
  const late = left === 0;
  const finish = eta.finishAt ? clock(new Date(Math.max(Date.parse(eta.finishAt), now))) : '';
  return `${step} · ${late ? 'taking longer than usual' : `${aboutLeft(left)} left`}${finish ? ` · done around ${finish}` : ''}`;
}

const REFRESH_MS = 30_000;

/**
 * Progress bar + expected finish time of a live ticket. The estimate comes from this project's past stage times
 * (defaults until there is history); it refreshes on every stage/gate change and every 30 s, and counts down in between.
 */
export function EtaBar({ ticket, label, onOpen }: { ticket: Ticket; label?: string; onOpen?: () => void }) {
  const [eta, setEta] = useState<TicketEta | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let alive = true;
    const load = async () => {
      const r = await api<TicketEta>('GET', paths.eta(ticket.id));
      // an older server (no /eta) or an odd reply: no bar rather than a broken one
      if (alive && r.ok && Array.isArray(r.data?.steps) && typeof r.data?.leftMs === 'number') setEta(r.data);
    };
    void load();
    const id = setInterval(() => void load(), REFRESH_MS);
    return () => { alive = false; clearInterval(id); };
  }, [ticket.id, ticket.stage, ticket.status, ticket.openGate, ticket.plan]);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  if (!eta) return null;
  const pct = Math.round(eta.progress * 100);
  const text = etaText(eta, now);
  const body = <>
    <div className={`po-eta-track${eta.waiting ? ' waiting' : ''}`} role="progressbar" aria-label="Ticket progress"
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-valuetext={text}>
      <div className="po-eta-fill" style={{ width: `${pct}%` }} />
    </div>
    <div className="po-eta-text">
      {label && <b className="po-eta-label">{label}</b>}
      <span>{text}</span>
      <span className="po-grow" />
      <span className="po-eta-pct">{pct}%</span>
    </div>
  </>;
  const title = eta.rough ? 'Rough estimate: this project has no finished tickets yet, so typical times are used'
    : "Estimated from how long this project's recent tickets took per stage (time waiting for you is not counted)";
  return onOpen
    ? <button type="button" className="po-eta clickable" title={`${title}\nClick to open this ticket`} onClick={onOpen}>{body}</button>
    : <div className="po-eta" title={title}>{body}</div>;
}
