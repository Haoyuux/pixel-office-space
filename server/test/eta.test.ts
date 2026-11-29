import { describe, it, expect } from 'vitest';
import type { ServerEvent, Ticket } from '@office/shared';
import { DEFAULT_STAGE_MS, plannedStages, stageSamples, ticketEta, typicalStageMs } from '../src/eta';

const T0 = Date.parse('2026-11-29T12:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const base = { projectId: 'p', ticketId: 't', seq: 0 };
const stage = (s: string, min: number) => ({ ...base, type: 'ticket.stage', stage: s, roles: [], ts: at(min) }) as ServerEvent;
const gate = (g: string, min: number) => ({ ...base, type: 'gate.open', gate: g, payload: null, ts: at(min) }) as ServerEvent;
const done = (min: number) => ({ ...base, type: 'ticket.done', ts: at(min) }) as ServerEvent;

const TEAM = ['pm', 'uiux', 'frontend', 'techlead', 'qa'] as const;
const plan = { summary: '', acceptance: [], areas: [], tasks: [{ role: 'uiux', text: '', files: [] }, { role: 'frontend', text: '', files: [] }] };
const ticket = (o: Partial<Ticket>): Ticket => ({
  id: 't', projectId: 'p', title: 'x', text: 'x', status: 'running', stage: 'build', agentStates: {}, createdAt: at(0),
  agentsMode: 'claude', mode: 'ticket', plan: plan as Ticket['plan'], ...o,
});

describe('stage history', () => {
  it('measures each stage run up to whatever ended it, leaving out the time a gate waits for the owner', () => {
    const s = stageSamples([[stage('plan', 0), gate('plan', 2), stage('build', 30), stage('review', 40), done(45)]]);
    expect(s.plan).toEqual([2 * 60_000]);   // not the 28 min the owner took to approve
    expect(s.build).toEqual([10 * 60_000]);
    expect(s.review).toEqual([5 * 60_000]);
  });

  it('typical time is the median of recent runs; defaults until a stage ran twice', () => {
    const t = typicalStageMs({ ...stageSamples([]), build: [4, 20, 6].map(m => m * 60_000), test: [60_000] });
    expect(t.build).toBe(6 * 60_000);
    expect(t.test).toBe(DEFAULT_STAGE_MS.test);
  });
});

describe('ticketEta', () => {
  const typical = { ...DEFAULT_STAGE_MS, plan: 60_000, design: 4 * 60_000, build: 10 * 60_000, review: 2 * 60_000, test: 4 * 60_000 };

  it('plans the stages the plan tasks: plan, design, build, review, test (team roles only)', () => {
    expect(plannedStages(ticket({}), [...TEAM])).toEqual(['plan', 'design', 'build', 'review', 'test']);
    expect(plannedStages(ticket({ mode: 'ask' }), [...TEAM])).toEqual(['plan']);
  });

  it('mid-build: counts the time left in this stage plus the later ones, and gives a finish time', () => {
    const t = ticket({ stage: 'build' });
    const eta = ticketEta(t, [stage('plan', 0), gate('plan', 1), stage('design', 2), stage('build', 6)], [...TEAM], typical, false, new Date(T0 + 10 * 60_000));
    expect(eta.steps.map(s => s.state)).toEqual(['done', 'done', 'active', 'todo', 'todo']);
    expect(eta.leftMs).toBe((6 + 2 + 4) * 60_000); // build 10 - 4 spent, review 2, test 4
    expect(eta.finishAt).toBe(at(22));
    expect(eta.progress).toBeCloseTo((1 + 4 + 4) / 21);
  });

  it('a stage running long still counts a little time left, never zero', () => {
    const t = ticket({ stage: 'test' });
    const eta = ticketEta(t, [stage('test', 0)], [...TEAM], typical, false, new Date(T0 + 60 * 60_000));
    expect(eta.leftMs).toBe(Math.round(4 * 60_000 * 0.15));
    expect(eta.progress).toBeLessThan(1);
  });

  it('waiting at a gate: no finish time (it depends on the owner), time at the gate not counted', () => {
    const t = ticket({ stage: 'plan', status: 'waiting', openGate: 'plan' });
    const eta = ticketEta(t, [stage('plan', 0), gate('plan', 1)], [...TEAM], typical, false, new Date(T0 + 90 * 60_000));
    expect(eta.waiting).toBe('plan');
    expect(eta.finishAt).toBeUndefined();
    expect(eta.leftMs).toBe((Math.max(0, 60_000 - 60_000) || 60_000 * 0.15) + (4 + 10 + 2 + 4) * 60_000);
  });
});

describe('GET /api/tickets/:id/eta', () => {
  it('estimates a live ticket; 404 for an unknown one', async () => {
    const { default: request } = await import('supertest');
    const { join } = await import('node:path');
    const { createOffice } = await import('../src/app');
    const { SimulatedOrchestrator } = await import('../src/orchestrator/simulated');
    const { TicketLog } = await import('../src/ticketLog');
    const { tmp, projectDir, ManualScheduler } = await import('./helpers');
    const dataDir = tmp();
    const log = new TicketLog(join(dataDir, 'projects'));
    const office = createOffice({ dataDir, log, orchestrator: new SimulatedOrchestrator({ log, scheduler: new ManualScheduler() }) });
    try {
      const p = (await request(office.server).post('/api/projects')
        .send({ name: 'Folio', folder: projectDir('Folio'), accent: 'cyan', team: ['pm', 'frontend', 'qa'] })).body;
      const t = (await request(office.server).post(`/api/projects/${p.id}/tickets`).send({ text: 'Add a footer', mode: 'ticket' })).body;
      const r = await request(office.server).get(`/api/tickets/${t.id}/eta`);
      expect(r.status).toBe(200);
      expect(r.body.steps[0].stage).toBe('plan');
      expect(r.body.rough).toBe(true);
      expect(r.body.leftMs).toBeGreaterThan(0);
      expect((await request(office.server).get('/api/tickets/nope/eta')).status).toBe(404);
    } finally { office.close(); }
  });
});
