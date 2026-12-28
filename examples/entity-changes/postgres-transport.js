import { createHash } from 'node:crypto';

// LISTEN needs an identifier. A fixed alphabet also keeps long routes distinct
// under PostgreSQL's 63-byte identifier limit. Use a trusted broker database.
const channelFor = (route) => 'sf_' + createHash('sha256').update(route).digest('base64url');

// Give each process its own dedicated pg.Pool, with spare capacity for publishing.
// The application handles idle pool errors and ends the pool after cancellation.
export const createPostgresTransport = (pool, maxRoutes = 8) => {
  if (!Number.isSafeInteger(maxRoutes) || maxRoutes < 1) throw new RangeError('Invalid notification route limit');
  const routes = new Map();

  const listen = async (route, entry) => {
    const channel = channelFor(route);
    const client = await pool.connect();
    const close = (error) => {
      if (routes.get(route) !== entry) return;
      routes.delete(route);
      client.release(true); // Discard the session together with its LISTEN state.
      if (error) for (const subscriber of entry.subscribers) subscriber.fail(error);
      entry.subscribers.clear();
    };
    client.on('error', close);
    client.on('end', () => close(new Error('Notification connection closed')));
    client.on('notification', (message) => {
      if (message.channel !== channel) return;
      // Invalid bytes must not turn private traffic into visible disconnects.
      let event;
      try { event = JSON.parse(message.payload); } catch { return; }
      for (const subscriber of entry.subscribers) subscriber.receive(event);
    });
    try {
      await client.query(`LISTEN "${channel}"`);
      return close;
    } catch (error) {
      close();
      throw error;
    }
  };

  return {
    async publish(route, event) {
      await pool.query('SELECT pg_notify($1, $2)', [channelFor(route), JSON.stringify(event)]);
    },
    async subscribe(route, receive, fail) {
      if (!routes.has(route)) {
        if (routes.size >= maxRoutes) throw new Error('Notification route limit reached');
        const entry = { subscribers: new Set() };
        routes.set(route, entry);
        entry.ready = listen(route, entry).catch((error) => {
          if (routes.get(route) === entry) routes.delete(route);
          throw error;
        });
      }
      const entry = routes.get(route);
      const subscriber = { receive, fail };
      entry.subscribers.add(subscriber);
      const close = await entry.ready;
      return () => {
        entry.subscribers.delete(subscriber);
        if (!entry.subscribers.size) close();
      };
    },
  };
};
