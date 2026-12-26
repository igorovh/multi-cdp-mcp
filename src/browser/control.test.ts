import { expect, test } from "bun:test";
import type { CdpClient } from "./cdp.ts";
import { repairUnpackedExtensions } from "./control.ts";

/** Behaves like Edge: turning developer mode on enables every unpacked extension. */
function edgeWith(extensions: Record<string, boolean>): CdpClient {
  const chrome = {
    developerPrivate: {
      updateProfileConfiguration: async (options: { inDeveloperMode: boolean }) => {
        if (options.inDeveloperMode) for (const id of Object.keys(extensions)) extensions[id] = true;
      },
    },
    management: {
      getAll: async () => Object.entries(extensions).map(([id, enabled]) => ({ id, enabled })),
      setEnabled: async (id: string, enabled: boolean) => {
        extensions[id] = enabled;
      },
    },
  };
  return {
    send: async () => ({ targetId: "page" }),
    attach: async () => "session",
    evaluate: async (_session: string, expression: string) =>
      await new Function("chrome", `return (${expression});`)(chrome),
  } as unknown as CdpClient;
}

test("repair keeps extensions disabled that the caller disabled", async () => {
  const extensions = { control: false, wanted: false, unwanted: false };
  await repairUnpackedExtensions(edgeWith(extensions), "edge", {
    enabled: ["control", "wanted"],
    disabled: ["unwanted"],
  });
  expect(extensions).toEqual({ control: true, wanted: true, unwanted: false });
});
