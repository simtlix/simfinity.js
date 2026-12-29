const done = Object.freeze({ done: true, value: undefined });

// Wrap the final GraphQL results, after subscribe(). Keep this same iterator
// for the host's revocation handler and return it to the transport.
export const retirable = source => {
  const iterator = source[Symbol.asyncIterator]();
  let closing;
  const close = () => {
    closing ??= Promise.resolve().then(() => iterator.return?.()).then(() => done);
    return closing;
  };
  return {
    [Symbol.asyncIterator]() { return this; },
    async next() {
      if (closing) return done;
      try {
        const result = await iterator.next();
        return closing ? done : result;
      } catch (error) {
        if (closing) return done;
        throw error;
      }
    },
    return: close,
    async throw(error) { await close(); throw error; },
  };
};
