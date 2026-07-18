/**
 * Schema and model-facing description for the Browser agent tool backed by the
 * Browser Use CLI 3.0 (cloud browsers only).
 *
 * Kept separate from browser-use-tool.ts so plugin registration can advertise
 * the tool without loading the execution runtime (child_process, cloud API).
 */
import { stringEnum } from "openclaw/plugin-sdk/channel-actions";
import { Type } from "typebox";

export const BROWSER_USE_TOOL_ACTIONS = [
  "status",
  "start",
  "stop",
  "open",
  "screenshot",
  "exec",
] as const;

export type BrowserUseToolAction = (typeof BROWSER_USE_TOOL_ACTIONS)[number];

export const BrowserUseToolSchema = Type.Object({
  action: stringEnum(BROWSER_USE_TOOL_ACTIONS, {
    description:
      "status | start | stop | open | screenshot | exec. exec is the primary action; open/screenshot are shortcuts.",
  }),
  code: Type.Optional(
    Type.String({
      description:
        "action=exec: Python snippet run via the Browser Use CLI with pre-imported helpers. print(...) whatever you need returned.",
    }),
  ),
  url: Type.Optional(Type.String({ description: "action=open: URL to open in a new tab." })),
  fullPage: Type.Optional(
    Type.Boolean({
      description: "action=screenshot: capture the full page instead of the viewport.",
    }),
  ),
  timeoutSeconds: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 900,
      description: "Max seconds for this call (default 120).",
    }),
  ),
});

/** Model-facing tool description teaching the CLI 3.0 helper surface. */
export function describeBrowserUseTool(): string {
  return [
    "Cloud browser automation via the Browser Use CLI. Each agent session gets its own isolated Browser Use cloud browser (managed Chrome, clean IP, stealth); no local browser is ever touched.",
    "Actions: status (auth + session browser info) · start (provision this session's cloud browser; auto-runs on first use; returns a liveUrl the user can watch) · open (new tab at url, returns page info) · screenshot (returns the current page as an image) · exec (run Python against the browser — the primary action) · stop (stop the cloud browser; billing ends — always stop when the task is done).",
    'exec helpers (pre-imported): new_tab(url) for the FIRST navigation, then goto_url(url); wait_for_load() after every navigation; page_info(); capture_screenshot(path); click_at_xy(x, y); fill_input("css", "text"); type_text("text"); press_key("Enter"); scroll(x, y, dy=-300); js("expression") returns the value; wait_for_element("css"); wait_for_network_idle(); list_tabs(); switch_tab(target); ensure_real_tab(); upload_file("css", path); http_get(url); cdp("Domain.method", ...) as the raw escape hatch.',
    "Workflow: screenshot first to see the page, act, screenshot again to verify. Coordinate clicks pass through iframes/shadow DOM. The browser persists across calls within the session. Cloud browsers auto-expire after 60 minutes if not stopped.",
  ].join("\n");
}
