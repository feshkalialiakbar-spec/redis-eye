# Redis Eye

Explore Redis from a browser with Node.js 22.17+ and no runtime dependencies. English, فارسی and العربية. The browser and server are written in strict TypeScript. No telemetry, CDN, remote inference or build tool is required by a packaged installation.

## Run

Build a checkout with `npm ci` then `npm run build`. Run tests with `npm test`. The integration suite starts its own disposable Redis Unix socket when redis-server is installed on Unix. Use `npm pack` to create an installable archive. Install it with `npm install ./<archive>.tgz` and run `npx --no-install redis-eye`. For a source checkout use `npm start`.

Set `REDIS_EYE_PASSWORD` via your environment or secret manager (at least 12 characters), then open http://127.0.0.1:4312/redis as admin. The CLI binds only to IPv4 loopback. Use a private workstation. Set `REDIS_URL` for a Redis or TLS endpoint, `REDIS_EYE_PREFIX` to constrain key names, `REDIS_EYE_LANGUAGE` to en, fa or ar and `REDIS_EYE_PORT` to change the HTTP port. The default endpoint is 127.0.0.1 port 6379, database 0. Writes are off unless `REDIS_EYE_WRITE=1`.

For multiple connections point `REDIS_EYE_CONFIG` at a private JSON file outside the application and web root. The array replaces the simple connection settings. Keep the file readable only by its owner. Example

```json
[
  {"id":"local","host":"127.0.0.1","port":6379,"database":1,"prefix":"catalog:",
   "shortcuts":[{"label":{"en":"Banners","fa":"بنرها","ar":"اللافتات"},"pattern":"banner:*"}]}
]
```

A profile accepts `url` (redis or rediss), host/port with optional username and password, or `socketPath`. Explicit database overrides the URL. Use tls and optional PEM ca/cert/key for TLS. Point at a direct Redis endpoint. Cluster discovery, redirects, Sentinel failover and arbitrary module commands are outside this version.

## Embed

Mount the exported Fetch handler on /redis and all descendants with GET and POST. Construct it once per application process. Supply a fixed origin, your own session verifier and profiles from server-only configuration. Enforce identity and permission on each request.

```ts
import {createRedisEye, type RedisEyeProfile} from "@feshkalialiakbar-spec/redis-eye";
export function mount(profiles: RedisEyeProfile[], verify: (r: Request) => Promise<string | null>) {
  return createRedisEye({
    profiles, origin: "https://admin.example.org", language: "fa", backPath: "/",
    async authorize(request) {
      const subject = await verify(request);
      return subject ? {subject, write: false} : null;
    }
  });
}
```

## Operational boundaries

* Restrict the server account with Redis ACLs and isolated databases. The prefix is prepended to relative keys. The app filters common credential and session key names. This heuristic cannot classify arbitrary private values. Grant inspection only to trusted operators. Server statistics and DBSIZE cover the server and selected database, respectively.
* Browser requests cannot change endpoints. Console commands use a bounded read-only allowlist. Press Tab to complete an example and Enter to run it. SCAN is incremental. Results can change while paging. Search inspects at most the first 8 KiB of each string per candidate. Local suggestions infer patterns and JSON shape from samples. Exact lookup avoids scanning.
* Set `identity.permissions` to control `read`, `create`, `update` and `delete` independently. Updates also require read access because the editor loads the current value. Setting an expiration requires the delete grant because it schedules removal of the key. The delete request requires a version of the key, which the UI obtains by reading it. The original `identity.write` flag is supported for integrations that opt into a single write grant.
* Writes require `profile.writable`. Use `writePrefixes` to limit writable relative keys. An empty list denies all writes. Each mutation requires a matching key name. Existing records require a complete versioned snapshot and a WATCH transaction. Creation uses SET NX. String updates use XX KEEPTTL. Expiry comparisons use PEXPIRETIME when available, otherwise only persistence state. Refresh after an interrupted write. No automatic replay.
* String previews stop at 256 KiB. Partial data, binary data and streams are read-only. Hash, list, set and sorted set edits require a complete single-page snapshot. The connection reply budget is 4 MiB. The handler caps concurrency at six, reads at 80 and writes at 10 per ten-second window per process. Protect the host login and apply your own gateway limits.
* The in-memory ledger retains the last 100 attempted mutations that reached the engine. It stores subject, profile, operation, time, key fingerprint and outcome. Provide an audit callback for durable records. No Redis values are included.
