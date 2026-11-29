// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { PullButton, PushButton } from '../src/ui/Push';

let calls: string[];
beforeEach(() => {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    return new Response(JSON.stringify({ ok: true, results: [{ repo: 'p', ok: true, branch: 'main', remote: 'origin', upToDate: true }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('⬆ Push / ⬇ Pull ask before running', () => {
  it('a click only asks; Cancel, Escape and a click outside do nothing', () => {
    render(<div><PullButton projectId="p1" /><span data-testid="outside">x</span></div>);
    fireEvent.click(screen.getByLabelText('Pull from GitHub'));
    expect(screen.getByRole('dialog', { name: 'Confirm Pull from GitHub' })).toBeTruthy();
    fireEvent.click(screen.getByText('Cancel'));
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByLabelText('Pull from GitHub'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByLabelText('Pull from GitHub'));
    fireEvent.mouseDown(screen.getByTestId('outside'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(calls).toEqual([]);
  });

  it('Confirm runs it', async () => {
    render(<><PullButton projectId="p1" /><PushButton projectId="p1" /></>);
    fireEvent.click(screen.getByLabelText('Pull from GitHub'));
    fireEvent.click(screen.getByText('⬇ Pull'));
    await waitFor(() => expect(calls).toEqual(['POST /api/projects/p1/pull']));
    fireEvent.click(screen.getByLabelText('Push to GitHub'));
    expect(calls).toHaveLength(1);
    fireEvent.click(screen.getByText('⬆ Push'));
    await waitFor(() => expect(calls).toEqual(['POST /api/projects/p1/pull', 'POST /api/projects/p1/push']));
  });

  it('uncommitted changes: the note offers "Commit my changes & pull", which pulls with commitFirst', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      bodies.push(body);
      const result = body?.commitFirst
        ? { repo: 'p', ok: true, branch: 'main', remote: 'origin', commits: 2, fastForward: true, saved: ['package-lock.json'] }
        : { repo: 'p', ok: false, error: 'Your project folder has uncommitted changes (package-lock.json).', dirty: ['package-lock.json'] };
      return new Response(JSON.stringify({ ok: result.ok, results: [result] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    render(<PullButton projectId="p1" />);
    fireEvent.click(screen.getByLabelText('Pull from GitHub'));
    fireEvent.click(screen.getByText('⬇ Pull'));
    fireEvent.click(await screen.findByText('Commit my changes & pull'));
    expect(await screen.findByText('committed your changes (package-lock.json), then pulled 2 commits from origin/main')).toBeTruthy();
    expect(bodies).toEqual([{}, { commitFirst: true }]);
  });

  it('the popup stays inside a narrow drawer (never cut off on the left)', () => {
    const rect = (left: number, right: number, top = 0, bottom = 0) => ({ left, right, top, bottom, width: right - left, height: bottom - top, x: left, y: top, toJSON() {} }) as DOMRect;
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('po-drawer')) return rect(400, 650);
      if (this.classList.contains('po-push-wrap')) return rect(440, 470, 10, 40);
      return rect(0, 0);
    });
    render(<aside className="po-drawer"><PullButton projectId="p1" /></aside>);
    fireEvent.click(screen.getByLabelText('Pull from GitHub'));
    const box = screen.getByRole('dialog').style;
    expect(box.position).toBe('fixed');
    expect(parseFloat(box.left)).toBeGreaterThanOrEqual(408);
    expect(parseFloat(box.left) + parseFloat(box.width)).toBeLessThanOrEqual(642);
    expect(parseFloat(box.top)).toBe(46);
    spy.mockRestore();
  });
});
