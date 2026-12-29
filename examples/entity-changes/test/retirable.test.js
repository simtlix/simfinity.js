import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import test from 'node:test';
import { GraphQLID, GraphQLObjectType, GraphQLString } from 'graphql';
import { createClient } from 'graphql-ws';
import { useServer } from 'graphql-ws/use/ws';
import { createYoga } from 'graphql-yoga';
import { WebSocket, WebSocketServer } from 'ws';
import { auth, createRuntime } from '@simtlix/simfinity-core';
import { retirable } from '../retirable.js';

const query = 'subscription { taskChanged { event entity { title team { name } } } }';

// Yoga emits one JSON line per result. Require a complete frame, even after revocation.
async function* sse(response) {
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  for await (const line of createInterface({ input: Readable.fromWeb(response.body) })) {
    if (line === 'event: complete') return;
    if (line.startsWith('data: ')) yield JSON.parse(line.slice(6));
  }
  assert.fail('Missing SSE completion');
}

for (const host of ['graphql-ws', 'Yoga SSE']) {
  test(host + ' discards a typed result retired during a relation read', { timeout: 10000 }, async t => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const opened = Promise.withResolvers();
    let deliver;
    const runtime = createRuntime({
      createModel: () => ({}),
      enqueueAfterCommit: () => false,
      find: (_model, _type, _args, _session, { requiredId: id }) => [{ _id: id, title: id, teamId: id }],
      async getById(_model, id) {
        if (id === 'pending') {
          entered.resolve();
          await release.promise;
        }
        return { _id: id, name: 'Core' };
      },
    });
    runtime.configureEntityChanges({
      namespace: 'example', revision: 'v1',
      transport: {
        publish() {},
        subscribe(_route, receive) {
          deliver = receive;
          return () => { deliver = undefined; };
        },
      },
    });
    const Team = new GraphQLObjectType({
      name: 'Team', fields: { id: { type: GraphQLID }, name: { type: GraphQLString } },
    });
    const Task = new GraphQLObjectType({
      name: 'Task',
      fields: {
        id: { type: GraphQLID }, title: { type: GraphQLString },
        team: { type: Team, extensions: { relation: { connectionField: 'teamId' } } },
      },
    });
    runtime.connect(null, Team, 'team', 'teams');
    runtime.connect(null, Task, 'task', 'tasks');
    const schema = runtime.createSchema(null, null, null, { entityChanges: 'typed' });
    const read = auth.requireAuth();
    auth.createAuthPlugin({
      Subscription: { taskChanged: read }, TaskChange: { '*': auth.allow() },
      RootQueryType: { tasks: read }, Task: { id: read, title: read, team: read }, Team: { name: read },
    }).onSchemaChange({ schema });

    const context = () => ({ user: { id: 'reader' } });
    const hold = (contextValue, operation) => {
      assert.equal(contextValue.user.id, 'reader');
      opened.resolve(operation);
      return operation;
    };
    const yoga = createYoga({
      schema, context, logging: false,
      plugins: [{
        onSubscribe: ({ args }) => ({
          onSubscribeResult({ result, setResult }) {
            if (result[Symbol.asyncIterator]) setResult(hold(args.contextValue, retirable(result)));
          },
        }),
      }],
    });
    const server = createServer(yoga);
    const sockets = useServer({
      schema, context,
      onOperation(_ctx, _id, _payload, args, result) {
        if (result[Symbol.asyncIterator]) return hold(args.contextValue, retirable(result));
      },
    }, new WebSocketServer({ server }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = '127.0.0.1:' + server.address().port;
    const client = createClient({ url: 'ws://' + address, webSocketImpl: WebSocket, retryAttempts: 0 });
    t.after(async () => {
      release.resolve();
      await client.dispose();
      await sockets.dispose();
      server.closeAllConnections();
      server.close();
    });
    const results = host === 'graphql-ws' ? client.iterate({ query }) : sse(await fetch('http://' + address + '/graphql', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ query }),
    }));
    const operation = await opened.promise;
    deliver({ kind: 'CREATED', id: 'initial' });
    assert.deepEqual(await results.next(), { done: false, value: { data: {
      taskChanged: { event: 'CREATED', entity: { title: 'initial', team: { name: 'Core' } } },
    } } });

    const next = results.next();
    deliver({ kind: 'UPDATED', id: 'pending' });
    await entered.promise;
    await operation.return();
    assert.equal(deliver, undefined);
    release.resolve();
    assert.deepEqual(await next, { done: true, value: undefined });
  });
}

test('retirement also discards a pending rejection and prevents another pull', async () => {
  const pending = Promise.withResolvers();
  let pulls = 0;
  const operation = retirable({
    [Symbol.asyncIterator]() { return this; },
    next() { pulls++; return pending.promise; },
    async return() { return { done: true }; },
  });
  const result = operation.next();
  await operation.return();
  pending.reject(new Error('late private details'));
  assert.equal((await result).done, true);
  assert.equal((await operation.next()).done, true);
  assert.equal(pulls, 1);
});

test('an active operation still reports errors and cleans up only once', async () => {
  let stops = 0;
  const operation = retirable({
    [Symbol.asyncIterator]() { return this; },
    async next() { throw new Error('active failure'); },
    async return() { stops++; },
  });
  await assert.rejects(operation.next(), /active failure/);
  await Promise.all([operation.return(), operation.return()]);
  assert.equal(stops, 1);
});
