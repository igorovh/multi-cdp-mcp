import { describe, expect, test } from "bun:test";
import type { ProxyConfig } from "../config.ts";
import type { EnvironmentManager } from "../environment/manager.ts";
import { PageTools, parseEvaluateResult, wrapWithTimeout } from "./page-tools.ts";
import { exposeDownstreamTools } from "./tools.ts";

function pageTools(windowState = "normal") {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const manager = {
    callBackend: async (_route: unknown, name: string, args: Record<string, unknown>) => {
      calls.push({ name, args: { ...args } });
      const text = name === "evaluate_script" ? '```json\n{"token":"t","point":null}\n```' : "ok";
      return { content: [{ type: "text", text }] };
    },
    withEnvironment: async (_route: unknown, fn: (environment: unknown, running: unknown) => unknown) =>
      fn({}, { input: { sessionForToken: async () => "session", windowState: async () => windowState } }),
  } as unknown as EnvironmentManager;
  const config = { limits: { toolTimeoutMs: 120_000, navigationTimeoutMs: 30_000 } } as ProxyConfig;
  const tools = new PageTools(manager, config);
  const call = (name: string, args: Record<string, unknown>) => tools.call({ sessionId: "s" }, name, args);
  return { calls, call, names: () => calls.map((entry) => entry.name) };
}

describe("window focus", () => {
  test("new_page opens in the background unless bringToFront is set", async () => {
    const quiet = pageTools();
    await quiet.call("new_page", { url: "https://example.com" });
    expect(quiet.calls[0]!.args).toMatchObject({ background: true });

    const shown = pageTools();
    await shown.call("new_page", { url: "https://example.com", bringToFront: true });
    expect(shown.calls[0]!.args.background).toBe(false);
    expect(shown.calls[0]!.args).not.toHaveProperty("bringToFront");
  });

  test("navigate_page focuses the page only when asked", async () => {
    const quiet = pageTools();
    await quiet.call("navigate_page", { pageId: 1, url: "https://example.com" });
    expect(quiet.names()).toEqual(["navigate_page"]);

    const shown = pageTools();
    await shown.call("navigate_page", { pageId: 1, url: "https://example.com", bringToFront: true });
    expect(shown.calls[1]).toEqual({ name: "select_page", args: { pageId: 1, bringToFront: true } });
  });

  test("resize_page refuses to restore a minimized window without bringToFront", async () => {
    const quiet = pageTools("minimized");
    const result = await quiet.call("resize_page", { pageId: 1, width: 800, height: 600 });
    expect(result.isError).toBe(true);
    expect(quiet.names()).not.toContain("resize_page");

    const shown = pageTools("minimized");
    await shown.call("resize_page", { pageId: 1, width: 800, height: 600, bringToFront: true });
    expect(shown.names()).toContain("resize_page");
  });

  test("resize_page resizes a normal window without focusing it", async () => {
    const tools = pageTools("normal");
    await tools.call("resize_page", { pageId: 1, width: 800, height: 600 });
    expect(tools.names()).toEqual(["evaluate_script", "resize_page"]);
  });
});

// biome-ignore lint: the wrapper is evaluated exactly as the page would.
const compile = (source: string) => (0, eval)(`(${source})`) as (...args: unknown[]) => Promise<unknown>;

describe("evaluate_script timeout wrapper", () => {
  test("passes arguments and results through", async () => {
    const wrapped = compile(wrapWithTimeout("(a, b) => a + b // trailing comment", 1_000));
    expect(await wrapped(2, 3)).toBe(5);
  });

  test("rejects with a visibility hint when the limit is exceeded", async () => {
    const wrapped = compile(wrapWithTimeout("() => new Promise(() => {})", 20));
    await expect(wrapped()).rejects.toThrow(/timed out after 20 ms.*bringToFront/);
  });
});

describe("evaluate_script result parsing", () => {
  test("extracts the fenced JSON payload", () => {
    const result = {
      content: [{ type: "text" as const, text: 'Script ran on page and returned:\n```json\n{"token":"t"}\n```' }],
    };
    expect(parseEvaluateResult<{ token: string }>(result)).toEqual({ token: "t" });
  });

  test("throws the tool error text", () => {
    expect(() =>
      parseEvaluateResult({ content: [{ type: "text", text: "boom" }], isError: true }),
    ).toThrow("boom");
  });
});

describe("downstream tool exposure", () => {
  const click = {
    name: "click",
    description: "Clicks on the provided element. Second sentence with details.",
    inputSchema: {
      type: "object" as const,
      $schema: "http://json-schema.org/draft-07/schema#",
      properties: { pageId: { type: "number" }, uid: { type: "string", description: "The uid. More." } },
      required: ["pageId", "uid"],
    },
  };

  test("click accepts selector or coordinates instead of a required uid", () => {
    const [tool] = exposeDownstreamTools([click]);
    expect(tool!.inputSchema.required).toEqual(["pageId"]);
    expect(Object.keys(tool!.inputSchema.properties!)).toEqual(
      expect.arrayContaining(["selector", "x", "y", "bringToFront", "environmentId", "callerId"]),
    );
  });

  test("compact mode keeps first sentences and drops $schema", () => {
    const [tool] = exposeDownstreamTools([click], { compact: true });
    expect(tool!.description).toBe("Clicks on the provided element.");
    expect(JSON.stringify(tool)).not.toContain("$schema");
  });
});
