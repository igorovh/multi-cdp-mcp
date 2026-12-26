import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { applyLogins, saveLogins } from "./logins.ts";

const root = join(tmpdir(), "multi-cdp-mcp-login-tests", String(process.pid));
const store = join(root, "logins");
const cookieFile = (profile: string) => join(root, profile, "Default", "Network", "Cookies");

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function profileWith(
  name: string,
  cookies: Array<[host: string, value: string]>,
  options: { key?: string; extraColumn?: boolean } = {},
): Promise<string> {
  await mkdir(dirname(cookieFile(name)), { recursive: true });
  const database = new Database(cookieFile(name));
  const extra = options.extraColumn ? ", source TEXT DEFAULT ''" : "";
  database.run(`CREATE TABLE cookies (host_key TEXT, name TEXT, encrypted_value TEXT${extra})`);
  for (const [host, value] of cookies) {
    database.run("INSERT INTO cookies (host_key, name, encrypted_value) VALUES (?, 'sid', ?)", [host, value]);
  }
  database.close();
  const state = { os_crypt: { encrypted_key: options.key ?? "key-1" }, other: name };
  await writeFile(join(root, name, "Local State"), JSON.stringify(state));
  return join(root, name);
}

function cookiesIn(path: string): Record<string, string> {
  const database = new Database(path, { readonly: true });
  const rows = database.query("SELECT host_key, encrypted_value FROM cookies").all() as Array<{
    host_key: string;
    encrypted_value: string;
  }>;
  database.close();
  return Object.fromEntries(rows.map((row) => [row.host_key, row.encrypted_value]));
}

describe("saved logins", () => {
  test("carry only the requested domains and their key into a new profile", async () => {
    const source = await profileWith("source", [
      [".shop.test", "a"],
      ["www.shop.test", "b"],
      [".notshop.test", "c"],
      [".bank.test", "d"],
    ]);
    expect(await saveLogins(source, store, ["Shop.test"])).toEqual({ "shop.test": 2 });

    const target = await profileWith("target", [[".template.test", "old"]], { key: "template-key" });
    expect(await applyLogins(store, target)).toEqual(["shop.test"]);
    expect(cookiesIn(cookieFile("target"))).toEqual({ ".shop.test": "a", "www.shop.test": "b" });
    expect(JSON.parse(await readFile(join(target, "Local State"), "utf8"))).toEqual({
      os_crypt: { encrypted_key: "key-1" },
      other: "target",
    });
  });

  test("saving one site again keeps the others", async () => {
    await saveLogins(await profileWith("first", [[".a.test", "1"], [".b.test", "1"]]), store, ["a.test", "b.test"]);
    await saveLogins(await profileWith("second", [[".a.test", "2"], [".b.test", "2"]]), store, ["b.test"]);
    expect(cookiesIn(join(store, "Cookies"))).toEqual({ ".a.test": "1", ".b.test": "2" });
  });

  test("a rejected save leaves the stored logins untouched", async () => {
    await saveLogins(await profileWith("good", [[".a.test", "1"]]), store, ["a.test"]);
    const otherKey = await profileWith("other-key", [[".a.test", "2"]], { key: "key-2" });
    const otherFormat = await profileWith("other-format", [[".b.test", "2"]], { extraColumn: true });
    const signedOut = await profileWith("signed-out", [[".b.test", "2"]]);

    await expect(saveLogins(otherKey, store, ["a.test"])).rejects.toThrow(/another key/);
    await expect(saveLogins(otherFormat, store, ["b.test"])).rejects.toThrow(/cookie format/);
    await expect(saveLogins(signedOut, store, ["a.test"])).rejects.toThrow(/No cookies for a\.test/);
    expect(cookiesIn(join(store, "Cookies"))).toEqual({ ".a.test": "1" });
  });

  test("rejects values that are not domains", async () => {
    const source = await profileWith("source", [[".a.test", "1"]]);
    await expect(saveLogins(source, store, ["a.test' OR 1=1 --"])).rejects.toThrow(/not a domain/);
    await expect(saveLogins(source, store, [])).rejects.toThrow(/at least one domain/);
  });

  test("nothing saved leaves a new profile alone", async () => {
    const target = await profileWith("target", [[".template.test", "old"]]);
    expect(await applyLogins(store, target)).toEqual([]);
    expect(cookiesIn(cookieFile("target"))).toEqual({ ".template.test": "old" });
  });
});
