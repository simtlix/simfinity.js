/* global window */
// One instance per authenticated view. query() must use the current user's
// normal list query and reject failed or incomplete reads.
export const reconcile = ({ query, replace, onError }) => {
  let stopped = false;
  let busy = false;
  let trailing = false;
  let quiet;
  let deadline;
  let resume;

  const cancelBatch = () => {
    clearTimeout(quiet);
    clearTimeout(deadline);
    deadline = undefined;
  };
  const refresh = async () => {
    if (stopped) return;
    cancelBatch();
    if (busy) {
      trailing = true;
      return;
    }
    busy = true;
    trailing = false;
    let pause = 250;
    try {
      const rows = await query();
      if (!stopped) replace(rows);
    } catch (error) {
      pause = 1000;
      if (!stopped) onError(error);
    } finally {
      // Even a read slower than the batch deadline gets a break. A failure
      // alone never requests a retry.
      if (!stopped) resume = setTimeout(() => {
        busy = false;
        if (trailing) refresh();
      }, pause);
    }
  };

  const timer = setInterval(refresh, 30000);
  window.addEventListener('focus', refresh);
  refresh();
  return {
    refresh,
    invalidate() {
      // Batch hints even during a read. Once due, one refresh covers all of them.
      if (stopped || trailing) return;
      clearTimeout(quiet);
      quiet = setTimeout(refresh, 250);
      deadline ??= setTimeout(refresh, 1000);
    },
    stop() {
      stopped = true;
      cancelBatch();
      clearTimeout(resume);
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
    },
  };
};
