/**
 * Browser agent tool backed by the Browser Use CLI 3.0. Cloud browsers only:
 * the tool provisions a Browser Use cloud browser over REST and pins every CLI
 * invocation to it via BU_NAME + BU_CDP_URL, so the harness daemon can never
 * fall back to attaching the operator's local Chrome.
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BrowserUseToolSchema, describeBrowserUseTool } from "./browser-use-tool.schema.js";
import { wrapExternalContent } from "./sdk-security-runtime.js";
import { imageResultFromFile } from "./sdk-setup-tools.js";
import type { AnyAgentTool } from "./sdk-setup-tools.js";

const BROWSER_USE_API = "https://api.browser-use.com/api/v3";
const BROWSER_USE_BIN = "browser-use";
// Cloud browsers bill until stopped; the API-side timeout caps orphaned
// browsers (crashed process, missed stop) at this many minutes.
const CLOUD_BROWSER_TIMEOUT_MINUTES = 60;
// Provisioning happens under eval/parallel fan-out where transient 429/5xx are
// routine; a failed one-shot POST would score an entire task as failed.
const PROVISION_RETRY_DELAYS_MS = [2_000, 5_000];
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const MAX_CALL_TIMEOUT_MS = 900_000;
// Bounded-by-default output: page dumps re-billed every later model turn are
// the dominant agent-loop cost, so cap what a single call can inject.
const MAX_OUTPUT_CHARS = 30_000;
const OUTPUT_HEAD_CHARS = 22_000;
const OUTPUT_TAIL_CHARS = 6_000;
const MAX_STDERR_CHARS = 4_000;

const INSTALL_HINT =
  "browser-use CLI not found on PATH. Install it with: uv tool install --python 3.12 browser-use";
const AUTH_HINT =
  "Browser Use Cloud auth required. Set BROWSER_USE_API_KEY or run `browser-use auth login`.";

type CloudBrowserSession = {
  cdpUrl: string;
  daemonName: string;
  startedAtMs: number;
} & ({ source: "provisioned"; browserId: string; liveUrl?: string } | { source: "external" });

function describeSessionBrowser(session: CloudBrowserSession): string {
  return session.source === "external"
    ? "external browser (BU_CDP_URL)"
    : `cloud browser ${session.browserId}${session.liveUrl ? ` (live view: ${session.liveUrl})` : ""}`;
}

// Process-local session registry. Daemon names embed the pid, so a restarted
// gateway never adopts a stale daemon pointing at a dead cloud browser; the
// API-side timeout reaps browsers this process crashed away from.
const cloudSessions = new Map<string, CloudBrowserSession>();

type ToolResult = {
  content: Array<
    { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
  >;
  details: Record<string, unknown>;
};

function textToolResult(text: string, details: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text }], details };
}

function daemonNameForSession(sessionKey: string | undefined): string {
  const seed = `${sessionKey ?? "default"}:${process.pid}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `oc${hash.toString(36)}`;
}

async function resolveApiKey(): Promise<string | undefined> {
  const envKey = process.env.BROWSER_USE_API_KEY?.trim();
  if (envKey) {
    return envKey;
  }
  // Same stored-auth record the CLI's `auth login` writes: auth.py keeps the
  // key under the "browser_use" record (stored_auth_record).
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
  try {
    const raw = await fs.readFile(path.join(configHome, "browser-harness", "auth.json"), "utf8");
    const parsed = JSON.parse(raw) as { browser_use?: { api_key?: unknown } };
    const key = parsed.browser_use?.api_key;
    return typeof key === "string" && key ? key : undefined;
  } catch {
    return undefined;
  }
}

async function browserUseApiRequest(params: {
  apiKey: string;
  method: "GET" | "POST" | "PATCH";
  path: string;
  body?: unknown;
}): Promise<unknown> {
  const response = await fetch(`${BROWSER_USE_API}${params.path}`, {
    method: params.method,
    headers: {
      "X-Browser-Use-API-Key": params.apiKey,
      "Content-Type": "application/json",
    },
    ...(params.body !== undefined ? { body: JSON.stringify(params.body) } : {}),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `Browser Use API ${params.method} ${params.path} failed (${response.status}): ${text.slice(0, 300)}`,
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function resolveCloudTimeoutMinutes(): number {
  const raw = Number.parseInt(process.env.BU_CLOUD_TIMEOUT_MINUTES ?? "", 10);
  return Number.isFinite(raw) && raw >= 1 && raw <= 240 ? raw : CLOUD_BROWSER_TIMEOUT_MINUTES;
}

async function provisionCloudBrowser(apiKey: string): Promise<{
  id: string;
  cdpUrl: string;
  liveUrl?: string;
}> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= PROVISION_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      const browser = (await browserUseApiRequest({
        apiKey,
        method: "POST",
        path: "/browsers",
        body: { timeout: resolveCloudTimeoutMinutes() },
      })) as { id?: unknown; cdpUrl?: unknown; liveUrl?: unknown };
      if (typeof browser.id !== "string" || typeof browser.cdpUrl !== "string") {
        throw new Error(
          "Browser Use API returned an unexpected browser payload (missing id/cdpUrl).",
        );
      }
      return {
        id: browser.id,
        cdpUrl: browser.cdpUrl,
        ...(typeof browser.liveUrl === "string" ? { liveUrl: browser.liveUrl } : {}),
      };
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      const status = /failed \((\d{3})\)/.exec(message)?.[1];
      const retryable = !status || status === "429" || status.startsWith("5");
      const delay = PROVISION_RETRY_DELAYS_MS[attempt];
      if (!retryable || delay === undefined) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function ensureCloudSession(sessionKey: string | undefined): Promise<{
  session: CloudBrowserSession;
  started: boolean;
}> {
  const key = sessionKey ?? "default";
  const existing = cloudSessions.get(key);
  if (existing) {
    return { session: existing, started: false };
  }
  const daemonName = daemonNameForSession(sessionKey);
  // BYO browser: an externally provisioned CDP endpoint (eval platforms, local
  // Chromium) short-circuits provisioning; its lifecycle stays with the owner,
  // so stop only detaches the daemon and never PATCHes the browser.
  const externalCdpUrl = process.env.BU_CDP_URL?.trim();
  if (externalCdpUrl) {
    const session: CloudBrowserSession = {
      source: "external",
      cdpUrl: externalCdpUrl,
      daemonName,
      startedAtMs: Date.now(),
    };
    cloudSessions.set(key, session);
    return { session, started: true };
  }
  const apiKey = await resolveApiKey();
  if (!apiKey) {
    throw new Error(AUTH_HINT);
  }
  const browser = await provisionCloudBrowser(apiKey);
  const session: CloudBrowserSession = {
    source: "provisioned",
    browserId: browser.id,
    cdpUrl: browser.cdpUrl,
    ...(browser.liveUrl ? { liveUrl: browser.liveUrl } : {}),
    daemonName,
    startedAtMs: Date.now(),
  };
  cloudSessions.set(key, session);
  return { session, started: true };
}

type CliRunResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
};

async function runBrowserUseCli(params: {
  code: string;
  session: CloudBrowserSession;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<CliRunResult> {
  const startedAt = Date.now();
  return await new Promise<CliRunResult>((resolve, reject) => {
    const child = spawn(BROWSER_USE_BIN, [], {
      env: {
        ...process.env,
        // BU_NAME + BU_CDP_URL make ensure_daemon attach this named daemon to
        // the cloud browser; without them the harness would discover and drive
        // the operator's local Chrome, which this tool must never do.
        BU_NAME: params.session.daemonName,
        BU_CDP_URL: params.session.cdpUrl,
        // Only provisioned browsers carry an id; the daemon uses it to PATCH
        // the billing stop on clean shutdown, which must not fire for
        // externally owned browsers.
        ...(params.session.source === "provisioned"
          ? { BU_BROWSER_ID: params.session.browserId }
          : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, params.timeoutMs);
    const onAbort = () => child.kill("SIGKILL");
    params.signal?.addEventListener("abort", onAbort, { once: true });
    const settle = (fn: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      settle(() => {
        reject(error.code === "ENOENT" ? new Error(INSTALL_HINT) : error);
      });
    });
    child.on("close", (exitCode) => {
      settle(() => {
        resolve({ exitCode, stdout, stderr, timedOut, durationMs: Date.now() - startedAt });
      });
    });
    child.stdin.write(params.code);
    child.stdin.end();
  });
}

function capOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) {
    return text;
  }
  const omitted = text.length - OUTPUT_HEAD_CHARS - OUTPUT_TAIL_CHARS;
  return `${text.slice(0, OUTPUT_HEAD_CHARS)}\n...[${omitted} chars truncated]...\n${text.slice(-OUTPUT_TAIL_CHARS)}`;
}

function pythonStringLiteral(value: string): string {
  // JSON string encoding is valid Python string literal syntax.
  return JSON.stringify(value);
}

function sessionDetails(session: CloudBrowserSession) {
  return session.source === "provisioned"
    ? { browserId: session.browserId, ...(session.liveUrl ? { liveUrl: session.liveUrl } : {}) }
    : { externalBrowser: true };
}

function cliResultDetails(action: string, session: CloudBrowserSession, run: CliRunResult) {
  return {
    action,
    ...sessionDetails(session),
    daemon: session.daemonName,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    durationMs: run.durationMs,
  };
}

function formatCliFailure(run: CliRunResult): string {
  const stderrTail = run.stderr.trim().slice(-MAX_STDERR_CHARS);
  if (run.timedOut) {
    return `Browser call timed out.\n${stderrTail}`;
  }
  const stdoutTail = capOutput(run.stdout.trim());
  return [`Browser call failed (exit ${run.exitCode ?? "unknown"}).`, stdoutTail, stderrTail]
    .filter(Boolean)
    .join("\n");
}

async function execCode(params: {
  action: string;
  code: string;
  sessionKey: string | undefined;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ run: CliRunResult; session: CloudBrowserSession; started: boolean }> {
  const { session, started } = await ensureCloudSession(params.sessionKey);
  const run = await runBrowserUseCli({
    code: params.code,
    session,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
  });
  return { run, session, started };
}

function startedBanner(session: CloudBrowserSession, started: boolean): string {
  if (!started) {
    return "";
  }
  return session.source === "external"
    ? "Attached to external browser (BU_CDP_URL).\n"
    : `Started ${describeSessionBrowser(session)}.\n`;
}

async function stopCloudSession(sessionKey: string | undefined): Promise<string> {
  const key = sessionKey ?? "default";
  const session = cloudSessions.get(key);
  if (!session) {
    return "No cloud browser is running for this session.";
  }
  cloudSessions.delete(key);
  const notes: string[] = [];
  // Best-effort daemon shutdown; its clean exit also PATCHes the stop.
  try {
    await runBrowserUseCli({
      code: `stop_remote_daemon(${pythonStringLiteral(session.daemonName)})`,
      session,
      timeoutMs: 30_000,
    });
  } catch (error) {
    notes.push(
      `daemon shutdown skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // Authoritative billing stop, even if the daemon was already gone. External
  // browsers are owned by whoever provisioned them — never stop those.
  if (session.source === "provisioned") {
    try {
      const apiKey = await resolveApiKey();
      if (apiKey) {
        await browserUseApiRequest({
          apiKey,
          method: "PATCH",
          path: `/browsers/${session.browserId}`,
          body: { action: "stop" },
        });
      }
    } catch (error) {
      notes.push(`API stop failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const noteText = notes.length > 0 ? ` (${notes.join("; ")})` : "";
  return session.source === "external"
    ? `Detached from external browser.${noteText}`
    : `Stopped cloud browser ${session.browserId}.${noteText}`;
}

/** Create the Browser Use CLI-backed browser tool. */
export function createBrowserTool(opts?: {
  agentSessionKey?: string;
  workspaceDir?: string;
}): AnyAgentTool {
  const sessionKey = opts?.agentSessionKey;
  const workspaceDir = opts?.workspaceDir;
  return {
    label: "Browser",
    name: "browser",
    description: describeBrowserUseTool(),
    parameters: BrowserUseToolSchema,
    execute: async (_toolCallId, args, signal) => {
      const params = (args ?? {}) as {
        action?: unknown;
        code?: unknown;
        url?: unknown;
        fullPage?: unknown;
        timeoutSeconds?: unknown;
      };
      const action = typeof params.action === "string" ? params.action : "";
      const timeoutMs = Math.min(
        MAX_CALL_TIMEOUT_MS,
        typeof params.timeoutSeconds === "number" && Number.isFinite(params.timeoutSeconds)
          ? Math.max(1, Math.floor(params.timeoutSeconds)) * 1000
          : DEFAULT_CALL_TIMEOUT_MS,
      );

      switch (action) {
        case "status": {
          const session = cloudSessions.get(sessionKey ?? "default");
          const externalConfigured = Boolean(process.env.BU_CDP_URL?.trim());
          const authConfigured = Boolean(await resolveApiKey());
          const lines = [
            externalConfigured
              ? "Browser source: external (BU_CDP_URL set; provisioning disabled)."
              : `Cloud auth: ${authConfigured ? "configured" : `missing — ${AUTH_HINT}`}`,
            session
              ? `Browser: ${describeSessionBrowser(session)} (since ${new Date(session.startedAtMs).toISOString()})`
              : "Browser: none for this session (starts automatically on first use).",
          ];
          return textToolResult(lines.join("\n"), {
            action,
            authConfigured,
            externalConfigured,
            ...(session ? sessionDetails(session) : {}),
          });
        }
        case "start": {
          const { session, started } = await ensureCloudSession(sessionKey);
          const text = started
            ? startedBanner(session, true).trim()
            : `Already running: ${describeSessionBrowser(session)}.`;
          return textToolResult(text, {
            action,
            ...sessionDetails(session),
            started,
          });
        }
        case "stop": {
          const text = await stopCloudSession(sessionKey);
          return textToolResult(text, { action });
        }
        case "open": {
          const url = typeof params.url === "string" ? params.url.trim() : "";
          if (!url) {
            return textToolResult("action=open requires url.", { action, error: "missing_url" });
          }
          const code = [
            `new_tab(${pythonStringLiteral(url)})`,
            "wait_for_load()",
            "print(page_info())",
          ].join("\n");
          const { run, session, started } = await execCode({
            action,
            code,
            sessionKey,
            timeoutMs,
            signal,
          });
          if (run.exitCode !== 0) {
            return textToolResult(formatCliFailure(run), cliResultDetails(action, session, run));
          }
          const wrapped = wrapExternalContent(capOutput(run.stdout.trim()), { source: "browser" });
          return textToolResult(
            `${startedBanner(session, started)}${wrapped}`,
            cliResultDetails(action, session, run),
          );
        }
        case "screenshot": {
          // Prefer the agent workspace so screenshots survive as evidence
          // (eval judges and users read the workspace, not the OS tmpdir).
          const shotDir = workspaceDir ?? os.tmpdir();
          await fs.mkdir(shotDir, { recursive: true });
          const shotPath = path.join(
            shotDir,
            `browser-screenshot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`,
          );
          const fullPage = params.fullPage === true;
          const code = `capture_screenshot(${pythonStringLiteral(shotPath)}, full=${fullPage ? "True" : "False"})\nprint("saved")`;
          const { run, session, started } = await execCode({
            action,
            code,
            sessionKey,
            timeoutMs,
            signal,
          });
          if (run.exitCode !== 0) {
            return textToolResult(formatCliFailure(run), cliResultDetails(action, session, run));
          }
          return await imageResultFromFile({
            label: "browser screenshot",
            path: shotPath,
            ...(startedBanner(session, started)
              ? { extraText: startedBanner(session, started).trim() }
              : {}),
            details: cliResultDetails(action, session, run),
          });
        }
        case "exec": {
          const code = typeof params.code === "string" ? params.code : "";
          if (!code.trim()) {
            return textToolResult("action=exec requires code.", { action, error: "missing_code" });
          }
          const { run, session, started } = await execCode({
            action,
            code,
            sessionKey,
            timeoutMs,
            signal,
          });
          if (run.exitCode !== 0) {
            return textToolResult(formatCliFailure(run), cliResultDetails(action, session, run));
          }
          const output = run.stdout.trim();
          const wrapped = output
            ? wrapExternalContent(capOutput(output), { source: "browser" })
            : "(no output — print(...) values you need)";
          return textToolResult(
            `${startedBanner(session, started)}${wrapped}`,
            cliResultDetails(action, session, run),
          );
        }
        default:
          return textToolResult(
            `Unknown action ${JSON.stringify(action)}. Use one of: status, start, stop, open, screenshot, exec.`,
            { action, error: "unknown_action" },
          );
      }
    },
  };
}
