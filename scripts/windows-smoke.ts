/** Windows only: unseen browsers never reach the user's desktop, and saved logins reach new environments. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { dlopen, ptr, type Pointer } from "bun:ffi";
import { CdpClient } from "../src/browser/cdp.ts";
import { prepareRun } from "./harness.ts";

if (process.platform !== "win32") {
  console.error("- skipped: a full browser can be hidden only on Windows");
  process.exit(0);
}

const user32 = dlopen("user32.dll", {
  FindWindowExW: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "ptr" },
  GetForegroundWindow: { args: [], returns: "ptr" },
  GetWindowThreadProcessId: { args: ["ptr", "ptr"], returns: "u32" },
  IsWindowVisible: { args: ["ptr"], returns: "i32" },
}).symbols;
const windowClass = Buffer.from("Chrome_WidgetWin_1\0", "utf16le");

function pidOf(window: Pointer | null): number {
  const pid = new Uint32Array(1);
  user32.GetWindowThreadProcessId(window, ptr(pid));
  return pid[0]!;
}

/** Counts the browser's windows on the user's desktop. */
function windowsOf(pid: number): number {
  let count = 0;
  let window: Pointer | null = null;
  while ((window = user32.FindWindowExW(null, window, ptr(windowClass), null) as Pointer | null)) {
    if (pidOf(window) === pid && user32.IsWindowVisible(window)) count += 1;
  }
  return count;
}

const site = Bun.serve({
  port: 0,
  fetch: (request) =>
    new Response(`<title>${request.headers.get("cookie") ?? "signed out"}</title>`, {
      headers: {
        "content-type": "text/html",
        ...(new URL(request.url).pathname === "/login" ? { "set-cookie": "sid=smoke; Max-Age=86400" } : {}),
      },
    }),
});
const origin = `http://localhost:${site.port}`;

// The spaces validate command-line quoting.
const run = await prepareRun("multi cdp mcp windows", { start: 9620, end: 9630 });
const transport = run.transport();
const client = new Client({ name: "multi-cdp-mcp-windows", version: "0.1.0" });

async function call(sessionID: string, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const result = (await client.callTool({ name, arguments: args, _meta: { sessionID } })) as CallToolResult;
  const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
  if (result.isError) throw new Error(`${name}: ${text}`);
  return text;
}

async function evaluate<T>(session: string, fn: string, pageId = 1): Promise<T> {
  const text = await call(session, "evaluate_script", { pageId, function: fn, bringToFront: true });
  return JSON.parse(/```json\s*\n([\s\S]*?)\n```/.exec(text)![1]!) as T;
}

async function record(id: string): Promise<{ browserPid: number; port: number }> {
  const registry = await Bun.file(`${run.root}/environments.json`).json();
  return registry.environments.find((entry: { id: string }) => entry.id === id);
}

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Failed: ${message}`);
  console.error(`+ ${message}`);
}

const FPS = `async () => {
  let frames = 0;
  const count = () => { frames += 1; requestAnimationFrame(count); };
  requestAnimationFrame(count);
  await new Promise((resolve) => setTimeout(resolve, 2000));
  return frames / 2;
}`;

let watched = 0;
let seen = 0;
let focused = 0;
const watcher = setInterval(() => {
  if (watched === 0) return;
  seen += windowsOf(watched);
  if (pidOf(user32.GetForegroundWindow() as Pointer | null) === watched) focused += 1;
}, 5);

try {
  await client.connect(transport);
  const created = await call("a", "cdp_environment_create", { name: "windows-a", headless: false });
  assert(created.includes('"window": "hidden"'), "headless: false starts a hidden full browser");
  watched = (await record("windows-a")).browserPid;

  await call("a", "navigate_page", { pageId: 1, type: "url", url: `${origin}/login` });
  const fps = await evaluate<number>("a", FPS);
  assert(fps > 20, `a hidden page renders (${fps} fps)`);
  assert(!(await evaluate<string>("a", "() => navigator.userAgent")).includes("Headless"), "it is not headless");

  const screenshot = (await client.callTool({
    name: "take_screenshot",
    arguments: { pageId: 1 },
    _meta: { sessionID: "a" },
  })) as CallToolResult;
  assert(screenshot.content.some((item) => item.type === "image"), "screenshots work while hidden");

  // Popups and fullscreen are placed on the real monitor when the browser shares the user's desktop.
  await evaluate("a", "() => { window.open('/popup', 'p', 'width=400,height=400'); return true; }");
  await evaluate("a", "() => document.documentElement.requestFullscreen().then(() => true, () => false)");
  assert(await evaluate<boolean>("a", "() => !!document.fullscreenElement"), "fullscreen works while hidden");
  const fronted = await call("a", "select_page", { pageId: 1, bringToFront: true });
  assert(fronted.includes("the user cannot see this browser"), "bringToFront says that the user sees nothing");
  assert(seen === 0 && focused === 0, "popup, fullscreen and bringToFront never reached the user's desktop");
  watched = 0;

  const shown = await call("a", "cdp_environment_select", { environmentId: "windows-a", visible: true });
  const visible = await record("windows-a");
  await Bun.sleep(1000);
  assert(shown.includes('"window": "visible"') && windowsOf(visible.browserPid) > 0, "visible: true shows it");
  const reopened = (await call("a", "list_pages")).split("\n").filter((line) => line.includes("/login"));
  assert(reopened.length === 1, "its pages were reopened once");

  const version = (await (await fetch(`http://127.0.0.1:${visible.port}/json/version`)).json()) as {
    webSocketDebuggerUrl: string;
  };
  const outside = await CdpClient.connect(version.webSocketDebuggerUrl);
  await outside.send("Browser.close").catch(() => {});
  await Bun.sleep(2000);
  await call("a", "list_pages");
  const list = await call("a", "cdp_environment_list");
  assert(list.includes('"window": "hidden"'), "after the user closes the window the next call starts hidden");

  await call("a", "cdp_login_save", { domains: ["localhost"] });
  await call("b", "cdp_environment_create", { name: "windows-b" });
  await call("b", "navigate_page", { pageId: 1, type: "url", url: origin });
  assert((await evaluate<string>("b", "() => document.title")) === "sid=smoke", "a new environment is signed in");
  await call("c", "cdp_environment_create", { name: "windows-c", fresh: true });
  await call("c", "navigate_page", { pageId: 1, type: "url", url: origin });
  assert((await evaluate<string>("c", "() => document.title")) === "signed out", "fresh: true stays signed out");
  for (const id of ["windows-b", "windows-c"]) await call("b", "cdp_environment_stop", { environmentId: id });
} finally {
  clearInterval(watcher);
  await client.close().catch(() => {});
  await transport.close().catch(() => {});
  await site.stop(true);
}

console.error("+ unseen browsers and saved logins passed");
