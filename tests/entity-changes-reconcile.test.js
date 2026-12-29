import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reconcile } from '../examples/entity-changes/reconcile.js';

describe('scoped view reconciliation example', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const setup = async () => {
    const focus = new EventTarget();
    vi.stubGlobal('window', focus);
    const query = vi.fn(async () => ['current']);
    const replace = vi.fn();
    const onError = vi.fn();
    const view = reconcile({ query, replace, onError });
    await vi.advanceTimersByTimeAsync(250);
    expect(replace).toHaveBeenCalledWith(['current']);
    query.mockClear();
    replace.mockClear();
    return { focus, query, replace, onError, view };
  };

  it('coalesces hints after 250 ms of quiet and caps continuous traffic at one second', async () => {
    const { view, query } = await setup();
    for (let i = 0; i < 10; i++) {
      view.invalidate();
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(query).toHaveBeenCalledTimes(1);
    view.invalidate();
    await vi.advanceTimersByTimeAsync(200);
    view.invalidate();
    await vi.advanceTimersByTimeAsync(249);
    expect(query).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(query).toHaveBeenCalledTimes(2);
    view.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [120, false], [120, true], [1300, false], [1300, true],
  ])('spaces query starts during continuous hints (latency %i ms, rejecting %s)', async (latency, reject) => {
    const { view, query, replace, onError } = await setup();
    const starts = [];
    let revision = 0;
    query.mockImplementation(async () => {
      starts.push(Date.now());
      const atStart = revision;
      await new Promise(resolve => setTimeout(resolve, latency));
      if (reject) throw new Error('unavailable');
      return [atStart];
    });
    for (let i = 0; i < 200; i++) {
      revision++;
      view.invalidate();
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(starts.length).toBeLessThanOrEqual(10);
    expect(starts.length).toBeGreaterThanOrEqual(latency < 1000 ? 8 : 4);
    for (let i = 1; i < starts.length; i++) {
      expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(Math.max(1000, latency + (reject ? 1000 : 250)));
    }
    expect(onError.mock.calls.length > 0).toBe(reject);

    // A successful final read must also cover hints that arrived during the last failed read.
    query.mockImplementation(async () => [revision]);
    revision++;
    view.invalidate();
    await vi.advanceTimersByTimeAsync(3000);
    expect(replace).toHaveBeenLastCalledWith([201]);
    const count = query.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(query).toHaveBeenCalledTimes(count);
    view.stop();
  });

  it.each([false, true])('retains a final batch during a slow read (rejecting %s)', async reject => {
    const { view, query, replace } = await setup();
    const pending = Promise.withResolvers();
    query.mockReturnValueOnce(pending.promise);
    view.refresh();
    view.invalidate();
    view.invalidate();
    await vi.advanceTimersByTimeAsync(2000);
    expect(query).toHaveBeenCalledTimes(1);
    if (reject) pending.reject(new Error('unavailable'));
    else pending.resolve(['older']);
    await vi.advanceTimersByTimeAsync(reject ? 999 : 249);
    expect(query).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(query).toHaveBeenCalledTimes(2);
    expect(replace).toHaveBeenLastCalledWith(['current']);
    await vi.advanceTimersByTimeAsync(2000);
    expect(query).toHaveBeenCalledTimes(2);
    view.stop();
  });

  it('waits for the independent timer if a failed read loses the last hint', async () => {
    const { query, replace, view } = await setup();
    query.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(['changed without a hint']);
    view.refresh();
    await vi.advanceTimersByTimeAsync(29000);
    expect(query).toHaveBeenCalledOnce();
    expect(replace).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(replace).toHaveBeenCalledWith(['changed without a hint']);
    view.stop();
  });

  it('recovers without a hint on reconnect, focus and a periodic refresh, including after failure', async () => {
    const { focus, view, query, replace, onError } = await setup();
    query.mockRejectedValueOnce(new Error('offline'));
    view.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledOnce();
    expect(replace).not.toHaveBeenCalled();
    focus.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(999);
    expect(query).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(replace).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30000);
    expect(replace).toHaveBeenCalledTimes(2);
    view.stop();
  });

  it('retires timers, listeners, queued refreshes and late results when the user changes', async () => {
    const { focus, view, query, replace } = await setup();
    const pending = Promise.withResolvers();
    query.mockReturnValueOnce(pending.promise);
    view.invalidate();
    view.refresh();
    view.invalidate();
    view.stop();
    pending.resolve(['previous user']);
    focus.dispatchEvent(new Event('focus'));
    view.refresh();
    view.invalidate();
    await vi.advanceTimersByTimeAsync(60000);
    expect(query).toHaveBeenCalledOnce();
    expect(replace).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
