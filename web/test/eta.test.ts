import { describe, it, expect } from 'vitest';
import { aboutLeft, clock, etaText, type TicketEta } from '../src/ui/EtaBar';

const AT = Date.parse('2026-11-29T12:00:00Z');
const eta = (o: Partial<TicketEta>): TicketEta => ({
  steps: [{ stage: 'plan', state: 'done', estMs: 0 }, { stage: 'build', state: 'active', estMs: 0 }, { stage: 'test', state: 'todo', estMs: 0 }],
  leftMs: 18 * 60_000, finishAt: new Date(AT + 18 * 60_000).toISOString(), progress: 0.4, rough: false, at: new Date(AT).toISOString(), ...o,
});

describe('EtaBar text', () => {
  it('step, time left and the clock time it should be done', () => {
    expect(etaText(eta({}), AT)).toBe(`Build · step 2 of 3 · about 18 min left · done around ${clock(new Date(AT + 18 * 60_000))}`);
  });
  it('counts down between refreshes, then says it is taking longer', () => {
    expect(etaText(eta({}), AT + 8 * 60_000)).toContain('about 10 min left');
    expect(etaText(eta({}), AT + 30 * 60_000)).toContain('taking longer than usual');
  });
  it('at a gate: waiting for the owner, then the work left', () => {
    expect(etaText(eta({ waiting: 'plan', finishAt: undefined }), AT)).toBe('Waiting for your plan approval · then about 18 min of work');
    expect(etaText(eta({ waiting: 'final', finishAt: undefined }), AT)).toBe('Waiting for your final review · then it merges');
  });
  it('aboutLeft', () => {
    expect(aboutLeft(10_000)).toBe('about 1 min');
    expect(aboutLeft(65 * 60_000)).toBe('about 1 h 05 min');
  });
});
