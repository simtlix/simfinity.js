/* global window */
// One instance per authenticated view. query() must use the current user's
// normal list query and reject failed or incomplete reads.
export const reconcile = ({ query, replace, onError }) => {
  let stopped = false;
  let reading = false;
  let trailing = false;
  let quiet;
  let deadline;

  const cancelBatch = () => {
    clearTimeout(quiet);
    clearTimeout(deadline);
    deadline = undefined;
  };
  const refresh = async () => {
    if (stopped) return;
    cancelBatch();
    if (reading) {
      trailing = true;
      return;
    }
    reading = true;
    try {
      do {
        trailing = false;
        try {
          const rows = await query();
          if (!stopped) replace(rows);
        } catch (error) {
          if (!stopped) onError(error);
        }
      } while (trailing && !stopped);
    } finally {
      reading = false;
    }
  };

  const timer = setInterval(refresh, 30000);
  window.addEventListener('focus', refresh);
  refresh();
  return {
    refresh,
    invalidate() {
      if (stopped) return;
      if (reading) {
        trailing = true;
        return;
      }
      clearTimeout(quiet);
      quiet = setTimeout(refresh, 250);
      deadline ??= setTimeout(refresh, 1000);
    },
    stop() {
      stopped = true;
      cancelBatch();
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
    },
  };
};
