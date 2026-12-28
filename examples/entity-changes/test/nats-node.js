import { connect } from '@nats-io/transport-node';
import { serveNode } from '../../../tests/fixtures/entity-changes-node.js';
import { createNatsTransport } from '../nats-transport.js';

// The SDK belongs to this private example. Observe actual NATS subscriptions,
// including cancellation before the application shuts down its connection.
serveNode(async () => {
  let client;
  const listeners = new Set();
  const open = async () => {
    client = await connect({ servers: process.env.SIMFINITY_NATS_URL, reconnect: false });
    return createNatsTransport({
      publish: client.publish.bind(client),
      flush: client.flush.bind(client),
      subscribe(...args) {
        const subscription = client.subscribe(...args);
        listeners.add(subscription);
        subscription.closed.then(() => listeners.delete(subscription));
        return subscription;
      },
    });
  };
  const broker = {
    transport: await open(),
    errors: [],
    listeners: () => listeners.size,
    async malformed() {
      const [subscription] = listeners;
      client.publish(subscription.getSubject(), '{');
      await client.flush();
    },
    async disconnect() {
      await client.close();
      broker.transport = await open();
    },
    close: () => client.close(),
  };
  return { broker };
});
