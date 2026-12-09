# Zakereen Server Test Suite

Full-stack API tests that boot the real Express app (all routes, middlewares,
validators, socket.io) against an **isolated test database** and exercise every
feature end-to-end. Zero extra dependencies — built on Node's native test
runner (`node:test`) and global `fetch`.

## Running

```bash
npm test            # everything (unit + api + smoke), serial
npm run test:unit   # hijri engine + resolveUserGroup helpers
npm run test:api    # all API suites
npm run test:smoke  # fast harness sanity check
```

Requirements: the same `.env` the dev server uses, network access to the Atlas
cluster, and local Redis (BullMQ/cache — same as running the dev server).

## Safety / isolation

- Tests NEVER touch the development database. The harness
  (`helpers/testServer.js`) intercepts `mongoose.connect` and rewrites every
  connection to `<MONGODB_DATABASE>_test`, with the DB name placed correctly
  before the `?query` (the production URL builder puts it after, which silently
  falls back to the `test` DB — the harness works around that).
- `resetDatabase()` refuses to wipe any DB whose name doesn't end in `_test`.
- Suites must run serially (`--test-concurrency=1`, already in the npm
  scripts) because they share the one test database.

## Layout

| File | Covers |
|---|---|
| `smoke.test.js` | Harness boot, login round-trip, token guards |
| `unit/hijri.test.js` | Fatimid calendar: anchor, leap set, round-trips, mobile-parity |
| `unit/resolveUserGroup.test.js` | groupId-first resolution, name fallback, `sameGroup` |
| `api/users.test.js` | login, me, listing/filters, create (role rules + groupId dual-write), promote→demote restore arc, delete (+replacement admin), fcm, bulk-insert, transfer-party/jamaat |
| `api/groups.test.js` | create (both variants), RENAME cascade, transfer-role (incl. empty group.admin), add/remove/transfer member, leave, delete |
| `api/occasions.test.js` | create/create-past, hijri autofill, update/end, attendance role scoping (rename-immune), delete, all fetch variants |
| `api/analytics.test.js` | overview snapshot, kalams, attendance ranking, party leaderboard, attendance-gated user participation, suggestions (+type filter) |
| `api/misc.test.js` | kalam sync/fetch (fuzzy dedupe), vocal sessions, saved locations, tenant search |
| `api/announcements.test.js` | groups/visibility, messaging, reactions, polls, pin/unpin, presign validation |
| `api/admin.test.js` | rootadmin tenant CRUD, coordinator, suspend/reactivate lockout, stats, audit logs, soft delete |

## Fixtures

`helpers/fixtures.js#seedWorld()` builds a deterministic world before every
test: two tenants, users at every role level (userids `900000xx`, password
`test-pass-1234`), two parties in the main tenant + one in the other, with the
`groupId`/`belongsto` dual-write linkage in place. `helpers/apiClient.js` is a
minimal fetch wrapper returning `{ status, body }`.

## Bugs these tests already caught

1. `DELETE /users/remove/:id` 500 when no JSON body (Express 5 `req.body` is
   `undefined`) — fixed in `UserController.deleteUser`.
2. `transfer/role` on a group whose `admin` was `$unset` → `findById('')`
   CastError surfacing as 404 — fixed in `groupService.transferRole` (+ the
   same guard added to addMember/removeMember/transferMember/leaveGroup).

When you add a feature, add its suite here — every route should have at least
a happy-path, a permission, and a validation test.
