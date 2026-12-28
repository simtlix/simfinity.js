import SimfinityError from './errors/simfinity.error.js';

const callbackNames = {
  save: 'onSaveCommitted', update: 'onUpdateCommitted', delete: 'onDeleteCommitted',
  state_changed: 'onTransitionCommitted',
};

// Copy ordinary values without JSON coercion, preserving opaque custom scalar instances.
const snapshot = (value, copies = new Map()) => {
  if (!value || typeof value !== 'object') return value;
  if (copies.has(value)) return copies.get(value);
  if (value instanceof Date) return new Date(value.getTime());
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return value;
  const copy = Array.isArray(value) ? new Array(value.length) : Object.create(prototype);
  copies.set(value, copy);
  for (const [key, entry] of Object.entries(value)) {
    Object.defineProperty(copy, key, { value: snapshot(entry, copies), writable: true, enumerable: true, configurable: true });
  }
  return copy;
};

const reportFailure = (typeName, operation, callbackName) => {
  // Never log the record, request, or arbitrary error contents by default.
  try { console.error('After-commit callback failed', { typeName, operation, callbackName }); } catch { /* Best effort. */ }
};

export const createAfterCommit = (adapter) => {
  let onError;
  let publisher;
  const warned = new Set();
  const configure = (options = {}) => {
    if (!options || typeof options !== 'object' || Array.isArray(options)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(options))
      || Reflect.ownKeys(options).some((key) => key !== 'onError')
      || (options.onError !== undefined && typeof options.onError !== 'function')) {
      throw new SimfinityError('Invalid after-commit configuration', 'INVALID_AFTER_COMMIT_OPTIONS', 400);
    }
    onError = options.onError;
  };
  const assertSupported = () => {
    if (typeof adapter.enqueueAfterCommit !== 'function') {
      throw new SimfinityError('The adapter does not support after-commit callbacks', 'UNSUPPORTED_AFTER_COMMIT', 500);
    }
  };
  const setPublisher = (publish, report) => {
    assertSupported();
    publisher = { publish, report };
  };
  const validate = (controller) => {
    if (publisher) assertSupported();
    for (const name of Object.values(callbackNames)) {
      const callback = controller?.[name];
      if (callback == null) continue;
      if (typeof callback !== 'function') {
        throw new SimfinityError(`${name} must be a function`, 'INVALID_CONTROLLER', 400);
      }
      assertSupported();
    }
  };
  const queue = ({ typeName, controller, operation, record, args, context, session, action }) => {
    const callbackName = callbackNames[operation];
    const callback = controller?.[callbackName];
    const changes = publisher;
    if ((!callback && !changes) || record == null) return;
    validate(controller);
    const reporter = onError;
    let payload;
    const accepted = adapter.enqueueAfterCommit(session, async () => {
      // One confirmed job per operation. Isolate the publisher's copy from the controller
      // even if a custom scalar can no longer be inspected after commit.
      if (changes) {
        try {
          if (Object.hasOwn(payload, 'error')) throw payload.error;
          changes.publish({ typeName, operation, record: callback ? snapshot(payload.record) : payload.record, context });
        } catch (error) {
          changes.report(error, 'publish');
        }
      }
      if (!callback) return;
      try {
        let values = [payload.record, context];
        if (operation === 'save') values = [payload.record, payload.args, context];
        if (operation === 'state_changed') values = [payload.record, action, context];
        await callback.apply(controller, values);
      } catch (error) {
        if (reporter) {
          try {
            await reporter(error, { committed: true, typeName, operation, callbackName, context });
            return;
          } catch { /* The reporter cannot fail the committed operation either. */ }
        }
        reportFailure(typeName, operation, callbackName);
      }
    });
    if (accepted) {
      try {
        payload = { record: snapshot(adapter.toObject(record)), args: callback && operation === 'save' ? snapshot(args) : undefined };
      } catch (error) {
        // Preserve required controller capture semantics. A best-effort publication alone
        // must not abort the write or report a failed attempt that later rolls back.
        if (callback) throw error;
        payload = { error };
      }
    } else if (!warned.has(typeName)) {
      warned.add(typeName);
      try { console.warn(`After-commit callbacks for ${typeName} skipped: this adapter does not own the transaction`); } catch { /* Best effort. */ }
    }
  };
  return { configure, validate, queue, setPublisher };
};
