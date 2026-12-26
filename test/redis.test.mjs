import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { withRedis } from "../dist/transport.mjs";
import { execute } from "../dist/engine.mjs";
import { createRedisEye } from "../dist/index.mjs";

const origin = "http://localhost:4312";
const request = (body, extra = {}) =>
  new Request(origin + "/redis/rpc", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-redis-eye": "1",
      origin,
      ...extra,
    },
    body: JSON.stringify(body),
  });
test("host access, origin, JSON and private configuration", async () => {
  const options = {
    profiles: [
      { id: "work", password: "example-only", prefix: "app:", writable: true },
    ],
    origin,
  };
  const anonymous = createRedisEye({ ...options, authorize: () => null });
  assert.equal((await anonymous(request({ action: "config" }))).status, 401);
  const handle = createRedisEye({
    ...options,
    authorize: () => ({ subject: "alice" }),
  });
  assert.equal(
    (await handle(request({}, { origin: "https://foreign.invalid" }))).status,
    403,
  );
  assert.equal((await handle(request({}, { "x-redis-eye": "" }))).status, 403);
  const response = await handle(request({ action: "config" }));
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual((await response.json()).profiles, [
    {
      id: "work",
      label: "work",
      prefix: "app:",
      writable: false,
      writeOperations: [],
      shortcuts: [],
    },
  ]);
  assert.equal(
    (
      await handle(
        request({ profile: "work", action: "write", key: "x", op: "delete" }),
      )
    ).status,
    403,
  );
  assert.equal(
    (await handle(request({ profile: "other", action: "scan" }))).status,
    422,
  );
  assert.equal(
    (await handle(new Request(origin + "/redis/engine.mjs"))).status,
    404,
  );
});

test("rejects extra fields, invalid mutation variants and profile overrides before dialing", async () => {
  const handle = createRedisEye({
    origin,
    profiles: [{ id: "work", writable: true }],
    authorize: () => ({ subject: "a", write: true }),
  });
  for (const body of [
    { action: "overview", host: "127.0.0.2" },
    { action: "query", command: ["GET", "x"] },
    { action: "scan", mode: "raw" },
    { action: "write", op: "delete", key: "x", confirm: "x" },
    {
      action: "write",
      op: "expire",
      version: "a".repeat(64),
      key: "x",
      confirm: "x",
      seconds: 0,
    },
    {
      action: "write",
      op: "create",
      key: "x",
      confirm: "x",
      value: "test",
      database: 3,
    },
  ]) {
    assert.equal(
      (await handle(request({ profile: "work", ...body }))).status,
      422,
    );
  }
});
const server =
  spawnSync("redis-server", ["--version"], { stdio: "ignore" }).status === 0;
test(
  "isolated Redis process, no TCP or persistence",
  { skip: !server || process.platform === "win32" },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "eye-"));
    const path = join(dir, "fixture.sock");
    const proc = spawn(
      "redis-server",
      [
        "--port",
        "0",
        "--unixsocket",
        path,
        "--unixsocketperm",
        "700",
        "--dir",
        dir,
        "--save",
        "",
        "--appendonly",
        "no",
        "--maxmemory",
        "32mb",
        "--maxmemory-policy",
        "noeviction",
      ],
      { stdio: "ignore" },
    );
    t.after(async () => {
      if (proc.exitCode === null) {
        const exited = once(proc, "exit");
        proc.kill();
        await exited;
      }
      await rm(dir, { recursive: true, force: true });
    });
    const profile = {
      id: "example",
      socketPath: path,
      database: 2,
      prefix: "app:[one]:",
      writable: true,
    };
    const run = (action, params = {}) =>
      execute(profile, { action, ...params }, true);
    for (let i = 0; i < 50; i++) {
      try {
        await run("overview");
        break;
      } catch {
        await wait(40);
      }
    }
    await t.test("write scopes and identity, redacted outcome", async () => {
      const events = [];
      const permissions = { read: false, create: true, update: false, delete: false };
      const handle = createRedisEye({
        profiles: [{ ...profile, writePrefixes: ["cache:"] }],
        origin,
        authorize: () => ({ subject: "operator", permissions }),
        audit: (e) => {
          events.push(e);
        },
      });
      const create = (key) =>
        request({
          profile: profile.id,
          action: "write",
          op: "create",
          key,
          confirm: key,
          value: "sensitive value",
        });
      assert.equal((await handle(create("other:1"))).status, 403);
      assert.equal((await handle(create("cache:session:1"))).status, 403);
      assert.equal((await handle(create("cache:1"))).status, 200);
      assert.equal((await handle(create("cache:1"))).status, 409);
      assert.deepEqual(
        events.map((e) => e.outcome),
        ["failed", "failed", "ok", "failed"],
      );
      assert.ok(
        !JSON.stringify(events).includes("cache:1") &&
          !JSON.stringify(events).includes("sensitive value"),
      );

      const rpc = (payload) =>
        handle(request({ profile: profile.id, key: "cache:1", ...payload }));
      const inspect = { action: "inspect" };
      assert.equal((await rpc(inspect)).status, 403);
      permissions.read = true;
      const snapshot = await (await rpc(inspect)).json();
      const edit = { action: "write", confirm: "cache:1", version: snapshot.version };
      assert.equal((await rpc({ ...edit, op: "update", value: "edited" })).status, 403);
      permissions.update = true;
      assert.equal((await rpc({ ...edit, op: "update", value: "edited" })).status, 200);
      const current = await (await rpc(inspect)).json();
      const remove = { ...edit, op: "delete", version: current.version };
      const expire = { ...remove, op: "expire", seconds: 30 };
      assert.equal((await rpc(expire)).status, 403);
      assert.equal((await rpc(remove)).status, 403);
      permissions.read = false;
      permissions.delete = true;
      assert.equal((await rpc(remove)).status, 200);
    });
    const raw = (...args) =>
      withRedis(profile, (redis) => redis.command(...args));
    const prefix = profile.prefix;
    const key = "home:fa";
    const real = prefix + key;
    const text = '{"name":"تهران","n":9007199254740993}';
    await raw("SET", real, text, "EX", 300);
    await raw("SET", "unrelated", "value");
    await raw("SET", prefix + "session:fixture", "private");
    await raw("HSET", prefix + "user:42", "color", "red", "city", "دبی");
    await raw("RPUSH", prefix + "jobs", "open", "done");
    await raw("SADD", prefix + "tags", "red", "blue");
    await raw("ZADD", prefix + "scores", 5, "a", 4, "b");
    await raw("XADD", prefix + "events", "*", "status", "ok");
    await raw("SET", prefix + "huge", "z".repeat(300000));
    await t.test(
      "bounded discovery, TTL, search and schema types",
      async () => {
        const health = await run("overview");
        assert.equal(health.database, 2);
        assert.equal(health.count, 9);
        const result = await run("scan");
        assert.deepEqual(
          new Set(result.rows.map((row) => row.type)),
          new Set(["string", "hash", "set", "list", "zset", "stream"]),
        );
        assert.equal(result.rows.length, 7);
        assert.equal(
          (await run("scan", { mode: "exact", text: key })).rows.length,
          1,
        );
        assert.equal(
          (await run("scan", { mode: "glob", text: "home:*", ttl: "soon" }))
            .rows.length,
          1,
        );
        const search = await run("scan", { mode: "value", text: "تهران" });
        assert.deepEqual(
          search.rows.map((row) => row.key),
          [key],
        );
        assert.equal(search.partial, 1);
        assert.equal(
          (await run("inspect", { key: "huge" })).version,
          undefined,
        );
        assert.equal(
          (await run("inspect", { key: "events" })).rows[0][1][1],
          "ok",
        );
      },
    );
    await t.test(
      "only the selected key changes, expiry survives and stale snapshots fail",
      async () => {
        const before = await run("inspect", { key });
        assert.equal(before.value, text);
        const edit = {
          key,
          op: "update",
          confirm: key,
          version: before.version,
          value: '{"valid":true}',
        };
        await assert.rejects(run("write", { ...edit, confirm: "x" }), {
          code: "confirm",
        });
        await assert.rejects(run("write", { ...edit, value: "{" }), {
          code: "json",
        });
        await run("write", edit);
        await assert.rejects(run("write", edit), { code: "conflict" });
        assert.equal(String(await raw("GET", real)), edit.value);
        assert.equal(String(await raw("GET", "unrelated")), "value");
        assert.ok((await raw("PTTL", real)) > 0);
        const snapshot = await run("inspect", { key });
        const target = { key, confirm: key, version: snapshot.version };
        await run("write", { ...target, op: "persist" });
        assert.equal(await raw("PTTL", real), -1);
        await assert.rejects(
          run("write", { ...target, op: "expire", seconds: 90 }),
          { code: "conflict" },
        );
        target.version = (await run("inspect", { key })).version;
        await run("write", { ...target, op: "expire", seconds: 90 });
        target.version = (await run("inspect", { key })).version;
        assert.ok((await raw("PTTL", real)) > 0);
        await run("write", { ...target, op: "delete" });
        assert.equal(await raw("EXISTS", real), 0);
        const create = { op: "create", key, value: "new", confirm: key };
        await run("write", create);
        await assert.rejects(run("write", create), { code: "conflict" });
      },
    );
    await t.test(
      "targeted changes to collections and permission checks",
      async () => {
        for (const [name, field, value] of [
          ["user:42", "color", "blue"],
          ["scores", "a", "9"],
          ["jobs", "0", "started"],
          ["tags", "green", ""],
        ]) {
          const snapshot = await run("inspect", { key: name });
          const mutation = {
            action: "write",
            key: name,
            op: "put",
            field,
            value,
            confirm: name,
            version: snapshot.version,
          };
          await assert.rejects(execute(profile, mutation), {
            code: "readonly",
          });
          await run("write", mutation);
          const { rows } = await run("inspect", { key: name });
          assert.ok(
            rows.some((row) => row[0] === field && (row[1] ?? "") === value),
          );
        }
        assert.equal(
          (await run("query", { command: "HGET user:42 color" })).value,
          "blue",
        );
        assert.equal(
          (await run("query", { command: "GET unrelated" })).value,
          null,
        );
        await assert.rejects(run("query", { command: "GET session:fixture" }), {
          code: "protected",
        });
        await assert.rejects(run("query", { command: "FLUSHALL" }), {
          code: "unsafe",
        });
        assert.equal((await run("query", { command: "DBSIZE" })).value, 9);
      },
    );
  },
);
