import type {
  RedisEyeOptions,
  AuditEvent,
  RedisEyeProfile,
  Mutation,
  RedisEyePermissions,
} from "./contracts.mjs";
import { parseRequest } from "./validate.mjs";
export type * from "./contracts.mjs";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execute } from "./engine.mjs";
import { failure } from "./transport.mjs";

const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };
const assetPath = `assets/${encodeURIComponent(version)}/`;
const assets = new Map<string, [string, string]>([
  ["", ["../ui/index.html", "text/html"]],
  ["app.mjs", ["app.mjs", "text/javascript"]],
  ["i18n.mjs", ["i18n.mjs", "text/javascript"]],
  ["style.css", ["../ui/style.css", "text/css"]],
  ["commands.mjs", ["commands.mjs", "text/javascript"]],
  ["insights.mjs", ["insights.mjs", "text/javascript"]],
]);
const security = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; font-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
};
const mutationPermissions = {
  create: "create",
  delete: "delete",
  expire: "update",
  persist: "update",
  update: "update",
  put: "update",
  remove: "update",
} as const satisfies Record<Mutation["op"], keyof RedisEyePermissions>;
const mutationOperations = Object.keys(mutationPermissions) as Mutation["op"][];

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: security });
}

async function body(request: Request): Promise<unknown> {
  const chunks = [];
  let size = 0;
  if (!request.body) throw failure("syntax");
  for await (const chunk of request.body) {
    size += chunk.length;
    if (size > 1024 * 1024) throw failure("limit", 413);
    chunks.push(chunk);
  }
  try {
    const input = JSON.parse(Buffer.concat(chunks).toString());
    if (input && typeof input === "object" && !Array.isArray(input))
      return input;
  } catch {
    /* handled below */
  }
  throw failure("syntax");
}

export function createRedisEye({
  profiles,
  authorize,
  origin,
  basePath = "/redis",
  language = "en",
  audit,
  backPath,
}: RedisEyeOptions) {
  if (
    typeof authorize !== "function" ||
    !Array.isArray(profiles) ||
    !/^\/(?!\/)[\w/-]*[\w-]$/.test(basePath) ||
    !["en", "ar", "fa"].includes(language) ||
    new URL(origin).origin !== origin ||
    (backPath && !/^\/(?!\/)[\w/-]*$/.test(backPath))
  )
    throw failure("config");
  const connections = new Map<string, RedisEyeProfile>();
  for (const p of profiles) {
    if (
      typeof p?.id !== "string" ||
      (p.writePrefixes !== undefined &&
        (!Array.isArray(p.writePrefixes) ||
          p.writePrefixes.some(
            (s) => typeof s !== "string" || s.length === 0,
          ))) ||
      !/^[\w-]{1,64}$/.test(p.id) ||
      connections.has(p.id) ||
      (p.prefix !== undefined && typeof p.prefix !== "string")
    )
      throw failure("config");
    connections.set(p.id, p);
  }
  const loaded = new Map<string, string>();
  const actions: AuditEvent[] = [];
  let active = 0;
  // Per handler budget, shared across connections to limit load on the same server.
  let windowStart = performance.now(),
    reads = 0,
    writes = 0;
  return async function handle(request: Request) {
    const { pathname } = new URL(request.url);
    if (pathname !== basePath && !pathname.startsWith(basePath + "/"))
      return json({ error: "missing" }, 404);
    const requestedPath = pathname.slice(basePath.length + 1);
    const rpc = requestedPath === "rpc";
    const route = requestedPath.startsWith(assetPath)
      ? requestedPath.slice(assetPath.length)
      : requestedPath;
    if (
      rpc
        ? request.method !== "POST"
        : request.method !== "GET" ||
          !assets.has(route) ||
          (route === "" && requestedPath !== "")
    )
      return json({ error: "missing" }, 404);
    if (
      rpc &&
      (request.headers.get("origin") !== origin ||
        request.headers.get("x-redis-eye") !== "1" ||
        request.headers.get("content-type")?.split(";")[0] !==
          "application/json")
    )
      return json({ error: "forbidden" }, 403);
    let identity;
    try {
      identity = await authorize(request);
    } catch {
      return json({ error: "authUnavailable" }, 503);
    }
    if (identity instanceof Response) return identity;
    if (!identity?.subject) return json({ error: "unauthorized" }, 401);
    const permissions = identity.permissions ?? {
      read: true,
      create: identity.write === true,
      update: identity.write === true,
      delete: identity.write === true,
    };
    const writeOperations = mutationOperations.filter((op) => {
      const permission = mutationPermissions[op];
      return (
        permissions[permission] === true &&
        (permission !== "update" || permissions.read === true) &&
        (op !== "expire" || permissions.delete === true)
      );
    });
    if (!rpc) {
      const [file, mime] = assets.get(route)!;
      if (!loaded.has(file)) {
        const text = await readFile(new URL(file, import.meta.url), "utf8");
        loaded.set(
          file,
          route
            ? text
            : text
                .replaceAll("__ROOT__", basePath)
                .replaceAll("__ASSETS__", `${basePath}/${assetPath}`)
                .replaceAll("__LOCALE__", language),
        );
      }
      return new Response(loaded.get(file), {
        headers: { ...security, "Content-Type": mime + "; charset=utf-8" },
      });
    }
    if (active >= 6) return json({ error: "busy" }, 429);
    active++;
    try {
      const raw = await body(request);
      if (
        raw &&
        typeof raw === "object" &&
        "action" in raw &&
        raw.action === "write" &&
        writeOperations.length === 0
      )
        throw failure("readonly", 403);
      const input = parseRequest(raw);
      if (input.action === "config")
        return json({
          backPath,
          readable: permissions.read === true,
          profiles: profiles.map((p) => ({
            id: p.id,
            label: p.label || p.id,
            prefix: p.prefix || "",
            shortcuts: p.shortcuts || [],
            writePrefixes: p.writePrefixes,
            writable: p.writable === true && writeOperations.length > 0,
            writeOperations: p.writable === true ? writeOperations : [],
          })),
        });
      if (input.action === "write") {
        if (!writeOperations.includes(input.op))
          throw failure("readonly", 403);
      } else if (permissions.read !== true) {
        throw failure("forbidden", 403);
      }
      const profile = connections.get(input.profile);
      if (!profile) throw failure("config", 422);
      if (input.action === "history")
        return json({
          actions: actions.filter((item) => item.profile === profile.id),
        });
      const start = performance.now();
      if (start - windowStart >= 10000) {
        windowStart = start;
        reads = 0;
        writes = 0;
      }
      if (input.action === "write" ? ++writes > 10 : ++reads > 80)
        throw failure("busy", 429);
      let outcome: AuditEvent["outcome"] = "failed";
      try {
        const response = await execute(profile, input, input.action === "write");
        outcome = "ok";
        return json({
          ...response,
          elapsed: Math.round(performance.now() - start),
        });
      } catch (error) {
        if (!(
          error instanceof Error &&
          "status" in error &&
          Number(error.status) < 500
        ))
          outcome = "unknownOutcome";
        throw error;
      } finally {
        if (input.action === "write") {
          const record: AuditEvent = {
            outcome,
            time: new Date().toISOString(),
            profile: profile.id,
            subject: identity.subject,
            operation: input.op,
            keyHash: createHash("sha256")
              .update(typeof input.key === "string" ? input.key : "")
              .digest("hex")
              .slice(0, 16),
          };
          actions.unshift(record);
          actions.length = Math.min(actions.length, 100);
          try {
            await audit?.(record);
          } catch {
            /* An audit sink failure must not replay a write. */
          }
        }
      }
    } catch (error) {
      return error instanceof Error && "status" in error && "code" in error
        ? json({ error: error.code }, Number(error.status))
        : json({ error: "offline" }, 503);
    } finally {
      active--;
    }
  };
}
