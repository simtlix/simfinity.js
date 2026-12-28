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
    await vi.advanceTimersByTimeAsync(0);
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

  it('runs one trailing query when a batch arrives during a slow read', async () => {
    const { view, query, replace } = await setup();
    const pending = Promise.withResolvers();
    query.mockReturnValueOnce(pending.promise);
    view.refresh();
    view.invalidate();
    view.invalidate();
    await vi.advanceTimersByTimeAsync(2000);
    expect(query).toHaveBeenCalledTimes(1);
    pending.resolve(['older']);
    await vi.advanceTimersByTimeAsync(0);
    expect(query).toHaveBeenCalledTimes(2);
    expect(replace).toHaveBeenLastCalledWith(['current']);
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
    await vi.advanceTimersByTimeAsync(0);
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
