import { createHash } from 'node:crypto';

// One exact subject per trusted route. Even dots and wildcards in a namespace
// name cannot change the NATS subject hierarchy.
const subjectFor = (route) => 'simfinity.changes.' + createHash('sha256').update(route).digest('base64url');

// Use a dedicated Core NATS connection with echo enabled and reconnect disabled.
export const createNatsTransport = (connection) => ({
  async publish(route, event) {
    connection.publish(subjectFor(route), JSON.stringify(event));
    await connection.flush();
  },
  async subscribe(route, receive, fail) {
    let active = true;
    const stop = () => {
      active = false;
      if (!subscription.isClosed()) subscription.unsubscribe();
    };
    const lost = (error) => {
      if (!active) return;
      stop();
      fail(error);
    };
    // Plain subscriptions fan out to every node. The callback hands each
    // candidate directly to Simfinity's bounded buffer.
    const subscription = connection.subscribe(subjectFor(route), {
      callback(error, message) {
        if (error) return lost(error);
        // Invalid bytes must not turn private traffic into visible disconnects.
        let event;
        try { event = message.json(); } catch { return; }
        receive(event);
      },
    });
    subscription.closed.then(error => lost(error ?? new Error('NATS subscription closed')));
    try {
      await connection.flush();
      return stop;
    } catch (error) {
      stop();
      throw error;
    }
  },
});
