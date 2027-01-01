---
title: MCP API
description: Tool generation, transport factories, execution options, limits, and MCP results.
---

# MCP API

The MCP functions are named exports of the opt-in `@simtlix/simfinity-mcp` package. The MongoDB facade also retains them through named exports and `simfinity.mcp` for compatibility. PostgreSQL applications import from the MCP package so core/PostgreSQL do not install its SDK chain. For a complete integration walkthrough, start with the [MCP guide](/guide/mcp).

## Functions

| Function | Returns | Purpose |
| --- | --- | --- |
| `generateMCPTools(schema, options = {})` | `{ tools, callTool, getOperation }` | Generate definitions and an executor without starting a transport. |
| `graphqlArgsToJSONSchema(field)` | JSON Schema object | Convert a GraphQL field's arguments to an input schema. A `@oneOf` input object becomes an object with exactly one property (see [the transaction tool](#transaction-tool)). |
| `createMCPServer(schema, options = {})` | Promise of an MCP SDK server | Create a server for a transport you connect yourself. |
| `startStdioMCPServer(schema, options = {})` | Promise of a connected server | Create and connect the stdio transport. |
| `createHTTPMCPHandler(schema, options = {})` | Promise of `(req, res) => Promise<void>` | Create an Express-style Streamable HTTP handler. |

Only the transport/server factories require `@modelcontextprotocol/sdk@^1.31.0`. Definitions are generated from root query and mutation fields, and from the [virtual fields](#virtual-field-tools) that have required arguments; subscriptions are not exposed as tools.

### Generated result

The examples use the optional MCP package with an initialized schema from either backend:

```javascript
import * as mcp from '@simtlix/simfinity-mcp';
import { schema } from './schema.js';

const { tools, callTool, getOperation } = mcp.generateMCPTools(schema);

const source = getOperation('series');
const result = await callTool('series', {
  pagination: { page: 1, size: 10 },
});
```

`tools` contains `name`, `title`, `description`, `inputSchema`, `annotations`, `kind`, and normally `outputSchema`. `kind` is `query` or `mutation` and is internal metadata omitted from SDK tool listings.

`callTool(name, args = {}, extra)` accepts the published tool name. `extra` carries per-call metadata, including an optional `AbortSignal`. `getOperation(name)` returns the prebuilt GraphQL document.

Input schemas accept explicit `null` at nullable arguments, input fields and list items. Non-null positions reject null, including opaque scalars; nullable `$ref` values use `anyOf` with a null alternative. Recursive input types retain shared `$defs`. Generated tools share one `$defs` entry object per input or enum type, so treat tool definitions as read-only and copy one, for example with `structuredClone()`, before changing it; `graphqlArgsToJSONSchema()` returns new objects on every call. Defaulted arguments are optional and generated variable defaults use GraphQL literals, including external enum names. Opaque scalar defaults without a literal representation use the field's default when the variable is omitted. Explicit null never substitutes for omission at non-null positions. Validated scalars, including chains built on other validated scalars, and custom scalars with a `baseScalarType` storage hint use the JSON type of their root scalar. `Date`, `DateTime` and `Time` roots carry a string `format` (`date`, `date-time` or `time`) as a hint for the value to send. A custom scalar's description is published unless the field or argument has its own. Since 3.16.0, an input object that is `@oneOf` (`isOneOf`) takes exactly one of its fields, with a value that is not null, as GraphQL coerces it. Its definition has `minProperties` and `maxProperties` of 1, `additionalProperties: false` and no `required` list, and nullability inside the field values is kept. This applies to your own `@oneOf` inputs too, which earlier releases described as objects whose properties were all optional. A schema rebuilt from introspection keeps `isOneOf` only when its query requested `oneOf: true`.

Filter conditions name their operator through the `QLOperator` `$defs` entry, a string enum of every operator, the [text operators](/guide/queries#text-operators), the [list operators](/guide/queries#filters-on-lists) and the [emptiness operators](/guide/queries#empty-values) included, whose description says what each one matches; list and aggregate tool descriptions name every operator too. `IS_EMPTY` and `IS_NOT_EMPTY` take no value, so tools accept their conditions with `value` omitted or `null`, and their terms and group conditions may leave out `path` to test an embedded object or embedded list itself: `{ director: { terms: [{ operator: 'IS_EMPTY' }] } }` or `{ AND: [{ conditions: [{ field: 'director', operator: 'IS_EMPTY' }] }] }`. Where the database adapter supports [references and collections](/guide/queries#references-and-collections), as both bundled adapters do, the same forms test a reference or a collection, such as `{ serie: { terms: [{ operator: 'IS_EMPTY' }] } }` on a seasons tool, and a path may cross references, as in `serie.name`; a record that the caller may not see reads as a missing one, as in GraphQL requests. The descriptions of `QLValue`, `QLFilter`, `QLTypeFilter`, `QLTypeFilterExpression` and `QLFilterCondition`, the filter argument hints and the list and aggregate tool descriptions say so, and, since the tools read only the schema, say that references and collections depend on the database adapter; the emptiness operators keep `value` and `path` optional. A call that uses an operator the database adapter does not support returns an `UNSUPPORTED_QUERY` tool error, and so does an emptiness condition that crosses or ends at a reference or ends at a collection on an adapter that does not declare `referenceEmptiness`; an emptiness path that continues inside an embedded list or a collection returns an `INVALID_FILTER_PATH` one, on every adapter (the shorthand does not quantify elements; test a collection element inside an explicit quantified group); on an adapter that declares `CONTAINS_ALL`, as both bundled adapters do, a `CONTAINS_ALL` condition through a collection or through a reference inside an embedded list returns an `INVALID_FILTER_PATH` one too (use an explicit `ANY`, `ALL` or `NONE` group for a collection's elements), and one on a field that is neither a list nor read through an embedded list an `INVALID_FILTER_OPERATOR` one; and an invalid text value, a `CONTAINS_ALL` value that is not a non-empty array of non-null scalars, an `IIN` value that is not an array of strings without U+0000 (or, on MongoDB, is longer than a regular expression allows), an `IIN` condition on a field that is not `String`, or any value but `null` with `IS_EMPTY` or `IS_NOT_EMPTY`, an `INVALID_FILTER_VALUE` one.

List and aggregate input schemas also publish `QLQuantifier` (`ANY`, `ALL`, `NONE`), the recursive `QLQuantifiedGroup`, `QLFilterGroup.ANY/ALL/NONE`, and `QLTypeFilterExpression.quantifier`. These inputs and their curated descriptions appear on every runtime, independently of adapter capabilities. The descriptions explain paths relative to each element, same-element correlation and visibility. Execution of explicit quantified groups or field filters requires the adapter to declare `queryFeatures.quantifiers: true`; otherwise the call returns an `UNSUPPORTED_QUERY` tool error before database reads. Both bundled adapters declare it. An adapter enabling `quantifiers` must also declare `referenceEmptiness: true`, the capability for emptiness conditions on references and collections.

On a declaring adapter, a [collection filter path](/guide/queries#collection-frames) returns each record once, so list results, pages and `totalCount` count matching records. Existing relation terms and dotted group conditions use `ANY` implicitly. Terms or conditions on the same collection prefix in one group must match the same child; separate groups may use different children. A field filter can choose the quantifier explicitly:

```javascript
const result = await callTool('series', {
  seasons: {
    quantifier: 'NONE',
    terms: [{ path: 'year', operator: 'LT', value: 2000 }],
  },
  pagination: { page: 1, size: 10, count: true },
});
```

`ANY` needs some visible element to match, `ALL` needs every visible element to match, and `NONE` needs none to match. `ALL` and `NONE` hold when no visible elements exist. Without terms or conditions, `ANY` means “has an element,” `NONE` means “has none,” and `ALL` is always true. A client's target `find` scope decides which elements exist, separately from testing the conditions. These rules also apply to a single reference, whose visible referenced record is its only possible element.

Explicit groups belong inside the existing top-level `AND` or `OR` arguments, and recursively inside other groups. A quantified group's required `path` is relative to the containing element, or the queried record at the top level. It may cross single references or embedded objects and must end at a collection or single reference. It cannot cross a collection or embedded list: nest groups to reach another collection. Inner conditions and quantified field-filter terms use paths relative to that element, and every quantified term needs a path; empty terms are allowed. For example, this aggregate filters series by a matching season without multiplying series by the number of matching seasons:

```javascript
const result = await callTool('series_aggregate', {
  AND: [{
    ANY: [{
      path: 'seasons',
      conditions: [{ field: 'year', operator: 'GTE', value: 2020 }],
    }],
  }],
  aggregation: {
    groupId: 'name',
    facts: [{ operation: 'COUNT', factName: 'seriesCount', path: 'id' }],
  },
});
```

A collection path in an aggregate's `groupId` or facts still expands rows. Shorthand filters sharing those collection prefixes select the joined rows; explicit quantified groups retain their per-record meaning. Other collection filters do not multiply aggregate input rows. Sorting through a collection fails with `INVALID_FILTER_PATH`; aggregate sorting uses result fields. [Query limits](/reference/api#configurequerylimits) also apply to MCP calls: `maxFrameNesting` counts nested reference and collection frames, and explicit quantified groups count toward the logical group-depth limit.

The arguments object of every input schema is closed with `additionalProperties: false`, so hosts that validate tool input reject an undeclared key before the call reaches the server. `callTool` rejects an undeclared key that the caller sent with an [`MCP_UNKNOWN_ARGUMENT`](#unknown-arguments) result, without executing the tool. Nested input objects are not closed in the schema; GraphQL already rejects their unknown fields.

### Output schemas

An output schema mirrors the generated selection set; nullable GraphQL positions accept `null`. A scalar gets a JSON `type` only when it is a GraphQL spec scalar (`Int`, `Float`, `String`, `Boolean`, `ID`) or a [`createValidatedScalar`](/reference/scalars#createvalidatedscalar) chain that ends at one, because only those serialize through a spec scalar. `RecordVersion` is an additional managed exception, with integer `minimum: 1` and `maximum: 9007199254740991` in both input and output schemas. Every other scalar is published without a `type` or `format`, since its own `serialize` decides its JSON form:

- `Date`, `DateTime` and `Time`, whose serializer may return an ISO instant, epoch milliseconds or `YYYY-MM-DD`. When neither the scalar nor the field has a description, the schema carries one such as `Date/time value; its JSON form is defined by the server's Date scalar (commonly an ISO 8601 string).`
- Custom scalars with a hand-set `baseScalarType` storage hint, such as a `Decimal` hinted as `Float` that serializes `'12.30'`.
- Opaque custom scalars.

Validating MCP clients, including the SDK `Client`, check `structuredContent` against the output schema with formats, so a published `format` or primitive type that the serializer does not produce would make them reject a valid result.

Input and output differ for these scalars: an input `Time` argument still advertises `format: 'time'`, while the output carries whatever `serialize` returns, often an ISO instant. A host that validates input formats can reject a value an agent copies from one tool's output into another tool's input. On MongoDB these scalars are stored in `Date` paths, so a value such as `'14:30:00Z'` that matches the `time` format fails the generated write with a cast error instead of being stored.

Next to the root field, the output schema declares the optional keys MCP adds to results: `totalCount` on list tools with a `pagination` argument, and `truncated` on ordinary mutation tools when `limits.maxResultBytes` is set at setup. The key is `__totalCount` or `__truncated` when the root field itself has that name; GraphQL reserves the `__` prefix, so no root field can collide with it. See [results and errors](#results-and-errors).

## Generation options

| Option | Default | Behavior |
| --- | --- | --- |
| `include`, `exclude` | Unset | A name or array of raw GraphQL names, published tool names, or the categories `'query'` and `'mutation'`. Exclusion wins. A [virtual field tool](#virtual-field-tools) matches its own names only. |
| `includeTypes`, `excludeTypes` | Unset | Filter by object return type name. Aggregate tools resolve their entity through their sibling list query, and virtual field tools use the type that declares the field. The [transaction tool](#transaction-tool) has no entity type: the filters test the types its operations write. |
| `toolNamePrefix` | `''` | Prefix published names; GraphQL field names remain unchanged. |
| `selectionDepth` | `1` | Depth of automatically selected object relationships, counted from the root field's result, or from the field's result for a virtual field tool. Each nested collection it reaches is read with one query per returned row, or per batch of rows with an adapter that [batches collection reads](/guide/relationships#batched-collection-reads); see `nestedCollections`. |
| `nestedCollections` | `'all'` | `'none'` leaves nested collections, object list fields with a `pagination` argument such as non-embedded one-to-many relations, out of every generated selection and output schema. A tool's `toolOverrides` value wins. Other values throw `MCP_INVALID_OPTIONS` at setup. |
| `includeId` | Ignored | Deprecated; it never changed the generated selection. Every scalar or enum field without required arguments, `id` included, is selected, except that virtual fields without `mcp: 'select'` are left out below a list position, as [virtual field tools](#virtual-field-tools) describes; an object type with none selects `__typename`. |
| `toolOverrides` | `{}` | Per-tool title, description, annotations, selection depth, nested collections, or explicit selection. |
| `asyncMutationTools` | `false` | Opt into [generated submissions and receipt reads](#native-jobs-and-set-updates). |
| `updateManyTools` | `false` | Opt into [set writes](#native-jobs-and-set-updates). |
| `transactionTools` | `false` | Since 3.16.0, `true` publishes the schema's generated [transaction field](#transaction-tool) as one tool. `undefined`, `null` and `false` leave it, and any mutation shaped like it, unpublished. Other values throw `MCP_INVALID_OPTIONS` at setup. |
| `limits` | Unset | Pagination and serialized result-size controls, validated at setup. |
| `textFormat` | `'pretty'` | JSON format of the text content block of results: `'pretty'`, indented by two spaces, or `'compact'`. `maxResultBytes` measures that text. Other values throw `MCP_INVALID_OPTIONS` at setup. |
| `toolMiddleware` | Unset | A middleware function or array surrounding actual tool execution; validated and copied at setup. |
| `context` | `{}` | In-process GraphQL context value or factory. |
| `schemaPlugins` | Unset | Plugins whose `onSchemaChange` hook is invoked in in-process mode; validated before any hook runs, falsy entries skipped, a misspelling of `onSchemaChange` on a plugin that lacks it rejected, asynchronous hooks awaited. Typed as `EnvelopSchemaPlugin` or `SchemaPluginObject` entries, so Envelop and Yoga `Plugin` arrays and class instances compile, including ones with `call` or `apply` members; functions and promises do not. `EnvelopSchemaPlugin` is `@simtlix/simfinity-core`'s declaration, which this package re-exports, so both packages can be re-exported together with `export *`. |
| `execution` | `{ mode: 'in-process' }` | Local schema execution or remote GraphQL HTTP execution. |

Tool names must contain only letters, digits, underscores, and hyphens, with a maximum length of 128. A prefix must use the same character set. If query and mutation fields generate the same name, the first tool wins and the duplicate is skipped with a warning. Virtual field tools come after all of them, so they are the ones skipped; see [virtual field tools](#virtual-field-tools).

An `includeTypes` allowlist also excludes tools without an object entity type. Excluding an entity type hides its recognized aggregate tool as well.

### TypeScript option types

The `options` parameter is typed `GenerateMCPToolsInit` for `generateMCPTools`, `MCPServerInit` for `createMCPServer` and `startStdioMCPServer`, and `HTTPMCPHandlerInit` for `createHTTPMCPHandler`. Each accepts every value of its option interface (`GenerateMCPToolsOptions`, `MCPServerOptions` or `HTTPMCPHandlerOptions`), plus the wider `execution` and `limits` forms of `MCPOptionsInit` that the runtime accepts:

- `execution` also takes `MCPRemoteExecutionInit`. Its `headers` is an `MCPRemoteHeadersInit` (a plain object, a `Headers` instance, a `Map` or readonly `[name, value]` pairs), `null` or `false`. Its `timeoutMs` is a number, a numeric string, a bigint, `null` or `false`.
- `limits` takes `MCPLimitsInit`, `null` or `false`. Caps are numbers, numeric strings, bigints, `null` or `false`, and `defaultPagination` may also be `null` or `false`.

The option interfaces, `MCPLimits` and `MCPRemoteExecutionOptions` keep the 3.5.6 shapes of their existing members, such as `headers?: Record<string, string>` and number caps, so code that reads options back, for example to rotate `execution.headers.authorization`, compiles unchanged. Later releases add only optional members, such as `nestedCollections` and `textFormat` (typed `MCPNestedCollections` and `MCPTextFormat`) and the `retry` opt-ins. Annotate a variable with the option interface when you read it back. Pairs built in a separate variable need `as const`.

### Tool classification

Each root field is classified into an operation that decides its title, description and annotations:

- Simfinity's generated list and aggregate queries carry their operation in `extensions.simfinityQuery`, which decides whether a query is published as a list or an aggregate tool. A list query stays a list tool, with `totalCount`, even when its type declares a field named `aggregation` and so has an `aggregation` filter argument. Generated list fields also carry `countSink: true` there; see [counted lists](#counted-lists). A [named view](/guide/mcp#named-view-tools) carries `view: { name }` in the same marker alongside its base `typeName`, `operation: 'find'` and `countSink: true`. It is a list tool titled by its field name. Its description appends the generated filter sentence to the view's description, unless `toolOverrides.description` replaces it.
- Other query fields, including those of a schema rebuilt from SDL, are published as aggregate tools when they have an `aggregation` argument. Otherwise a list query is a list tool only with a `pagination` argument, and a single-record query is a get-by-id tool only with an `id` argument. Any other query is a read-only custom query, titled by its field name and described as ``Run the read-only `currentUser` query.``, unless the field has its own description. Fields registered with [`registerCustomQuery()`](/reference/api#registercustomquery) carry no marker and are classified this way: they have no `pagination` or `id` argument, only an optional `input`.
- Simfinity's generated mutations carry `extensions.simfinityMutation`: `{ typeName, operation }` with `operation` `'save'`, `'update'` or `'delete'` for the generated add, update and delete mutations; `{ typeName, operation: 'state_changed', action, from, to }` for state-machine actions; and `{ operation: 'custom_mutation' }` for mutations registered with `registerMutation()`. Extensions are not part of SDL, and Simfinity's introspection extension does not expose these keys.
- Since 3.16.0, the generated transaction field carries `extensions.simfinityTransaction` and a description that starts with `Simfinity transaction: runs the listed generated mutations in order in one database transaction.` Such a field, and any mutation that has the marker description or the structural signature of one (a single `operations: [X!]!` argument whose fields each match a mutation root of the same schema by name and input type, a generated root or any root of that name, also when some or all of those roots are missing and the field returns a list of an object type with a field named after each operation), is never published as a custom tool; only `transactionTools: true` publishes it, and only when it is classified as a transaction tool. See [the transaction tool](#transaction-tool).
- Without that marker, as in a schema rebuilt from SDL or introspection or a hand-built schema, a mutation is a create, update or delete tool only when it has the placeholder description Simfinity gives generated mutations (`'add'`, `'update'` or `'delete'`) and the matching name prefix. A name alone never makes a CRUD tool, so a description-less `deleteDraft_book` state action or `updateStats` custom mutation is a custom tool. In such a schema, a custom mutation registered with exactly the placeholder description and the matching prefix, such as `registerMutation('addCredits', 'add', …)`, still reads as a create.

A state-machine action without its own description is described from its marker, for example ``Apply the `publish` state transition to an existing Book. It is allowed only while the Book is in state DRAFT and moves it to PUBLISHED. Provide `input` with the record's `id`; other fields in `input` are updated too. Returns the updated Book.`` State-machine actions, custom queries, custom mutations and named views are titled by their field name.

### Annotations

Every tool has `title` and `openWorldHint: false`. The behavioral hints depend on the operation:

| Operation | Hints |
| --- | --- |
| List, get-by-id, aggregate and custom queries, and virtual field tools | `readOnlyHint: true` |
| Create | `readOnlyHint: false`; `destructiveHint` and `idempotentHint` are unset, so MCP's defaults apply |
| Update | `readOnlyHint: false`; protected updates have `idempotentHint: true`; unprotected updates have `idempotentHint: false` when their input can insert collection items, otherwise `true` |
| Delete | `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: true` |
| State-machine action and custom mutation | `readOnlyHint: false` |
| Mutation receipt | `readOnlyHint: true` |
| Async submission or set write | `readOnlyHint: false`, `idempotentHint: false`, `destructiveHint: true` except for an async create |
| Transaction tool | `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false`, always |

`idempotentHint` describes the stored data only. A repeated call runs tool middleware, Simfinity middleware and controller hooks again. An update input can carry items to insert through an `added` list, as the generated input of a non-embedded one-to-many collection does at any depth, including `updated[].<collection>.added`; every repeat inserts those items again, so unprotected updates of this shape are not idempotent. Protected updates keep `idempotentHint: true` even with `added` items, because a repeat with the same version cannot apply another revision; protected deletes also keep the hint. Embedded lists, which an update replaces as a whole, and single references keep the hint, and so does a collection without `added`, which Simfinity leaves out when the child has no writable field besides its back-reference. A repeated delete deletes nothing more, but it still calls the controller's `onDelete` hook, with `null` because the record no longer exists, so `onDelete` hooks must tolerate `null`.

`toolOverrides` annotations are merged over these hints, so you can mark a tool idempotent when your hooks make repeats harmless. A state-machine action is usually safe to mark idempotent, because a repeat fails the transition's from-state check, unless the action keeps the record in the same state and its input inserts collection items.

## Virtual field tools

[Virtual fields](/guide/queries#virtual-fields) (`extensions.virtual`) are read through the tools of their type, with two rules, because each one runs its own resolver:

- **Selection.** Generated selections and output schemas never contain a field with a required argument that has no default. Of the virtual fields without one, a tool selects only those whose `mcp` option is `'select'` below any list position, because every item of a list runs their resolvers: inside the items of a root field that returns a list, such as list tools and list-returning custom queries and mutations, at every depth, and inside the items of any list that a tool's selection reaches, such as a nested collection or an embedded list. Elsewhere, such as at the top of get-by-id and mutation results, inside their single references and embedded objects, and in the result of a per-field tool below that is not a list, a tool selects every virtual field without required arguments, as any other field. Output schemas follow the selection. So the get-by-id tool of a shop selects `score` on the shop but not `fee` on the bookings of its nested collection, unless `fee` sets `mcp: 'select'`, and the per-field tool of a list-valued `busyRanges` selects the virtual fields of its ranges only when they set `mcp: 'select'`. List and aggregate tools have no input property for a virtual field, because their GraphQL fields have no argument for it.
- **Per-field tools.** On the type of every by-ID query, a query classified as get-by-id whose only argument is `id` and that returns an object type, as core generates for each entity type, each virtual field with a required argument that has no default gets a read tool, unless its `mcp` option is `false`: `'tool'`, the default, and `'select'` both give one. Virtual fields of embedded and no-endpoint types have no by-ID query, so they get no tool, and agents read them through the tools that select their parents. Fields whose arguments are all optional or have defaults get no tool either, nor do fields that compute without being virtual.

The per-field tool of `Barbershop.busyRanges(date: String!, professionalId: ID)`, whose type has the generated by-ID query `barbershop`:

| Member | Value |
| --- | --- |
| `name` | `<toolNamePrefix><byIdQuery>_<field>`: `barbershop_busyRanges`. |
| `title` | `Get Barbershop busyRanges`. |
| `description` | The field's description, or ``Read the `busyRanges` field of a single Barbershop by id, passing the field's arguments. Returns the Barbershop with only that field, or null when no Barbershop with that id exists or is visible.`` followed by the type's description, when it has one. |
| `inputSchema` | A required `id`, `{ type: 'string', description: 'Unique identifier (id) of the record.' }`, then the field's arguments converted as root arguments are. The schema is closed and lists `required: ['id', 'date']`; unknown keys fail with `MCP_UNKNOWN_ARGUMENT`. |
| `annotations` | `{ title, openWorldHint: false, readOnlyHint: true }`, with `toolOverrides` annotations merged over them. |
| `outputSchema` | `{ barbershop: { busyRanges: … } }`, where `barbershop` accepts `null` and carries the type's description, and `busyRanges` follows the field's result. |
| `kind` | `query`. |

The tool reads the record through the by-ID query and selects only the field:

```graphql
query barbershop_busyRangesOperation($id: ID!, $date: String!, $professionalId: ID) {
  barbershop(id: $id) {
    busyRanges(date: $date, professionalId: $professionalId) { startTime endTime professionalId }
  }
}
```

The operation name is never prefixed, and it declares `id` as non-null, as the input schema does, even when the by-ID query's own `id` argument is nullable, as the generated one is. The field's result is selected as a root field's is: `selectionDepth` counts from the result, `nestedCollections` applies, the list rule of the selection above applies to a list result, and the parent type is not expanded again. A call returns the GraphQL shape, `{ barbershop: { busyRanges: [ … ] } }`, after the type's middleware, `get_by_id` scope, root query rule and field rule have run; a record that the scope hides, or that does not exist, returns `{ barbershop: null }`, and the resolver does not run. A call that omits `id`, or sends `id: null`, is an invalid request instead: GraphQL rejects the variable before any resolver runs, and the result is `isError: true` with that error, such as `Variable "$id" of required type "ID!" was not provided.` In-process calls pass the call's context object to the resolver, and remote calls send the same operation.

Options apply to the tool's own name:

- `include` and `exclude` match its raw name, `barbershop_busyRanges`, its published name with the prefix, or `'query'`; the by-ID query's name, `barbershop`, does not match it.
- `includeTypes` and `excludeTypes` match the type that declares the field.
- `toolOverrides` keys are its published name, which wins, or its unprefixed name. A `selection` override replaces the selection of the field's result and drops the `outputSchema`.
- When the field has a `pagination` argument, `limits.defaultPagination` is injected, `maxPageSize` is enforced and the default page is checked at setup, as for a root field's; no `totalCount` is added.

Per-field tools come after every root query and mutation tool, so a name collision skips the per-field tool, never a root field's, with a warning such as `[simfinity-mcp] Duplicate tool name "shop_busy": the tool of virtual field "Shop.busy" collides with an existing query tool and is skipped — calls to "shop_busy" execute that query. Rename one of the fields, set extensions.virtual.mcp to false or use include/exclude to disambiguate.`

A field argument named `id` would clash with the tool's own `id`, so it throws `MCP_INVALID_OPTIONS` at setup when the tool would be published, that is when `mcp` is not `false`, the tool is not excluded and its name is not already taken: `The virtual field Barbershop.busyRanges has an argument named id, which its MCP tool "barbershop_busyRanges" takes for the Barbershop id. Rename the argument, set extensions.virtual.mcp to false, or exclude the tool.` A derived name longer than 128 characters throws `MCP_INVALID_TOOL_NAME`.

MCP reads `extensions.virtual` from the schema's field objects. A schema rebuilt from SDL or introspection carries no extensions, so it gets no per-field tools, and its tools select virtual fields as any other field.

## Native jobs and set updates

**Since 3.27.0.** The switches below accept the same values as `transactionTools`. Only literal `true` enables a group. A prefix, `include` or a tool override alone cannot publish it. See the [calling example](/guide/mcp#native-jobs-and-set-updates).

| Example root | Required switches |
| --- | --- |
| `addbookAsync`, `updatebookAsync`, `deletebookAsync`, `close_loanAsync`, `mutationJob` | `asyncMutationTools` |
| `saveBooksAsync` (generated transaction named `saveBooks`) | `asyncMutationTools`, `transactionTools` |
| `updateManybook` | `updateManyTools` |
| `updateManybookAsync` | `updateManyTools`, `asyncMutationTools` |

Names and arguments follow the schema. An allowlist can select an async tool alone. Excluding its synchronous source blocks the sibling. Excluding an ordinary update also blocks its set tools. Transaction filters cover all reachable operations and written types. A receipt can cover any type, so a type filter suppresses the generic `mutationJob` tool. Consider a separate reviewed name allowlist when callers need receipts. Receipt authorization remains with the native query.

A rebuilt schema must retain the generated signatures, source operations and descriptions. Request `getIntrospectionQuery({ oneOf: true })` with descriptions for transactions. Unrecognized generated shapes remain hidden, including lookalikes with ambiguous signatures. Use the same selected schema at the remote endpoint. Review explicit allowlists before upgrading older remote generators that may classify new roots as custom tools.

These tools close object definitions in their input schemas and generated output objects. Submissions take the original arguments and optional UUIDv4 `idempotencyKey`. Only eligible transaction siblings advertise `bestEffort`, defaulting to false. The schema defines the set patch fields. A patch key outside that input returns `MCP_UNKNOWN_ARGUMENT` before sending a remote request, including after middleware. Native GraphQL validation and all current grants, scopes and lifecycle rules still apply.

**In source after 3.27.0.** When the schema enables renewal, use the existing `mutationJob` tool with either `{ jobId }` or `{ idempotencyKey }`. After a lost independent acknowledgement, read by the original UUIDv4 first. A missing receipt is inconclusive. Reconcile before attempting another write. The same tool filters and authorization apply. List tools again when switching schemas.

Successful submissions always return `{ jobId }` under the root. Synchronous sets return `{ matchedCount, modifiedCount }`. These fixed acknowledgements are exempt from `maxResultBytes` and reject custom selections. A missing or malformed acknowledgement raises `MCP_INVALID_RESPONSE` with an unknown outcome. The native receipt reader accepts lowercase UUID job IDs. Keep them unchanged. Submission keys are separate and can contain uppercase hex digits. An oversized receipt is an explicit `MCP_RESULT_TOO_LARGE` error. Use a narrower `mutationJob` selection or a larger limit. Never submit another write to read progress. Oversized native errors can retain a bounded `extensions.causeCode` and an available `extensions.acknowledgement` from partial data.

## Transaction tool

A schema built with the `transaction` option of [`createSchema()`](/reference/api#createschema) has a mutation field that runs a list of generated mutations in one database transaction; see [the transaction mutation](/guide/mutations#run-several-mutations-in-one-transaction). `transactionTools` decides whether MCP publishes it.

| Rule | Behavior |
| --- | --- |
| Opt-in | Off for `undefined`, `null` and `false`, on for `true`. Other values throw `MCP_INVALID_OPTIONS` at setup. Off, the field is never published, not even as a custom tool, and neither is any mutation with its `extensions.simfinityTransaction`, its marker description or its structural signature. The signature also excludes a field some or all of whose operation roots are missing, when its input has at least one operation, every operation named after a remaining root matches it by name and input type, and the field returns a list of an object type with a field named after each operation; this never classifies the field. |
| Classification | A field is a transaction tool when it has the marker description, a single `operations: [X!]!` argument whose input object `X` is `@oneOf` and has at least one field, each of which matches a mutation root of the same schema by name and input type, whether the root is generated or any root of that name, other than the field itself (an add, update or action value is the named input type of that root's `input` argument, and a delete value an input object with exactly its arguments), and a result list whose object type has `id` and a field per operation key typed like that root. `X` need not have a field for every generated mutation. |
| Rebuilt schemas | MCP never rebuilds a schema. One built from introspection must come from `getIntrospectionQuery({ oneOf: true })` with descriptions on; one built from SDL needs `@oneOf` and descriptions. When the opt-in is on and a field has the shape but is not classified, it is omitted with one `[simfinity-mcp]` warning. A rebuild that removes generated mutations must also remove the field or add it to `exclude`: `exclude` by operation key only applies to a recognized transaction tool. The tool advertises the operation keys of the local schema and rejects a key it does not advertise, as in the Input row, but a client that calls the server's GraphQL endpoint directly can still send any operation the server's transaction field accepts, so in remote mode the local schema that MCP classifies and the remote server must expose the same transaction operations. |
| Name filters | `include` and `exclude` accept it by its own name, published or raw, or by `'mutation'`. It is omitted when `exclude` names any of its operation keys, bare or with `toolNamePrefix`. `include` need not list the keys. |
| Type filters | The types its operations write: each operation's own type plus, transitively, the targets of the nested collections their inputs declare, through the items added or updated and through embedded values. Without extensions, a collection input is mapped to the output field of the same name. It is published when none is in `excludeTypes` and, when `includeTypes` is set, all are in it; an unresolvable target omits it. |
| Input | `operations` items are objects with exactly one known operation property, non-null (`minProperties: 1`, `maxProperties: 1`, `additionalProperties: false`). `callTool` holds a call to it, in-process and remotely, before anything executes and on the arguments as the middleware leaves them: an `operations` that is not a list, or an item that is not an object with exactly one advertised operation key whose value is not `undefined`, returns an `MCP_UNKNOWN_ARGUMENT` result, so a key the local tool does not advertise never reaches a remote server. See [unknown arguments](#unknown-arguments). |
| Annotations | `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false`. A `toolOverrides` entry is merged over them. |
| Selection | `{ id <key> … }`: each operation key is selected with the `selectionDepth` and `nestedCollections` of that root's own tool, including its `toolOverrides` entry, except an explicit `selection`; as below any list position, only virtual fields with `mcp: 'select'` are selected. The list wrapper takes no level of `selectionDepth`, and the tool's own `selectionDepth` and `nestedCollections` overrides are ignored. An explicit `selection` on the transaction tool replaces the result's selection and drops its `outputSchema`. Fields hidden by an operation tool's explicit `selection` still appear in the transaction result; hide them with field authorization instead. |
| Result | Each item is reduced to `{ id, <its operation key> }`, in-process and remotely, partial data with errors included, before the result is serialized and measured against `maxResultBytes`. The key is the one whose value is set or, when none is, the one the operation at that position sent; an item whose key is ambiguous is kept whole. With an explicit `selection` on the transaction tool, items are returned as selected. |
| Oversized result | The compact value is `[{ id, <operationKey>: { id, version? } \| null }]`, with `null` ids kept for deletes of missing records, and `version` when that root returns one. The notice says that the operations were applied all together or not at all, never in part; errors without a root value leave the outcome unknown, including failures after a successful commit during session cleanup, result serialization or a remote request. Check the current state before retrying, since the changes may already have been committed. |

Calls run the field's operation with the call's `context` in-process, or send it to the endpoint in remote mode, so the authorization rules of the field and of every operation apply as for any client. The title is the field name. A server that enables the field exposes it as a custom tool to an MCP package of an earlier release; see the [upgrade notes](/resources/compatibility#lifecycle-helpers-and-the-generated-transaction).

## Tool overrides

```javascript
const generated = mcp.generateMCPTools(schema, {
  toolNamePrefix: 'catalog_',
  toolOverrides: {
    catalog_series: {
      title: 'Search series',
      description: 'Browse the catalog by name, year, or category.',
      selection: 'id name year category',
    },
  },
});
```

Keys may use the published tool name or the original field name; a published-name override takes precedence. Supported properties are `title`, `description`, `annotations`, `selectionDepth`, `nestedCollections` and `selection`; a deprecated `includeId` is accepted and ignored. Every entry's `nestedCollections` is validated at setup, whether or not its tool is published, so a misspelled key or an excluded tool does not hide an invalid value. Annotation properties are merged over generated annotations.

`selection` accepts `id name` or `{ id name }`. It replaces the automatic selection, omits `outputSchema` and ignores `nestedCollections`. Ensure the selection is valid for the schema; invalid selections become GraphQL execution errors.

## Limits

```javascript
const limits = {
  maxPageSize: 100,
  defaultPagination: { page: 1, size: 20 },
  maxResultBytes: 262144,
};
```

| Property | Behavior |
| --- | --- |
| `maxPageSize` | Rejects `pagination.size` above the cap with `MCP_PAGE_SIZE_EXCEEDED`. |
| `defaultPagination` | Injected when a tool has a pagination argument and the caller supplies none. Must be valid for the `pagination` argument type of every published tool; for Simfinity's `QLPagination`, provide both `page` and `size`. |
| `maxResultBytes` | Caps the UTF-8 text content block, pretty-printed JSON or compact JSON with `textFormat: 'compact'`, for successful `data` or the error payload `{ errors, data? }`. Oversized query payloads return `MCP_RESULT_TOO_LARGE`; an oversized mutation payload is replaced by the root ids and a notice, because the write already ran. |

`limits` is validated when the executor, server or HTTP handler is created, before `schemaPlugins` run; invalid settings throw `MCP_INVALID_LIMITS`:

- A falsy `limits`, `defaultPagination` or cap (`undefined`, `null`, `false`, `0`, `''`, as `condition && 100` produces) leaves it unset. A truthy `limits` or `defaultPagination` must be an object.
- A cap must be a number of at least 1. Numeric strings, such as environment variables, and bigints are converted, `'Infinity'` included. A `NaN` cap, such as `Number()` of an unset environment variable, applies no cap and logs one warning per setup. Numbers below 1, such as `-1` or `0.5`, `true`, blank strings, strings that are not numeric or that convert to a number below 1 (such as `'0'`, `'0.0'` or `'0.5'`), objects, arrays and functions throw.
- `defaultPagination` is checked against the `pagination` argument type of every published tool. For `QLPagination`, `page` and `size` are required positive integers, `count` must be a boolean and no other key is allowed; a custom pagination type is checked against its own GraphQL type. `size` must not exceed `maxPageSize`. The error names the tool and quotes the GraphQL error, for example `limits.defaultPagination is not a valid QLPagination for the pagination argument of tool "books": Field "page" of required type "Int!" was not provided.` Core's own page-size cap, [`configureQueryLimits`](/reference/api#configurequerylimits), can change at runtime and is unknown in remote mode, so it is not checked.

`callTool` reads the `limits` object you passed on every call, and the HTTP handler reads `options.limits` again for every request, so later changes apply. A cap changed after setup to an invalid value makes calls reject with `MCP_INVALID_LIMITS`; a `defaultPagination` set after setup is injected without the type check.

Configure positive bounds appropriate for your application. A page-size cap by itself does not add pagination to unpaginated calls; pair it with `defaultPagination` when you need bounded defaults. Result-size checking happens after execution, so it does not limit database work. Neither does the page-size cap for nested collections: with the default `selectionDepth: 1`, each one is read with one query per returned row, or per batch of rows with an adapter that batches collection reads, up to 100 items per row or `configureQueryLimits()`'s `maxPageSize` when lower. Leave them out with `nestedCollections: 'none'` when agents list many records. `limits` do not bound nested collection writes either; cap them with [`configureMutationLimits`](/reference/api#configuremutationlimits).

The size cap covers the logical payload, including errors, partial data and a counted list's `totalCount`. It excludes MCP envelope overhead, the duplicate `structuredContent`, and middleware-created results. Limit diagnostics (`MCP_RESULT_TOO_LARGE`, `MCP_PAGE_SIZE_EXCEEDED` and `MCP_UNKNOWN_ARGUMENT`) and the notice that replaces an oversized mutation result are exempt, so a tiny cap still produces an actionable result. The root id, or the id list, is returned next to that notice only when it fits within the cap. The cap does not limit remote downloads. See [oversized results](#oversized-results).

## Tool middleware

MCP middleware receives `call = { name, args, extra, kind, operation }`. It may mutate or replace `call.args`, return a tool result directly, or surround the executor using `next()`. Middleware that gates tools by name sees only the [transaction tool](#transaction-tool)'s name; the operations it runs are in `call.args.operations`.

```javascript
const generated = mcp.generateMCPTools(schema, {
  toolMiddleware: [
    async (call, next) => {
      const started = Date.now();
      try {
        return await next();
      } finally {
        console.error(`${call.name}: ${Date.now() - started}ms`);
      }
    },
  ],
});
```

Return the result from `next()`. Calling it twice, or returning no result from the completed chain, throws `MCP_MIDDLEWARE_ERROR`. This contract differs from Simfinity's [global middleware](/guide/middleware), which runs before the database resolver.

Middleware may be synchronous. If any middleware throws, synchronously or asynchronously, the previous middleware's `next()` promise rejects, so outer `try { return await next(); } catch { … }`, `.catch()`, `.then(onSuccess, onFailure)` and `.finally()` boundaries see the error. A middleware may start `next()` and await other work before awaiting the promise it returned. Every `next()` promise is marked as handled: a rejection that no middleware awaits or returns is dropped instead of becoming an unhandled rejection, so await or return `next()` when you need its outcome. A synchronous `try { return next(); } catch { … }` without `await` catches nothing, because the error arrives as a rejection.

Keys in `call.args` must be declared arguments of the tool when the chain reaches execution, unless middleware added them:

- An undeclared key that the caller sent is rejected with `MCP_UNKNOWN_ARGUMENT` and the tool does not run. The caller's keys are recorded before middleware runs, so a middleware that reads its own custom key must delete it from `call.args` before calling `next()`. This only helps with hosts that do not validate tool input: hosts that validate against the closed `inputSchema` reject undeclared keys before the call reaches the server and its middleware. There is no option to declare extra keys in the published schema.
- Keys that middleware adds, such as an owner filter added to every tool, pass through as before, including to tools that do not declare them. They are still sent as GraphQL variables, which GraphQL ignores when the operation does not declare them.
- Keys whose value is `undefined` are ignored.

Pass one function or an array of functions. Every function runs, whatever its declared parameter count. A non-array value or a non-function entry, including `null` from `condition && middleware` and an empty slot in a sparse array such as `[a, , b]` or `new Array(2)`, throws `MCP_INVALID_MIDDLEWARE` naming the index when the tools, server or HTTP handler are created. The stack is copied at setup, so later changes to the array have no effect.

## Execution and context

In-process execution calls GraphQL directly against the supplied schema. Each tool's GraphQL operation is parsed and validated on its first in-process call and reused, while the schema is still validated on every call, so results and errors are those of `graphql()`. Do not change the schema's types after the tools are created; wrapping resolvers stays supported. `context` may be an object or an async factory `(extra) => context`. For the HTTP handler, a factory is invoked as `(req, extra) => context`, which allows application authentication to populate context per call.

Generated tools receive your context object itself, on counted list calls too: its identity, class, private fields, own properties and in-place writes are those of the object you supply, and a factory may return `null`. Only a list tool whose field lacks core's `countSink` marker, such as a custom list query, sees a different object on counted calls; see [counted lists](#counted-lists).

Pass [authorization plugins](/guide/authorization) in `schemaPlugins` for standalone in-process execution. Only `onSchemaChange` is invoked; resolver wrapping is supported, a full Envelop request lifecycle is not.

- Every entry is validated before any hook runs. `false`, `null` and `undefined` entries are skipped. A non-array value, a function (pass the factory's result, such as `createAuthPlugin(permissions)`), an array, a promise (any object with a `then` method or getter), a non-function `onSchemaChange`, or an object with no plugin hooks throws `MCP_INVALID_SCHEMA_PLUGIN`.
- On a plugin without a function `onSchemaChange`, a misspelling of it also throws `MCP_INVALID_SCHEMA_PLUGIN`, with a hint to use `onSchemaChange`. A misspelling is an own or inherited method or getter whose name starts with `onSchema` in any letter case, or is at most two edits from `onSchemaChange` ignoring case, where swapping two adjacent letters counts as one edit: for example `onSchemaChanged`, `onschemaChange`, `onSchemChange` or `onShemaChange`. A property under such a name that is neither a method nor a getter is not treated as a misspelling.
- Next to a function `onSchemaChange`, other `onSchema*` members, such as an `onSchemaReady` or `onSchemaChangeImpl` helper, are accepted. Like any other `on*` member, they appear in the one-time warning described below.
- Validation reads `onSchemaChange` directly and inspects every other property, including `then`, through its property descriptor, so it calls no getter other than `onSchemaChange`. A hook defined as a getter counts as present, and an entry with a `then` getter is rejected as a promise without running it.
- A plugin with other hooks (`on*`, `instrumentation`, `requestDidStart` or `serverWillStart`) gets one console warning naming the hooks MCP ignores. Plugins it would add through `onPluginInit`/`addPlugin` are not installed.
- `replaceSchema` accepts only the schema MCP was given; any other schema throws `MCP_UNSUPPORTED_SCHEMA_REPLACEMENT`. Wrap resolvers in place instead.
- A promise returned by `onSchemaChange` is awaited. `createMCPServer`, `startStdioMCPServer` and `createHTTPMCPHandler` resolve after installation and reject if it fails. `generateMCPTools` stays synchronous; its tool calls wait for installation and reject with the installer's error if it failed. Envelop and Yoga do not await `onSchemaChange`, so keep installation synchronous for plugins you share with them.
- Hooks run only after the schema, the other options and every entry are validated, so a configuration error is reported before any hook changes the schema and leaves its resolvers as they were. The server and transport factories load the SDK first: `createMCPServer` loads the SDK server API, `startStdioMCPServer` also loads the stdio transport, and `createHTTPMCPHandler` also loads the Streamable HTTP transport, all before validating options and running hooks. An SDK error therefore comes before any option error, including `createHTTPMCPHandler`'s `MCP_INVALID_TRANSPORT_OPTIONS`, and leaves the schema untouched.

### Remote execution

```javascript
const generated = mcp.generateMCPTools(schema, {
  execution: {
    mode: 'remote',
    endpoint: 'https://api.example.com/graphql',
    headers: { Authorization: `Bearer ${process.env.GRAPHQL_TOKEN}` },
    timeoutMs: 10000,
    retry: { attempts: 2, backoffMs: 250, retryAfter: true, jitter: true },
  },
});
```

The local schema still determines tool definitions and generated operations. Keep it compatible with the remote server.

`endpoint` is required in remote mode. Requests use HTTP POST with the generated query and variables. Local context and schema plugins are not applied to remote execution.

The endpoint is passed to `fetch` as given, so it can also be a `URL` or `Request` instance. It must not include a username or password; send credentials in `headers`. `fetch` rejects such a URL on every call, so it throws `MCP_INVALID_EXECUTION_CONFIG` when the tools, server or HTTP handler are created. Other endpoints that the default `fetch` cannot request, such as relative, unparsable or non-`http(s)` URLs, are accepted at setup, because an application that replaces `globalThis.fetch` may handle them. When `fetch` rejects one with an error that quotes the URL, the call fails with `MCP_REMOTE_REQUEST_FAILED` and the message `execution.endpoint must be an absolute http(s) URL, such as https://api.example.com/graphql` instead of that error; other `fetch` errors, such as an application `fetch`'s own network failure, keep their message. No message quotes the URL, which may carry credentials or an API key. `endpoint` is read on every call: one changed after setup to a URL with credentials fails the call with `MCP_REMOTE_REQUEST_FAILED` and the setup message.

`headers` is configuration, not a per-request factory; incoming MCP credentials are not forwarded automatically. It accepts a plain object, a `Headers` instance, a `Map` or an array of `[name, value]` pairs, and any falsy value (`undefined`, `null`, `false`, `''`, `0`) sends no extra headers:

- A plain object contributes its own enumerable string keys, as spreading it did.
- Names are case-insensitive. A `Content-Type` in any casing replaces the `application/json` default and is sent once; when the input repeats it, the last value wins. Other repeated names are combined, as `fetch` does.
- Headers are read on every call, so mutating or replacing them, for example to rotate a token, applies to later calls. They must be readable more than once: a string, a number, `true`, a promise (await it first), a function or a one-shot iterator such as `map.entries()` or a generator throws `MCP_INVALID_EXECUTION_CONFIG` when the tools, server or HTTP handler are created. That check reads no header value, so lazy getters on header values run only when a call reads them.
- A getter defined on the execution object itself, such as `get headers() { … }` or `get timeoutMs() { … }` in an object literal, is not run at setup, only on every call, where its value is checked like a plain property. It may therefore throw until a token loads. A getter inherited from a class, and a `Proxy` execution object, are read at setup and the value they return is checked there. A read that throws, for example until a token loads, does not fail setup: that property is then read and checked on every call only.
- An invalid header name or value, or a malformed pair, fails the call with `MCP_REMOTE_REQUEST_FAILED` before any request is sent, and a query retries it like other request failures. The message names the entry position or the header, never its value, which may be a credential. Headers replaced after setup by a value that setup would reject fail calls the same way.
- `fetch` receives the headers as a plain object with lowercase names, such as `authorization`. For the TypeScript forms, see [TypeScript option types](#typescript-option-types).

`timeoutMs` limits each remote attempt through completion of response-body reading. It takes positive milliseconds: numeric strings and bigints are converted, fractions round up (`1500.5` waits 1501 ms), and values above 2147483647, the Node.js timer limit, are capped to it. Unset, `0`, `'0'`, `NaN`, `null`, `false` and `''` disable the timeout. `Infinity`, `'Infinity'`, negative numbers, `true`, blank or non-numeric strings such as `'5s'`, objects, arrays and functions throw `MCP_INVALID_EXECUTION_CONFIG` at setup. `timeoutMs` is read again on every call; a value changed after setup to an invalid one makes the call reject with `MCP_INVALID_EXECUTION_CONFIG`.

`retry.attempts` counts additional attempts, with linear backoff of `backoffMs × retry number`; the default backoff is 250 ms. Two opt-ins change the wait, and only for exactly `true`:

- `retryAfter: true` makes the next retry wait at least the `Retry-After` of a retried HTTP 429 or 5xx response, given as delta-seconds or an HTTP-date: an IMF-fixdate, or the obsolete RFC 850 and asctime forms, all read as GMT (RFC 9110 §5.6.7). A header that asks for more than `maxRetryAfterMs` (default 10000 ms, capped at 2147483647) ends the retries at once with that response's error. A missing or invalid header, including other date text such as an ISO 8601 date or `May 2030`, keeps the backoff. `maxRetryAfterMs` bounds each wait, not their total, so many attempts can exceed an MCP client's request timeout.
- `jitter: true` adds a random wait of up to half of `backoffMs × k` to retry k, so concurrent callers spread their retries.

 Only queries retry after network or body-read failures, timeouts, HTTP 429, or HTTP 5xx. Mutations are never retried by this transport. Client cancellation during fetch, body reading or a retry backoff rejects at once with the signal's abort reason, without another request. This holds for `callTool` with `extra.signal`, stdio and `createMCPServer` over a persistent transport. Through `createHTTPMCPHandler`, only a closed HTTP connection cancels a call; see [server and HTTP options](#server-and-http-options).

Successful HTTP responses must contain object `data` or a nonempty `errors` array whose entries have string messages. If present, `data` must be an object or null, and null data requires errors. Empty or malformed errors arrays are invalid. Malformed JSON and invalid successful response shapes return `MCP_REMOTE_INVALID_RESPONSE` without retrying.

## Server and HTTP options

| Option | Default | Applies to |
| --- | --- | --- |
| `serverName` | `'simfinity-mcp'` | All SDK server factories. |
| `serverVersion` | `'1.0.0'` | All SDK server factories. |
| `transportOptions` | Unset | HTTP handler; spread into `StreamableHTTPServerTransport`. |
| `onError(error, req, res)` | Unset | HTTP handler error reporting callback. |

The HTTP factory builds tool definitions once, then creates a fresh stateless server and transport per POST request. Mount the handler for every method, for example with `app.all`. It answers any other method, such as GET or DELETE, with HTTP 405, an `Allow: POST` header and the JSON-RPC body `{"jsonrpc":"2.0","error":{"code":-32000,"message":"Method not allowed."},"id":null}`, without invoking `context` or `onError` or creating a server or transport: a stateless handler has no standalone SSE stream to open on GET and no session to terminate on DELETE. MCP clients treat a 405 on GET as "no server stream". With `app.post`, Express answers GET with 404, which SDK clients report through `onerror`. Setting `sessionIdGenerator`, `onsessioninitialized`, `onsessionclosed` or `eventStore` is rejected at setup with `MCP_INVALID_TRANSPORT_OPTIONS`; session persistence and resumable streams require an application-managed transport with `createMCPServer`. The handler passes `req.body` to the SDK, so mount appropriate JSON parsing middleware.

Because each POST gets its own server, an MCP `notifications/cancelled`, which the client sends as a separate request, cannot reach a call in flight. That call keeps running, through a remote fetch, body reading or retry backoff, and a remote query retry still sends its request. Only closing the HTTP connection, such as a client disconnect or `client.close()`, aborts the call's signal and settles it at once.

When an HTTP request fails, `onError` can log the failure. The handler sends an HTTP 500 JSON-RPC internal error if headers have not been sent. A throwing `onError` callback does not replace that fallback handling.

## Results and errors

A successful call returns text JSON and structured data using the original GraphQL response shape:

```javascript
{
  content: [{ type: 'text', text: '{ "series": [] }' }],
  structuredContent: { series: [] },
  isError: false,
}
```

`structuredContent` holds the GraphQL `data` plus the keys MCP adds next to the root field: `totalCount` on counted list calls, or, when an oversized mutation result is replaced, the root ids (`{ id, version }` for protected results) and a `truncated` notice. These keys are `__totalCount` and `__truncated` when the root field itself is named `totalCount` or `truncated`. The text content is the same JSON, pretty-printed by default; with `textFormat: 'compact'`, it carries no whitespace, as in `{"series":[]}`, which is about half the bytes for nested results. Error results and limit diagnostics follow the same format.

Execution errors return `isError: true` and text containing `{ errors, data? }`. Partial GraphQL data is preserved when available and within `maxResultBytes`; `structuredContent` is omitted on errors.

In-process execution serializes the GraphQL errors as graphql-js produces them and does not apply [`buildErrorFormatter()`](/reference/errors#builderrorformatter). An error that a hook, validator or custom mutation throws therefore reaches the tool result with its own message, such as `connect ECONNREFUSED 10.0.0.5:8443` from a Node.js HTTP client, on both backends. Database failures appear as the adapter reports them, such as PostgreSQL's `Database operation failed` with `DATABASE_ERROR`. Replace sensitive results in [tool middleware](#tool-middleware) when tools are exposed to untrusted clients.

### Counted lists

A list tool call with `pagination: { count: true }`, sent by the caller or injected through `limits.defaultPagination`, returns the total number of matching records across all pages as `totalCount` next to the results, in `structuredContent` and in the text, and as `_meta: { count }` for client code. In-process calls report zero too. Hosts give the model `structuredContent` or the text and keep `_meta` for client code, so the model sees `totalCount`:

```javascript
{
  content: [{ type: 'text', text: '{ "series": [ … ], "totalCount": 41 }' }],
  structuredContent: { series: [/* … */], totalCount: 41 },
  isError: false,
  _meta: { count: 41 },
}
```

`totalCount` is declared in the output schema of list tools that have a `pagination` argument. It is counted toward `maxResultBytes`; when a counted list exceeds the cap, the `MCP_RESULT_TOO_LARGE` error carries the total in `extensions.totalCount`, so the agent can choose a page size. Remote execution reads a numeric `extensions.count` from the GraphQL response, such as the one the [count plugins](/reference/plugins#count-behavior) add; it becomes `totalCount` only when it is a non-negative integer and otherwise stays in `_meta.count` alone. Simfinity's count plugins omit a count of zero, so a remote call that matches nothing returns neither `totalCount` nor `_meta.count`. Aggregation resolvers do not compute counts.

In-process, Simfinity's generated list resolver reports the count to a per-call sink in the GraphQL root value instead of writing `context.count`, so the call receives your context object unchanged. Every in-process call of a generated list tool, counted or not, runs with a null-prototype root value that carries that sink: wrappers and authorization rules on the root field see it as `parent`, and every resolver in the operation sees it as `info.rootValue`. MCP reads the count only when the call requested one; a count that Simfinity middleware forces by changing the arguments is neither returned nor written to the context.

MCP picks the mechanism when the tools are created, from the field's `extensions.simfinityQuery.countSink` marker, not from the resolver that runs. A list field without the marker, such as a custom list query, keeps the previous mechanism on counted calls: its resolver receives a per-call object whose prototype is your context and writes `context.count` there. Reads reach your object, but writes stay on the per-call object and its identity differs from yours, so code that relies on private fields, own-property checks or `===` must not run in such a resolver on counted calls. Uncounted calls receive your context itself.

A generated list field keeps its marker when an application replaces or wraps its resolver, so MCP still passes your context itself. A resolver that writes `context.count` then writes it onto your shared object, and the call returns no total. Do one of the following:

- When a wrapper calls the generated resolver, forward `parent` or `info`. Wrappers that pass all four arguments on, such as the auth plugin's, or only `(parent, args, context)`, keep working.
- In a replacement resolver, report the total through the root-value sink:

  ```javascript
  const sink = parent?.[Symbol.for('simfinity.countSink')];
  if (typeof sink === 'function') sink(total);
  else context.count = total;
  ```

- Clear the marker before creating the tools, so MCP uses the per-call object: `schema.getQueryType().getFields().series.extensions.simfinityQuery.countSink = false`. `schemaPlugins` run after the tools are created, too late for this.

### Oversized results

[Native jobs and set updates](#native-jobs-and-set-updates) use fixed acknowledgements and their own limit diagnostics. The entity truncation rules below apply to ordinary mutations.

When a mutation result exceeds `maxResultBytes`, the write has already run, so the result is not reported as a failure that invites a retry. A mutation that succeeded returns `isError: false`, `_meta: { truncated: true }`, and the id of the root value (or the ids of a returned list, when every item has one) next to a `truncated` notice. Protected results retain `{ id, version }` within the cap so the caller keeps the new revision. This unprotected example keeps only the id:

```javascript
{
  content: [{ type: 'text', text: '{ "addbook": { "id": "9" }, "truncated": { … } }' }],
  structuredContent: {
    addbook: { id: '9' },
    truncated: {
      applied: true,
      message: 'addbook was applied (the record was created). Its full result (470 bytes) exceeds maxResultBytes (256) and was omitted; only the id is returned. Calling addbook again would create another record; do not call addbook again for this change; use a query tool to read the record if you need its other fields.',
      resultBytes: 470,
      maxResultBytes: 256,
    },
  },
  isError: false,
  _meta: { truncated: true },
}
```

The message depends on the operation and on the tool's merged `idempotentHint`, including a `toolOverrides` annotation. It always says whether calling the tool again could repeat the change, and never contradicts the hint: for an idempotent update or delete it says that a repeat would not repeat the change, so there is no need to call the tool again. A create says a repeat would create another record; state-machine actions and custom mutations say a repeat could repeat the change. A delete never sends the agent to read the record back. When the root value has no `id`, only the notice is returned. The id, or the id list, is also subject to the cap: when it alone exceeds `maxResultBytes`, it is dropped too, and the message says so. The notice reports `maxResultBytes` rounded down to whole bytes, so a fractional cap such as `512.5` appears as `512`. The output schema declares the notice only when `limits.maxResultBytes` is set at setup and the tool has no `selection` override.

A mutation result that carries GraphQL errors stays `isError: true` with `MCP_RESULT_TOO_LARGE`, and its extensions say whether the write ran: `applied: true` when the root field returned a value, otherwise `applied: 'unknown'`, never `false`, because a non-null error in a nested field can null the root of a committed write. `extensions.firstError` holds the first error message, cut to 300 characters and an ellipsis, and `data` holds the root ids when present. With `'unknown'`, the message asks the agent to check the current state with a query tool before calling the tool again.

Oversized query results keep returning the `MCP_RESULT_TOO_LARGE` error. Its message, like the notice, reports `maxResultBytes` rounded down to whole bytes.

### Unknown arguments

When the caller sends an argument key that the tool does not declare, with a value other than `undefined`, the call returns an error result and nothing is executed, so no GraphQL operation or remote request runs and a corrected retry is safe:

```json
{
  "errors": [{
    "message": "Unknown arguments \"titel\", \"limit\" for tool \"books\". Did you mean \"title\" instead of \"titel\"? Valid arguments: title, pagination. The tool was not executed.",
    "extensions": { "code": "MCP_UNKNOWN_ARGUMENT" }
  }]
}
```

A suggestion is given for a declared argument that matches the key ignoring letter case, or that is at most one edit away when either name has four characters or fewer and at most two edits away otherwise. `id` is suggested only for a match ignoring case, so a key such as `AND` or `q` is never mapped to `id`. A tool without arguments says `The tool takes no arguments.` See [tool middleware](#tool-middleware) for keys that middleware adds or consumes. The [transaction tool](#transaction-tool) applies the same rule to `operations`: a value that is not a list, or an item that is not an object with exactly one advertised operation key whose value is not `undefined`, gets this result before anything executes, locally and in remote mode.

### Error codes

| Code | Behavior |
| --- | --- |
| `MCP_PAGE_SIZE_EXCEEDED` | Returned as an error tool result. |
| `MCP_INVALID_RESPONSE` | A native submission or set operation returned no usable acknowledgement. Reconcile the unknown outcome. |
| `MCP_RESULT_TOO_LARGE` | Returned as an error tool result for an oversized query result, or for an oversized mutation result with GraphQL errors (with `extensions.applied` and `extensions.firstError`); a counted list adds `extensions.totalCount`. |
| `MCP_UNKNOWN_ARGUMENT` | Returned as an error tool result when the caller sent an undeclared argument, or an `operations` argument of the transaction tool that is not a list of items that each name exactly one advertised operation; the tool was not executed. |
| `MCP_REMOTE_HTTP_ERROR` | Non-success HTTP response without a usable GraphQL body; includes status metadata. |
| `MCP_REMOTE_REQUEST_FAILED` | Network failure or timeout returned as an error result; also remote `headers` that cannot be sent, reported without their values, and an `endpoint` that `fetch` cannot request (relative, unparsable, not `http(s)`, or changed after setup to one with credentials), reported without the URL, both before any request is sent. |
| `MCP_REMOTE_INVALID_RESPONSE` | Remote response is not valid JSON or lacks a GraphQL response shape. |
| `MCP_TOOL_NOT_FOUND` | Thrown for an unknown published tool name. |
| `MCP_CALL_CANCELLED` | Thrown when the call's signal is already aborted before execution. |
| `MCP_MIDDLEWARE_ERROR` | Thrown during a call when middleware calls `next()` twice or the chain returns no result. |
| `MCP_INVALID_MIDDLEWARE` | Invalid `toolMiddleware` configuration, including an empty slot in a sparse array; thrown at setup. |
| `MCP_INVALID_SCHEMA_PLUGIN`, `MCP_UNSUPPORTED_SCHEMA_REPLACEMENT` | Invalid `schemaPlugins` configuration, including a misspelling of `onSchemaChange` on a plugin that lacks it, or a plugin replacing the schema; thrown at setup. |
| `MCP_INVALID_OPTIONS` | A `textFormat` other than `'pretty'` or `'compact'`, an `asyncMutationTools`, `updateManyTools` or `transactionTools` value other than `true`, `false`, `null` or `undefined`, or a `nestedCollections` other than `'all'` or `'none'`, globally or in any `toolOverrides` entry, published or not; also a virtual field with an argument named `id` whose [tool](#virtual-field-tools) would be published. Thrown at setup, before `schemaPlugins` run. |
| `MCP_INVALID_SCHEMA`, `MCP_INVALID_TOOL_NAME`, `MCP_INVALID_LIMITS` | Configuration or generation errors, thrown at setup. `MCP_INVALID_TOOL_NAME` also covers a virtual field tool's derived name over 128 characters. A `limits` cap changed after setup to an invalid value also makes calls reject with `MCP_INVALID_LIMITS`. |
| `MCP_INVALID_EXECUTION_MODE`, `MCP_MISSING_ENDPOINT` | Invalid execution configuration. |
| `MCP_INVALID_EXECUTION_CONFIG` | A remote `endpoint` with a username or password, or an invalid `headers` container or `timeoutMs`, thrown at setup; the message never quotes the endpoint. A `timeoutMs` changed after setup to an invalid value makes calls reject with it. |
| `MCP_INVALID_TRANSPORT_OPTIONS` | Stateful transport settings supplied to the stateless HTTP factory. |
| `MCP_SDK_NOT_INSTALLED`, `MCP_SDK_INCOMPATIBLE`, `MCP_SDK_LOAD_FAILED` | SDK initialization failures in transport/server factories. `MCP_SDK_INCOMPATIBLE` also covers SDK modules that lack the expected exports (`Server`, the request schemas, `StdioServerTransport` or `StreamableHTTPServerTransport`); its message suggests `npm install @modelcontextprotocol/sdk@^1.31.0`. |

Remote non-success responses with a usable GraphQL body preserve that body's errors. An aborted signal is checked before in-process execution and again after awaiting the context factory, preventing a cancelled call from starting a mutation. This does not undo or cancel database work that already started. Active remote cancellation rejects during fetch, body reading or a retry backoff. Through `createHTTPMCPHandler`, a call's signal is aborted only when its HTTP connection closes, not by an MCP cancellation notification. Application context factories and middleware may also throw.

## Optimistic concurrency

`RecordVersion` maps to `{ type: 'integer', minimum: 1, maximum: 9007199254740991 }` for inputs and outputs. Protected tool detection uses core's scalar instance; a schema rebuilt from SDL/introspection uses the fallback scalar name plus its exact managed-version description. A same-named application scalar with a different description is not detected. Tool descriptions tell callers to send the version read from the record, and to re-read and reapply on `VERSION_CONFLICT` or `TRANSACTION_RETRY_EXCEEDED`, since another request or an earlier call may have applied the change. Protected updates and deletes have an idempotent stored-data hint: repeating the same precondition cannot apply another revision, even if the update has nested `added` entries; hooks can still repeat. Transition hints remain unchanged.

Default selections include `version`. An application's `toolOverrides.selection` should include it too. Oversized protected mutation results retain `{ id, version }` per root record when the compact value fits the cap; otherwise the compact value is omitted as before. Notices describe what was retained without inviting a blind retry. Custom operations returning a protected type must supply the stored version themselves. See [optimistic concurrency](/guide/concurrency).

Generated list, counted-page and aggregate tools accept nullable `valuePath` in field filters, relation terms and group conditions, including schemas rebuilt from SDL. For example, `{ stock: { operator: "LTE", valuePath: "reorderLevel" } }` compares stored fields when the server declares `queryFeatures.valuePath: true`. `value` and non-null `valuePath` are mutually exclusive, including `value: null`; both yield the server runtime's `INVALID_FILTER_VALUE`, rather than making the entire filter input `@oneOf`. Null `valuePath` keeps literal behavior. Tool descriptions explain relative origins, the supported operators, null and list semantics, and visibility. Both operand paths obey read permissions/scopes, and relation terms and quantified bodies retain their lexical origins. See [field comparisons](/guide/queries#compare-stored-fields).

The 3.18.0 embedded-frame extension reuses the existing filter inputs: `ANY`/`ALL`/`NONE` bind embedded objects and `valuePath: "$parent.limit"` reads a structural container when the server declares `queryFeatures.elementFrames: true`. The descriptor format stays at 1; input shape alone is not a capability advertisement. Embedded selection fields gain no arguments, and selected arrays remain complete. See [embedded query semantics](/guide/queries#embedded-object-lists-and-parent).
