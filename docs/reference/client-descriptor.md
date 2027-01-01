---
title: Client descriptor
description: Schema-owned JSON metadata and an early opt-out from legacy introspection extensions.
---

# Client descriptor

`buildClientDescriptor(schema)` returns immutable, JSON-compatible metadata for
an exact schema returned by Simfinity's `createSchema()`. It works with core,
MongoDB and PostgreSQL, without querying a database. It is independent of GraphQL
introspection validation rules and can be served even when introspection queries
are disabled.

Both `buildClientDescriptor` and `createClientDescriptorHandler` are named exports
of the optional `@simtlix/simfinity-descriptor` package. It depends on the exact
matching core version; the facades do not re-export it. Install it as a direct
application dependency, aligned with your Simfinity packages. This package is new
since 3.15.0.

Core remains dependency-free. The handler uses structural request/response types
compatible with Node HTTP and Express; its declarations need no Node ambient
types. Importing the descriptor package does not install introspection extensions.

## Build for the schema you serve

```javascript
import { buildClientDescriptor } from '@simtlix/simfinity-descriptor';

const publicSchema = simfinity.createSchema([Book], [], [], {
  includedCustomQueries: [],
});
const adminSchema = simfinity.createSchema();
const publicMetadata = buildClientDescriptor(publicSchema);
const adminMetadata = buildClientDescriptor(adminSchema);
// The public schema advertises no mutation endpoints.
console.log(publicMetadata.operations.mutation); // {}
console.log(adminMetadata.types.Book.endpoints.add); // 'addbook', if registered that way
```

`Book` and `simfinity` above are your registered type and runtime. Endpoints use
exact generated names, not guesses from type names. Schema allowlists govern the
result, including the custom-query selector. Named views follow their type's
allowlist and appear as list operations with a `view` name; they do not replace
its canonical list endpoint.

Core captures the registrations, initial state and field queryability for each
schema at construction. The descriptor package builds and freezes the full
metadata document on the first `buildClientDescriptor()` call. Finish schema
declarations before that call; create a new schema and handler when metadata
changes. A later registration or another schema does not change an earlier
descriptor. Repeated calls return the same frozen document. In-place auth resolver wrapping is supported. Freezing metadata
does not freeze dynamic scopes or runtime execution behavior.

A schema cloned or composed outside `createSchema()`, an arbitrary GraphQL schema
or one owned by another installation of core fails with `NOT_A_SIMFINITY_SCHEMA`
(500). Metadata cannot establish resolver ownership by matching names. Keep
Simfinity packages aligned and deduplicated. This API does not make arbitrary
schema transformations or schema-cloning middleware supported.

## Format version 1

| Key | Content |
| --- | --- |
| `formatVersion` | `1`. Additive optional fields can be ignored; incompatible changes need a new format version. |
| `generator` | Descriptor package name and version, independent of the format version. |
| `roots` | Actual `query` and `mutation` type names; an absent root is `null`. |
| `operations.query`, `operations.mutation` | Separate maps keyed by root field name. The same name can exist in both. |
| `types` | Reachable types, including inputs, scalars, interfaces and union members. Introspection-only types are excluded. |

Operations have `operation`, entity `type` (or `null`), `args`, `returns` and
`description`. The 3.24.0 kinds are `get`, `list`, `aggregate`, `add`, `update`, `delete`,
`transition`, `transaction`, `customQuery` and `customMutation`. Transitions also carry `action`,
`from` and `to`. Descriptions that are generated CRUD placeholders become `null`;
custom descriptions are preserved.

Since 3.16.0, the generated transaction field has `operation: 'transaction'`
and `type: null`, because it can write several entities. Its `args` and `returns`
describe the actual schema field, including a configured name. Its reachable
operation input is `isOneOf: true`, and its result type is an ordinary object,
not an entity. A user-registered mutation retains `customMutation`, even if its
name is `transaction`. This extends format version 1; clients that exhaustively
handle operation kinds must accept `transaction`. See the [transaction mutation](../guide/mutations#run-several-mutations-in-one-transaction).

Version 3.25.0 introduced three operation kinds in format version 1.
Include them in any exhaustive list of kinds.

| `operation` | Example root | Entity `type` and metadata |
| --- | --- | --- |
| `updateMany` | `updateManybook` | The target type, here `Book`. Read `args` for the filter and patch input types. |
| `asyncMutation` | `updateManybookAsync` | `source` names the original mutation, here `updateManybook`. The entity matches that root, or is `null` for a transaction. |
| `mutationJob` | `mutationJob` | `null`. The query reads a receipt for the current owner. |

**In source after 3.27.0.** [Renewal](../guide/server-side-operations#renew-an-independent-batch-schema) describes both optional arguments on `mutationJob`. Send exactly one of `jobId` and `idempotencyKey`. Format 1 and the operation category stay unchanged. The descriptor exposes no renewal configuration.

**Breaking change in 3.25.1.** Simfinity removes the `updateMany` schema option
and generates set mutations for eligible entities. Discover them in `operations.mutation` and
follow the `patch` argument to its input type, for example `types.BookSetPatch.fields`.
Setting `extensions.updateMany: false` on a field excludes it from that patch while preserving
its ordinary update input and `rootInputUsage`. The format version and `asyncMutations` option
are unchanged.

Since 3.26.0, an [enabled asynchronous transaction](../guide/server-side-operations#commit-independent-operations) includes the `bestEffort` argument in its descriptor. Its type is `Boolean!` with a default of `false`. The source remains the ordinary transaction, including a custom transaction name.

These fields do not replace the ordinary CRUD endpoints or add duplicate state actions.
The descriptor records their GraphQL arguments and results. It contains no job data or permission decisions.
See [asynchronous mutations](../guide/server-side-operations#asynchronous-native-mutations)
and [scoped set updates](../guide/server-side-operations#update-a-matching-set).

Type `kind` is `entity`, `object`, `interface`, `union`, `input`, `enum` or `scalar`.
Entities expose the available `endpoints` and `stateMachine`. Registered types
include `inputs.add` and/or `inputs.update` only when those generated input types
are present. A state machine has `field: 'state'`, `enum`, external
`initialState` (or `null`), `states` and `actions`. Each action has `name`, the exact
`mutation`, `description`, `from` and `to` (external state names, or `null`).
Interfaces/unions include `possibleTypes`; objects/interfaces list
`interfaces`. Enums list external names, descriptions and deprecations, never
internal enum values.

Fields/arguments use complete SDL type references, such as `[Book!]!`. Fields
carry descriptions, deprecations, `readOnly`, `unique`, `stateMachine`, and optional
`relation`, `virtual`, `queryable`, `rootInputUsage` and `args`. Field `kind` is
`scalar`, `enum`, `embedded`, `reference`, `collection`, `object`, `interface` or
`union`. There are no separate `named`, `required`, `list` or `itemRequired` flags;
read those from the complete type reference. Input fields and arguments include
`hasDefault`; a representable `defaultValue` is a **GraphQL literal string**, not
an internal JavaScript value. An opaque default may have `hasDefault: true` with
no `defaultValue`. Building the descriptor may call a custom scalar's `serialize`
for a default, once per shared argument/input field; schema construction does not.

Relation hints preserve declared `connectionField` and `displayField` (or `null`),
with `target`, boolean `embedded` and resolved GraphQL `inverseField`. An absent,
private or ambiguous inverse is `null`. There is no automatic display-field
fallback. Virtual fields carry `{ mcp: 'tool' | 'select' | false }`, are read-only
and are not queryable.

`queryable` describes local field eligibility for registered types. It is not a
permission decision or a guarantee for every path, operator or backend. `unique`
reflects the declaration, not universal enforcement on every storage mapping.
Scalar `baseScalar` is a base-chain hint (or `null`), not a validator description
or a guarantee of output serialization.

`rootInputUsage` describes a field in the **generated root** `add` and `update`
operations exposed by this schema. For each operation, the value is `'required'`
if the actual input field is non-null and has no default; it is `'optional'` if
nullable or defaulted. An absent field has no key. An empty object means neither
root operation accepts the field; the property is omitted entirely if that type
has no generated add/update root. This describes input shape, not authorization.
For example, `Project!` becomes a required relation input for add when the actual
add input is non-null without a default. Update may still accept it optionally.

Inspect the concrete operation's arguments and input graph to build writes.
A root input and an `added` or `updated` nested item can accept different fields,
including omitted back-references. The descriptor does not invent a universal
writability flag or an endpoint whose input is unavailable. A child may require
its parent in a root add while the nested `added` input omits that reference
because the parent supplies it. Use `inverseField` as a relation hint without
deleting that field globally from the child metadata.

Validators, scopes, controllers, auth rules, indexes, private storage links and
arbitrary application extensions are not published. The document describes what
the schema exposes, not what the current caller may execute.

An abridged document for a synthetic Serie/Season/Episode schema follows. Fields
and types not relevant to the example are omitted.

<!-- descriptor-example -->
```json
{
  "formatVersion": 1,
  "roots": {
    "query": "RootQueryType",
    "mutation": "Mutation"
  },
  "operations": {
    "query": {
      "featured": {
        "operation": "list",
        "type": "Serie",
        "view": "featured"
      }
    }
  },
  "types": {
    "Serie": {
      "kind": "entity",
      "endpoints": {
        "get": "serie",
        "list": "series",
        "aggregate": "series_aggregate",
        "add": "addserie",
        "delete": "deleteserie",
        "update": "updateserie"
      },
      "stateMachine": {
        "field": "state",
        "enum": "PublicationState",
        "initialState": "DRAFT",
        "states": [
          "DRAFT",
          "LIVE"
        ],
        "actions": [
          {
            "name": "publish",
            "mutation": "publish_serie",
            "description": "Publish a serie",
            "from": "DRAFT",
            "to": "LIVE"
          }
        ]
      },
      "fields": [
        {
          "name": "name",
          "type": "String!",
          "kind": "scalar",
          "unique": true,
          "rootInputUsage": {
            "add": "required",
            "update": "optional"
          }
        },
        {
          "name": "summary",
          "type": "String",
          "kind": "scalar",
          "readOnly": true,
          "virtual": {
            "mcp": "tool"
          },
          "rootInputUsage": {}
        }
      ]
    },
    "Episode": {
      "fields": [
        {
          "name": "season",
          "type": "Season",
          "kind": "reference",
          "relation": {
            "target": "Season",
            "embedded": false,
            "connectionField": null,
            "displayField": "number",
            "inverseField": "episodes"
          },
          "rootInputUsage": {
            "add": "optional",
            "update": "optional"
          }
        }
      ]
    },
    "EpisodeInput": {
      "kind": "input",
      "fields": [
        {
          "name": "title",
          "type": "String",
          "hasDefault": true,
          "defaultValue": "\"Untitled\""
        }
      ]
    }
  }
}
```

## Mount the HTTP handler

```javascript
import { createClientDescriptorHandler } from '@simtlix/simfinity-descriptor';

app.all('/graphql-metadata', createClientDescriptorHandler(schema, {
  context: (req) => authenticateRequest(req),
  authorize: (_req, context) => Boolean(context.user),
  onError: (error) => logger.error(error),
}));
```

`app`, `schema`, authentication and logging belong to the application. Use
`authorize: 'public'` to deliberately expose the whole descriptor publicly.
Missing access configuration or unknown options fail at setup with `INVALID_CLIENT_DESCRIPTOR_OPTIONS`
(500). A gate grants access only on `true` or `undefined`; other results deny.
Throw `UnauthenticatedError` for 401 or `ForbiddenError` for 403. The example
denies both `null` and `undefined` users. Expected denials do not call `onError`.
Unexpected errors call `onError(error, req, res)` and are masked as 500 with an
`errors` envelope; observer failures do not replace that response. GraphQL auth still enforces actual operations separately.

The application mounts the endpoint explicitly; there is no automatic route or
metadata discovery. A sibling path avoids a GraphQL prefix mount intercepting it.
Authentication, CORS and rate limiting remain application responsibilities.

- GET returns JSON and a strong ETag over stable bytes. HEAD returns headers with
  no body, including on errors. Other methods get 405 with `Allow: GET, HEAD`.
- Context and access checks run on every GET/HEAD, including conditional requests.
  A matching `If-None-Match` returns 304 after authorization; weak tags, lists and
  `*` are supported.
- Public responses use `Cache-Control: no-cache`. Gated responses use
  `private, no-cache` and `Vary: Authorization, Cookie`. Errors use `no-store`.
- The handler captures its options and the document at creation. It never evaluates
  dynamic GraphQL permission rules to filter individual operations.

**Since 3.27.0.** A gated handler preserves existing `Vary` selectors on Node and Express responses that implement `getHeader`, including `Vary: *`. The host chooses the schema for each request. If a header such as `X-Selection` selects the schema, set `Vary: X-Selection` before calling the handler and include all other selecting headers. A response adapter without `getHeader` must merge selectors itself. Keep selectors and authorization consistent across metadata, GraphQL and MCP.

On a schema replacement, rebuild all handlers against the new original schema and switch them together. Cache documents by selection and authority, revalidate the ETag, refresh the [client](../guide/client#native-jobs-and-set-updates) and explicitly list [MCP tools](../guide/mcp#native-jobs-and-set-updates) again. Equal descriptor bytes can have the same ETag even if permissions or business logic change. Only the current request can establish access.

Version 1 has no include/exclude selectors and no `cacheControl` or `vary`
overrides. These remain deferred; passing them as handler options throws at
setup. Use separate `createSchema()` allowlists for separate audiences instead
of advertising operations that the served schema does not expose.

In production, GraphQL introspection can be disabled independently of this
endpoint. Gate the descriptor with application authentication, or deliberately
choose `'public'`; neither choice evaluates dynamic GraphQL auth for each caller.

## Disable the legacy extension explicitly

`__Field.extensions` is deprecated in favour of the descriptor. The 3.x default
remains unchanged: importing the runtime installs the shared extension, and
metadata-aware legacy clients keep working. 4.0 is planned to stop installing it
by default.
To avoid installation, configure **before importing the runtime or a facade**.
A direct import from `@simtlix/simfinity-core/introspection` requires core as a
**direct dependency pinned to the facade's exact version**, including with pnpm
or Yarn PnP. Installing only a facade or the descriptor package is insufficient
for that direct import under isolated dependency layouts:


```javascript
// configure-simfinity.js
import { configureIntrospection } from '@simtlix/simfinity-core/introspection';
configureIntrospection({ fieldExtensions: false });
```

```javascript
// server.js — separate file, with no cycle through the configuration module
import './configure-simfinity.js';
import './application.js';
```

The configuration subpath does not load the runtime. Putting its call below a
runtime import in the same module is too late: static imports evaluate first.
Node applications can also preload the configuration file using `--import`.

Only `{ fieldExtensions: false }` is supported. Repeating a successful opt-out is
idempotent. A late call throws `INVALID_INTROSPECTION_CONFIGURATION` (500) and
leaves the installed extension untouched. No existing metadata fields or types
are deleted. The setting applies to cooperating Simfinity copies sharing one
GraphQL peer in one JavaScript realm, not to an individual runtime or schema.
An older core or another library can still patch that peer; use aligned packages.

Without the patch, standard introspection and `buildClientSchema` no longer have
this particular duplicate-metadata-type problem. This is not a compatibility
promise for arbitrary gateways, transforms, resolver cloning or middleware.
Public runtime middleware APIs are unchanged; use the official Envelop auth
plugin and in-place resolver wrapping.

## Client migration boundary

Serving the descriptor does not update existing clients. A client that still
selects the deprecated `__Field.extensions` fails against an unpatched schema.
Keep the 3.x default until every client of the server reads the descriptor or
needs no Simfinity metadata:

- **`@simtlix/simfinity-js-client`** reads a descriptor from 3.19.0, through
  `descriptorEndpoint` or `descriptor`; see the [client guide](../guide/client).
  With neither option it still selects the extension, and
  `introspection: 'standard'` initializes it without Simfinity metadata. The 1.x
  releases always select the extension.
- **simfinity-web**, as inspected for 3.15.0, selects the extension.
- **The Barber examples** show the migrated setup: both backends mount the
  handler at `/graphql-metadata` and opt out of the extension, and the frontend
  and the seed scripts pass `descriptorEndpoint`.

A descriptor-aware reader fetches the explicitly configured metadata URL, checks
`formatVersion`, and uses exact operation names and concrete input types. It must
not fall back after 401/403. There is no automatic URL discovery and no universal
automatic retry.

The generated filter inputs expose nullable `valuePath: String` on `QLFilter`, `QLTypeFilter` and `QLFilterCondition`. Descriptor traversal describes those actual input fields without a format-version change; their presence does not advertise adapter support. Check `queryFeatures.valuePath` at the server, and keep `value`/`valuePath` mutually exclusive at execution. Filter inputs remain ordinary input objects.

The 3.18.0 embedded-frame extension reuses the existing filter inputs: `ANY`/`ALL`/`NONE` bind embedded objects and `valuePath: "$parent.limit"` reads a structural container when the server declares `queryFeatures.elementFrames: true`. The descriptor format stays at 1; input shape alone is not a capability advertisement. Embedded selection fields gain no arguments, and selected arrays remain complete. See [embedded query semantics](/guide/queries#embedded-object-lists-and-parent).
