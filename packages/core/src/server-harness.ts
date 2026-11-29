/**
 * Server-delegating harnesses (e.g. `opencode run` → `opencode serve`).
 *
 * A thin client that delegates the real work — and the LLM call — to a
 * background daemon cannot be captured by wrapping the client alone: the daemon
 * makes the request outside the proxy. This starts the server *itself*, inside
 * a regular HTTP proxy (so every child's TLS is intercepted regardless of name
 * or pre-existing daemons), waits for it to accept connections, then runs the
 * client against it with `connectFlag connectUrl`.
 *
 * One mitmproxy serves both children. Nothing harness-specific lives here; the
 * shape comes from `config.harnessServer[harness]`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { resolveMitmCa, buildCaEnv } from "./proc.js";
import { resolveHarnessBinary } from "./util.js";

export interface ServerSpec {
  serve: string[];
  connectFlag: string;
  connectUrl: string;
  trigger: string;
  /** [serverEnvName, clientEnvName]: looper mints one per-run secret and sets it on both. */
  authEnv?: [string, string];
}

export interface ServerHarnessOptions {
  harness: string;
  spec: ServerSpec;
  clientArgs: string[]; // the args after the trigger subcommand (trigger stripped)
  cwd?: string;
  env?: Record<string, string | undefined>;
  mitmdump?: string;
  bridgeScript: string;
  socketPath: string;
  caCert?: string | false;
  proxyPort?: number;
  captureBodies?: boolean;
  readyTimeoutMs?: number;
  caTimeoutMs?: number;
  killGraceMs?: number;
  log?: (msg: string) => void;
}

export interface ServerHarnessHandle {
  mitm?: ChildProcess;
  serve: ChildProcess;
  child: ChildProcess; // the client (`run`)
  pgids: number[];
  settled: boolean;
  kill: (signal?: NodeJS.Signals, graceMs?: number) => void;
}

const liveGroups = new Set<number>();
function signalGroup(pid: number, signal: NodeJS.Signals) {
  if (process.platform !== "win32") {
    try { process.kill(-pid, signal); return; } catch { /* gone */ }
  }
  try { process.kill(pid, signal); } catch {}
}
process.on("exit", () => { for (const pid of [...liveGroups]) signalGroup(pid, "SIGKILL"); });

/** Ask the OS for a free TCP port. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const p = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(p));
    });
  });
}

/** Resolve once something accepts TCP on the port (the server is up). */
export function waitForPort(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tryOnce = () => {
      const s = net.connect(port, "127.0.0.1");
      s.once("connect", () => { s.destroy(); resolve(true); });
      s.once("error", () => {
        s.destroy();
        if (Date.now() >= deadline) resolve(false);
        else setTimeout(tryOnce, 150);
      });
    };
    tryOnce();
  });
}

export async function spawnServerHarness(opts: ServerHarnessOptions): Promise<ServerHarnessHandle> {
  const log = opts.log || (() => {});
  const mitmdump = opts.mitmdump || "mitmdump";
  const readyTimeoutMs = opts.readyTimeoutMs ?? 30_000;
  const caTimeoutMs = opts.caTimeoutMs ?? 3_000;
  const killGraceMs = opts.killGraceMs ?? 2_000;
  const proxyPort = opts.proxyPort ?? 8080;
  const detached = process.platform !== "win32";
  const pgids: number[] = [];

  // CA must be resolved before any child starts — its first request may be TLS.
  let caCert = resolveMitmCa(opts.caCert);
  if (opts.caCert !== false && !caCert) {
    const deadline = caTimeoutMs > 0 ? Date.now() + caTimeoutMs : Infinity;
    while (!caCert && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
      caCert = resolveMitmCa(opts.caCert);
    }
  }

  // Regular proxy: every child routes through HTTP_PROXY, so name/daemon state is
  // irrelevant — the proxy sees all of it.
  const proxy = `http://127.0.0.1:${proxyPort}`;
  const baseEnv: Record<string, string | undefined> = { ...process.env, ...opts.env };
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy"]) baseEnv[k] = proxy;
  const caEnv = buildCaEnv(caCert, baseEnv);
  const childEnv = { ...baseEnv, ...caEnv } as Record<string, string>;
  // Per-run secret shared by server and client, so the client authenticates to the
  // server it started and never needs the user's stored credential.
  const secret = randomBytes(24).toString("hex");
  const [serveAuth, clientAuth] = opts.spec.authEnv ?? [];
  const serveEnv = { ...childEnv, ...(serveAuth ? { [serveAuth]: secret } : {}) };
  const clientEnv = { ...childEnv, ...(clientAuth ? { [clientAuth]: secret } : {}) };

  // 1) mitmproxy regular proxy.
  const mitmArgs = ["--mode", "regular", "--listen-port", String(proxyPort), "-s", opts.bridgeScript, "--set", `looper_sock=${opts.socketPath}`, "-v"];
  const mitm = spawn(mitmdump, mitmArgs, {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, LOOPER_CAPTURE_BODIES: opts.captureBodies ? "1" : "0" } as Record<string, string>,
    detached,
  });
  if (mitm.pid) { pgids.push(mitm.pid); liveGroups.add(mitm.pid); }
  let ready = false;
  let tail = "";
  const onData = (d: Buffer) => {
    const s = d.toString();
    log(`[mitm] ${s}`);
    tail = (tail + s).slice(-4096);
    if (/Proxy server listening|Listening at http/i.test(tail)) ready = true;
  };
  mitm.stdout?.on("data", onData);
  mitm.stderr?.on("data", onData);
  const mitmDeadline = readyTimeoutMs > 0 ? Date.now() + readyTimeoutMs : Infinity;
  while (!ready && Date.now() < mitmDeadline) await new Promise((r) => setTimeout(r, 200));
  if (!ready) log(`[looper] warning: proxy not confirmed ready after ${readyTimeoutMs}ms`);

  // 2) The server (proxied). `<port>` in serve args → chosen port.
  const port = await freePort();
  const serveArgs = opts.spec.serve.map((a) => a.replace("<port>", String(port)));
  const bin = resolveHarnessBinary(opts.harness);
  const serve = spawn(bin, serveArgs, {
    stdio: ["ignore", "pipe", "pipe"],
    cwd: opts.cwd || process.cwd(),
    env: serveEnv,
    detached,
  });
  if (serve.pid) { pgids.push(serve.pid); liveGroups.add(serve.pid); }
  serve.stdout?.on("data", (d) => log(`[serve] ${d.toString()}`));
  serve.stderr?.on("data", (d) => log(`[serve] ${d.toString()}`));

  const up = await waitForPort(port, readyTimeoutMs);
  if (!up) log(`[looper] warning: server did not open :${port} after ${readyTimeoutMs}ms`);
  log(`[looper] server ${opts.harness} on :${port} (up=${up})`);

  // 3) The client (`run`) pointed at the server, proxied too.
  const connectUrl = opts.spec.connectUrl.replace("<port>", String(port));
  const clientArgs = [opts.spec.trigger, opts.spec.connectFlag, connectUrl, ...opts.clientArgs];
  const child = spawn(bin, clientArgs, {
    stdio: "inherit",
    cwd: opts.cwd || process.cwd(),
    env: clientEnv,
    detached,
  });
  if (child.pid) { pgids.push(child.pid); liveGroups.add(child.pid); }
  log(`[looper] capture: server-harness ${opts.harness} (proxy :${proxyPort}, server :${port})`);

  const handle: ServerHarnessHandle = {
    mitm,
    serve,
    child,
    pgids,
    settled: false,
    kill: (signal: NodeJS.Signals = "SIGTERM", grace = killGraceMs) => {
      if (handle.settled) return;
      handle.settled = true;
      for (const pid of pgids) { signalGroup(pid, signal); liveGroups.delete(pid); }
      setTimeout(() => { for (const pid of pgids) signalGroup(pid, "SIGKILL"); }, grace).unref?.();
    },
  };
  return handle;
}