import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GraphQLBoolean, GraphQLID, GraphQLInt, GraphQLObjectType, GraphQLString, graphql } from 'graphql';
import mongoose from 'mongoose';
import pg from 'pg';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { auth, createMongoAdapter, createRuntime } from '@simtlix/simfinity-js';
import { createPostgres } from '@simtlix/simfinity-postgres';
import { createClientDescriptorHandler } from '@simtlix/simfinity-descriptor';
import { createHTTPMCPHandler, generateMCPTools } from '@simtlix/simfinity-mcp';
import SimfinityClient from '@simtlix/simfinity-js-client';

const exposure = { transactionTools: true, asyncMutationTools: true, updateManyTools: true };
const where = { conditions: [{ field: 'label', value: 'old' }] };
const permitted = (_, args, ctx) => ctx.allowed;
const errorCode = result => JSON.parse(result.content[0].text).errors[0].extensions.code;
const settled = (client, { jobId }, expected) => expect.poll(() => client.mutationJob(jobId), {
  interval: 20, timeout: 5000,
}).toMatchObject({ jobId, ...expected });

for (const [engine, uri] of [['MongoDB', process.env.SIMFINITY_MONGODB_URI], ['PostgreSQL', process.env.SIMFINITY_POSTGRES_URI]]) {
  describe.skipIf(!uri)(`native surface parity on ${engine}`, () => {
    const routes = {};
    const cleanup = [];
    const headers = { authorization: 'reader', 'x-selection': 'A' };
    const grants = { reader: { allowed: true, group: 'visible' }, other: { allowed: true, group: 'other' }, denied: { allowed: false } };
    const context = owner => ({ owner, ...grants[owner] });
    const fromRequest = req => context(req.headers.authorization);
    const sdk = new Client({ name: 'parity', version: '1' });
    let server, endpoint, client, introspected, replaceA;
    let workerAllowed = true;

    const build = async (selection, numeric, settings = {}) => {
      const namespace = settings.namespace ?? `surfaces_${randomUUID().replaceAll('-', '')}`;
      const Row = new GraphQLObjectType({
        name: 'SurfaceRow',
        extensions: {
          concurrency: { mode: 'optimistic' },
          scope: { find({ args, context }) { args.group = { value: context.group }; } },
        },
        fields: {
          id: { type: GraphQLID }, label: { type: GraphQLString },
          group: { type: GraphQLString, extensions: { updateMany: false } },
          sharedScore: { type: numeric ? GraphQLInt : GraphQLBoolean, ...(settings.readOnly && { extensions: { readOnly: true } }) },
        },
      });
      let runtime, model, initialize;
      if (engine === 'PostgreSQL') {
        const pool = new pg.Pool({ connectionString: uri });
        cleanup.push(async () => {
          try { await pool.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`); } finally { await pool.end(); }
        });
        runtime = createPostgres({ pool, schema: namespace });
        initialize = () => runtime.initializeDatabase();
      } else {
        const connection = await mongoose.createConnection(uri, { dbName: namespace }).asPromise();
        cleanup.push(async () => {
          try { await connection.dropDatabase(); } finally { await connection.close(); }
        });
        model = connection.model(Row.name, new mongoose.Schema({
          label: String, group: String, sharedScore: numeric ? Number : Boolean, version: Number,
        }));
        const adapter = createMongoAdapter({ referentialIntegrity: 'transactional' });
        runtime = createRuntime(adapter);
        initialize = async () => { await model.createCollection(); await adapter.initialize(); };
      }
      runtime.connect(model ?? null, Row, 'entry', 'entries');
      const install = async (name, distributed) => {
        const schema = runtime.createSchema(null, null, null, {
          transaction: { name, types: [Row] },
          ...(numeric && { asyncMutations: {
            namespace, bestEffort: true, ...(distributed && { distributed }), ownerKey: ctx => ctx.owner, onError() {},
            context: owner => ({ ...context(owner), allowed: workerAllowed && grants[owner].allowed }),
          } }),
        });
        auth.createAuthPlugin({
          Mutation: {
            '*': permitted, updateManyentry: permitted,
            ...(numeric && { updateManyentryAsync: permitted }),
          },
          RootQueryType: { '*': permitted },
          SurfaceRow: { version: (_, args, ctx) => !ctx.hideVersion },
        }, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
        routes[selection] = {
          schema, start: () => runtime.startMutationWorker(schema, { pollMs: 25 }),
          descriptor: createClientDescriptorHandler(schema, { context: fromRequest, authorize: (_, ctx) => ctx.allowed }),
          mcp: await createHTTPMCPHandler(schema, { ...exposure, context: fromRequest }),
        };
      };
      await install('saveRows', settings.distributed);
      await initialize();
      if (settings.distributed?.renewal) await runtime.activateMutationSchema(routes[selection].schema);
      return install;
    };

    beforeAll(async () => {
      replaceA = await build('A', true);
      await build('B', false);
      server = createServer(async (req, res) => {
        const route = routes[req.headers['x-selection']];
        if (req.url === '/descriptor') {
          res.setHeader('Vary', 'X-Selection');
          return route.descriptor(req, res);
        }
        let body = '';
        for await (const chunk of req) body += chunk;
        if (body) req.body = JSON.parse(body);
        if (req.url === '/mcp') return route.mcp(req, res);
        const result = await graphql({
          schema: route.schema, contextValue: fromRequest(req), source: req.body.query, variableValues: req.body.variables,
        });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(result));
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      endpoint = `http://127.0.0.1:${server.address().port}`;
      const prepareHeaders = target => Object.assign(target, headers);
      client = new SimfinityClient(endpoint, { prepareHeaders, descriptorEndpoint: endpoint + '/descriptor' });
      introspected = new SimfinityClient(endpoint, { prepareHeaders, introspection: 'standard' });
      await sdk.connect(new StreamableHTTPClientTransport(new URL(endpoint + '/mcp'), {
        fetch: (url, init) => {
          const values = new Headers(init.headers);
          for (const [key, value] of Object.entries(headers)) values.set(key, value);
          return fetch(url, { ...init, headers: values });
        },
      }));
    }, 30000);

    afterAll(async () => {
      await sdk.close();
      if (server) { server.closeAllConnections(); server.close(); }
      for (const drop of cleanup) await drop();
    });

    const remote = (owner, limits) => generateMCPTools(routes.A.schema, {
      ...exposure, limits, execution: { mode: 'remote', endpoint, headers: { ...headers, authorization: owner } },
    }).callTool;
    const call = (name, args) => sdk.callTool({ name, arguments: args });

    it('refreshes discovery and the SDK validators at one URL on A → B → replaced A', async () => {
      const discover = async (selection, type, name, previous) => {
        headers['x-selection'] = selection;
        const response = await fetch(endpoint + '/descriptor', { headers: { ...headers, 'if-none-match': previous ?? '"cold"' } });
        expect(response.status).toBe(200);
        expect(response.headers.get('vary')).toMatch(/X-Selection/i);
        const etag = response.headers.get('etag');
        expect(etag).not.toBe(previous);
        const document = await response.json();
        await client.init();
        await introspected.init();
        expect(client.getDescriptor()).toEqual(document);
        const { tools } = await sdk.listTools();
        const expected = name ? [name + 'Async'] : [];
        for (const instance of [client, introspected]) {
          expect(instance.getTypes().SurfaceRow.fields.find(field => field.name === 'sharedScore').type.name).toBe(type);
          expect(Object.keys(instance.getMutations()).filter(key => key.endsWith('RowsAsync'))).toEqual(expected);
        }
        expect(tools.map(tool => tool.name).filter(key => key.endsWith('RowsAsync'))).toEqual(expected);
        expect(tools.some(tool => tool.name === 'mutationJob')).toBe(Boolean(name));
        expect(tools.some(tool => tool.name === 'addentryAsync')).toBe(Boolean(name));
        expect(document.operations.mutation.addentryAsync?.source).toBe(name ? 'addentry' : undefined);
        expect(document.operations.query.mutationJob?.operation).toBe(name ? 'mutationJob' : undefined);
        const score = type === 'Int' ? 23 : true;
        const result = await call('addentry', { input: { sharedScore: score, label: 'variant', group: 'visible' } });
        expect(result.structuredContent?.addentry.sharedScore).toBe(score);
        if (name) {
          const handle = await introspected.transactionAsync([{ addentry: { label: 'saved', group: 'visible' } }], { name });
          await settled(client, handle, { status: 'SUCCEEDED', committed: 1 });
        } else {
          await expect(client.addAsync('SurfaceRow', {})).rejects.toThrow();
        }
        return etag;
      };
      const original = await discover('A', 'Int', 'saveRows');
      const denied = await fetch(endpoint + '/descriptor', {
        headers: { ...headers, authorization: 'denied', 'if-none-match': original },
      });
      expect(denied.status).toBe(403);
      expect(denied.headers.has('etag')).toBe(false);
      await discover('B', 'Boolean', null, original);
      await replaceA('applyRows');
      await discover('A', 'Int', 'applyRows', original);
    }, 30000);

    it('keeps set grants, row scope and revocation on remote and in-process calls', async () => {
      headers['x-selection'] = 'A';
      await client.init();
      await sdk.listTools();
      for (const group of ['visible', 'other']) {
        await client.add('SurfaceRow', { label: 'old', group, sharedScore: 1 }, 'id');
      }
      const patch = { sharedScore: 2 };
      const counts = { matchedCount: 1, modifiedCount: 1 };
      const args = { where, patch };
      expect(await client.updateMany('SurfaceRow', where, patch)).toEqual(counts);
      expect(errorCode(await remote('denied')('updateManyentry', args))).toBe('FORBIDDEN');
      expect(errorCode(await remote('denied')('updateManyentryAsync', args))).toBe('FORBIDDEN');
      const accepted = await call('updateManyentryAsync', { where, patch: { sharedScore: 3 } });
      await settled(client, accepted.structuredContent.updateManyentryAsync, { status: 'SUCCEEDED', ...counts });
      workerAllowed = false;
      try {
        const revoked = await remote('reader')('updateManyentryAsync', { where, patch: { sharedScore: 4 } });
        await settled(client, revoked.structuredContent.updateManyentryAsync, { status: 'FAILED', errorCode: 'FORBIDDEN' });
      } finally { workerAllowed = true; }
      const values = async owner => (await remote(owner)('entries', {})).structuredContent.entries
        .filter(row => row.label === 'old').map(row => row.sharedScore);
      expect(await values('reader')).toEqual([3]);
      expect(await values('other')).toEqual([1]);
    }, 15000);

    it('rejects a previously admitted distributed operation after revocation, through the same receipt', async () => {
      headers['x-selection'] = 'A';
      const previous = routes.A;
      let stop;
      try {
        await replaceA('queueRows', { revision: 'test', key: Buffer.alloc(32, 1) });
        await client.init();
        await sdk.listTools();
        const operations = [{ addentry: { label: 'revoked', group: 'visible' } }];
        const args = { operations, bestEffort: true, idempotencyKey: randomUUID() };
        const { queueRowsAsync: handle } = (await call('queueRowsAsync', args)).structuredContent;
        expect(await client.mutationJob(handle.jobId)).toMatchObject({ processed: 0, committed: 0 });
        workerAllowed = false;
        stop = await routes.A.start();
        await settled(client, handle, {
          status: 'FAILED', processed: 1, committed: 0,
          results: [{ operationIndex: 0, id: null, version: null, committed: false, errorCode: 'FORBIDDEN' }],
        });
        const read = await remote('reader')('mutationJob', handle);
        expect(read.structuredContent.mutationJob.status).toBe('FAILED');
        expect((await client.find('SurfaceRow').fields('label').exec()).some(row => row.label === 'revoked')).toBe(false);
      } finally {
        if (stop) await stop();
        workerAllowed = true;
        routes.A = previous;
      }
    }, 15000);

    it('recovers a lost handle after an input becomes read-only, using current grants and the same native receipt', async () => {
      headers['x-selection'] = 'A';
      const previous = routes.A;
      const namespace = `renew_${randomUUID().replaceAll('-', '')}`;
      const renew = generation => build('A', true, {
        namespace, readOnly: generation > 1,
        distributed: {
          revision: 'private-revision-' + generation, key: Buffer.alloc(32, 9),
          renewal: { family: 'private-family', generation, contract: () => 'private-semantics' },
        },
      });
      let stop;
      try {
        await renew(1);
        await client.init();
        const operations = [
          { addentry: { label: 'removed input', group: 'visible', sharedScore: 2 } },
          { addentry: { label: 'unchanged', group: 'visible' } },
        ];
        const idempotencyKey = randomUUID();
        const handle = await client.transactionAsync(operations, { bestEffort: true, idempotencyKey });
        await renew(2);
        const extended = new SimfinityClient(endpoint, {
          prepareHeaders: target => Object.assign(target, headers), introspection: 'extended',
        });
        const readers = [client, introspected, extended];
        for (const reader of readers) {
          await reader.init();
          expect(await reader.mutationJobByKey(idempotencyKey.toUpperCase(), 'jobId')).toEqual(handle);
        }
        const descriptor = client.getDescriptor();
        const create = descriptor.types.SurfaceRow.inputs.add;
        expect(descriptor.types[create].fields.map(field => field.name)).not.toContain('sharedScore');
        expect(descriptor.operations.query.mutationJob.args).toMatchObject([
          { name: 'jobId', type: 'ID' }, { name: 'idempotencyKey', type: 'ID' },
        ]);
        const { tools } = await sdk.listTools();
        expect(JSON.stringify([descriptor, tools])).not.toMatch(/private-family|private-revision|private-semantics/);
        const byKey = { idempotencyKey };
        expect((await call('mutationJob', byKey)).structuredContent.mutationJob).toMatchObject({
          ...handle, status: 'PENDING', processed: 0,
        });
        expect((await remote('other')('mutationJob', byKey)).structuredContent.mutationJob).toBeNull();
        expect(errorCode(await remote('denied')('mutationJob', byKey))).toBe('FORBIDDEN');
        const atomicKey = randomUUID();
        const atomic = await client.transactionAsync([operations[1]], { idempotencyKey: atomicKey });
        await settled(client, atomic, { status: 'SUCCEEDED' });
        expect(await client.mutationJobByKey(atomicKey)).toBeNull();
        stop = await routes.A.start();
        await settled(client, handle, { status: 'PARTIAL', committed: 1, processed: 2 });
        const receipt = await client.mutationJob(handle.jobId);
        expect(receipt.results).toMatchObject([
          { operationIndex: 0, committed: false, id: null, version: null, errorCode: 'SCHEMA_INCOMPATIBLE' },
          { operationIndex: 1, committed: true, id: expect.any(String), version: 1, errorCode: null },
        ]);
        for (const reader of readers) expect(await reader.mutationJobByKey(idempotencyKey)).toEqual(receipt);
        grants.reader.group = 'other';
        expect((await remote('reader')('mutationJob', byKey)).structuredContent.mutationJob.results[1])
          .toMatchObject({ committed: true, id: null, version: null });
      } finally {
        if (stop) await stop();
        grants.reader.group = 'visible';
        routes.A = previous;
      }
    }, 30000);

    it('recovers a small acknowledgement by key and reauthorizes partial receipts across transports', async () => {
      headers['x-selection'] = 'A';
      await client.init();
      await sdk.listTools();
      const name = Object.keys(client.getMutations()).find(key => key.endsWith('Rows'));
      const { id } = await client.add('SurfaceRow', { label: 'before', group: 'visible', sharedScore: 7 }, 'id');
      const operations = [
        { updateentry: { id, version: 1, sharedScore: 8 } },
        { updateentry: { id, version: 1, sharedScore: 9 } },
      ];
      const atomic = await client.transactionAsync(operations, { name });
      await settled(client, atomic, { status: 'FAILED', operationIndex: 1, committed: 0, errorCode: 'VERSION_CONFLICT' });
      const args = { operations, bestEffort: true, idempotencyKey: randomUUID() };
      const capped = remote('reader', { maxResultBytes: 1 });
      const ack = await capped(name + 'Async', args);
      const handle = ack.structuredContent[name + 'Async'];
      expect(handle).toEqual({ jobId: expect.any(String) });
      expect(JSON.parse(ack.content[0].text)[name + 'Async']).toEqual(handle);
      // The first acknowledgement may never reach the requester. Recover it through the JS client.
      expect(await client.transactionAsync(operations, {
        name, bestEffort: true, idempotencyKey: args.idempotencyKey,
      })).toEqual(handle);
      await settled(client, handle, { status: 'PARTIAL', processed: 2, committed: 1 });
      const receipt = async () => (await call('mutationJob', handle)).structuredContent.mutationJob;
      expect((await receipt()).results).toMatchObject([
        { operationIndex: 0, committed: true, id, version: 2, errorCode: null },
        { operationIndex: 1, committed: false, id: null, version: null, errorCode: 'VERSION_CONFLICT' },
      ]);
      const tooLarge = await capped('mutationJob', handle);
      expect(tooLarge.isError).toBe(true);
      expect(errorCode(tooLarge)).toBe('MCP_RESULT_TOO_LARGE');
      expect((await remote('other')('mutationJob', handle)).structuredContent.mutationJob).toBeNull();
      expect(errorCode(await remote('denied')('mutationJob', handle))).toBe('FORBIDDEN');
      grants.reader.hideVersion = true;
      try {
        expect((await receipt()).results[0]).toMatchObject({ id, version: null });
        grants.reader.group = 'other';
        expect((await receipt()).results[0]).toMatchObject({ id: null, version: null });
        expect((await client.mutationJob(handle.jobId)).results[0]).toMatchObject({ id: null, version: null });
      } finally {
        grants.reader.group = 'visible';
        delete grants.reader.hideVersion;
      }
    }, 15000);
  });
}
