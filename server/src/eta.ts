import type { GateKind, RoleId, ServerEvent, Stage, Ticket } from '@office/shared';

/** A ticket's stages in order (the plan, then the work stages its plan tasks). */
export type EtaStage = Exclude<Stage, 'done'>;
const WORK: EtaStage[] = ['design', 'build', 'review', 'test', 'docs'];
const STAGE_ROLES: Record<Exclude<EtaStage, 'plan'>, RoleId[]> = {
  design: ['uiux'], build: ['frontend', 'backend', 'devops'], review: ['techlead', 'security'], test: ['qa'], docs: ['writer'],
};

/** Used until a project has history of its own (typical Claude Code runs). */
export const DEFAULT_STAGE_MS: Record<EtaStage, number> = {
  plan: 2 * 60_000, design: 6 * 60_000, build: 12 * 60_000, review: 5 * 60_000, test: 8 * 60_000, docs: 4 * 60_000,
};
/** How many recent runs of a stage the typical time is taken from. */
const SAMPLES = 15;
/** A stage that has run longer than expected still counts this share of its estimate as left. */
const MIN_LEFT = 0.15;

const ENDS = new Set<ServerEvent['type']>(['ticket.stage', 'gate.open', 'ticket.done', 'ticket.failed', 'ticket.cancelled', 'ticket.answered']);

/**
 * How long each stage took, per run of it, from the ticket logs: from its ticket.stage event to whatever ended it
 * (the next stage, a gate opening, or the ticket ending). Time spent waiting at a gate for the owner is not counted.
 */
export function stageSamples(logs: ServerEvent[][]): Record<EtaStage, number[]> {
  const out: Record<EtaStage, number[]> = { plan: [], design: [], build: [], review: [], test: [], docs: [] };
  for (const events of logs) {
    let cur: { stage: EtaStage; at: number } | null = null;
    for (const e of events) {
      if (!ENDS.has(e.type)) continue;
      const at = Date.parse(e.ts ?? '');
      if (!Number.isFinite(at)) continue;
      if (cur) {
        const ms = at - cur.at;
        if (ms > 0 && ms < 6 * 3600_000) out[cur.stage].push(ms);
        cur = null;
      }
      if (e.type === 'ticket.stage' && e.stage !== 'done') cur = { stage: e.stage, at };
    }
  }
  return out;
}

/** Typical time per stage: the median of its recent runs, else the default. */
export function typicalStageMs(samples: Record<EtaStage, number[]>): Record<EtaStage, number> {
  const out = { ...DEFAULT_STAGE_MS };
  for (const s of Object.keys(out) as EtaStage[]) {
    const recent = samples[s].slice(-SAMPLES).sort((a, b) => a - b);
    if (recent.length >= 2) out[s] = recent[Math.floor(recent.length / 2)];
  }
  return out;
}

export interface EtaStep { stage: EtaStage; state: 'done' | 'active' | 'todo'; estMs: number }
export interface TicketEta {
  steps: EtaStep[];
  /** Expected time left, counting from `at` (ms). Excludes time the owner takes at gates. */
  leftMs: number;
  /** at + leftMs as an ISO time; absent while a gate waits for the owner (it depends on when they answer). */
  finishAt?: string;
  /** 0..1 share of the expected work done. */
  progress: number;
  /** The gate waiting for the owner, if any. */
  waiting?: GateKind;
  /** true when no stage has history yet (defaults only). */
  rough: boolean;
  at: string;
}

/** The stages this ticket will run: the plan, then each work stage its plan tasks (as the orchestrator decides it). */
export function plannedStages(ticket: Ticket, team: RoleId[]): EtaStage[] {
  if (ticket.answered || ticket.mode === 'ask') return ['plan'];
  const tasked = new Set((ticket.plan?.tasks ?? []).map(t => t.role).filter(r => team.includes(r)));
  if ([...STAGE_ROLES.design, ...STAGE_ROLES.build].some(r => tasked.has(r))) {
    for (const r of [...STAGE_ROLES.review, ...STAGE_ROLES.test]) if (team.includes(r)) tasked.add(r);
  }
  // no plan yet: assume the usual build → review → test (when the team has those roles)
  if (!ticket.plan) for (const r of ['frontend', 'techlead', 'qa'] as RoleId[]) if (team.includes(r)) tasked.add(r);
  return ['plan', ...WORK.filter(s => STAGE_ROLES[s as Exclude<EtaStage, 'plan'>].some(r => tasked.has(r)))];
}

/** Estimate a live ticket from its events, the project's typical stage times, and the time now. */
export function ticketEta(ticket: Ticket, events: ServerEvent[], team: RoleId[], typical: Record<EtaStage, number>, rough: boolean, now: Date): TicketEta {
  const stages = plannedStages(ticket, team);
  const at = now.getTime();
  const lastStage = [...events].reverse().find(e => e.type === 'ticket.stage') as Extract<ServerEvent, { type: 'ticket.stage' }> | undefined;
  const current = (ticket.stage && ticket.stage !== 'done' ? ticket.stage : lastStage?.stage) as EtaStage | undefined;
  let idx = current ? stages.indexOf(current) : 0;
  if (idx < 0) idx = 0;
  // time in the current stage, gate waits taken out (a gate opened after the stage started and is still open)
  const started = lastStage ? Date.parse(lastStage.ts) : Date.parse(ticket.createdAt);
  const gateOpen = ticket.openGate ? [...events].reverse().find(e => e.type === 'gate.open') : undefined;
  const until = gateOpen ? Math.min(at, Date.parse(gateOpen.ts)) : at;
  const spent = Number.isFinite(started) ? Math.max(0, until - started) : 0;
  // a final gate means every stage ran: only the merge is left
  const allDone = ticket.openGate === 'final';
  const steps: EtaStep[] = stages.map((stage, i) => ({
    stage, estMs: typical[stage],
    state: allDone || i < idx ? 'done' : i === idx && ticket.status !== 'queued' ? 'active' : 'todo',
  }));
  let leftMs = 0;
  let doneMs = 0;
  for (const s of steps) {
    if (s.state === 'done') { doneMs += s.estMs; continue; }
    if (s.state === 'active') {
      const left = Math.max(s.estMs - spent, s.estMs * MIN_LEFT);
      leftMs += left; doneMs += s.estMs - left;
    } else leftMs += s.estMs;
  }
  const total = doneMs + leftMs;
  return {
    steps, leftMs: Math.round(leftMs), progress: total ? Math.min(0.99, doneMs / total) : 0, rough, at: now.toISOString(),
    ...(ticket.openGate ? { waiting: ticket.openGate } : { finishAt: new Date(at + leftMs).toISOString() }),
  };
}
