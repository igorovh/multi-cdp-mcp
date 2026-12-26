import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withFileLock, writeFileAtomic } from "../fs/locked-file.ts";
import { PRIVATE_DIR } from "./manager.ts";

interface LoginStore {
  /** Domain to the ISO time it was last saved. */
  domains: Record<string, string>;
  /** Windows keeps the cookie encryption key in the profile, so it travels with the cookies. */
  osCrypt?: Record<string, unknown>;
}

const NETWORK_COOKIES = join("Default", "Network", "Cookies");
const LEGACY_COOKIES = join("Default", "Cookies");

async function exists(path: string): Promise<boolean> {
  return await stat(path).then(
    () => true,
    () => false,
  );
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function readStore(storeDir: string): Promise<LoginStore | null> {
  return (await readJson(join(storeDir, "logins.json"))) as LoginStore | null;
}

async function cookiesPath(profileDir: string): Promise<string | null> {
  for (const candidate of [NETWORK_COOKIES, LEGACY_COOKIES]) {
    const path = join(profileDir, candidate);
    if (await exists(path)) return path;
  }
  return null;
}

async function osCryptOf(profileDir: string): Promise<Record<string, unknown> | undefined> {
  const state = await readJson(join(profileDir, "Local State"));
  return state?.os_crypt as Record<string, unknown> | undefined;
}

export function normalizeDomains(domains: string[]): string[] {
  const result = domains.map((domain) => domain.trim().toLowerCase().replace(/^\./, ""));
  for (const domain of result) {
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(domain)) {
      throw new Error(`"${domain}" is not a domain; pass values such as "example.com".`);
    }
  }
  if (result.length === 0) throw new Error("Pass at least one domain, such as \"example.com\".");
  return [...new Set(result)];
}

/** SQL condition for a domain and its subdomains; inputs are limited by normalizeDomains. */
function hostFilter(domains: string[]): string {
  return domains.map((domain) => `host_key = '${domain}' OR host_key LIKE '%.${domain}'`).join(" OR ");
}

function columns(database: Database, schema: string): string {
  const rows = database.query(`PRAGMA ${schema}.table_info(cookies)`).all() as Array<{ name: string }>;
  return rows.map((row) => row.name).join(",");
}

/** Copies the cookies of `domains` from a stopped profile; other saved domains are kept. */
export async function saveLogins(
  profileDir: string,
  storeDir: string,
  requested: string[],
): Promise<Record<string, number>> {
  const domains = normalizeDomains(requested);
  const source = await cookiesPath(profileDir);
  if (!source) throw new Error("This environment has no cookies yet; sign in there first.");
  await mkdir(storeDir, { recursive: true, mode: PRIVATE_DIR });

  return await withFileLock(join(storeDir, ".lock"), async () => {
    const store = await readStore(storeDir);
    const osCrypt = await osCryptOf(profileDir);
    const startOver = `sign in to every site in one environment, delete ${storeDir} and save again.`;
    if (store && store.osCrypt?.encrypted_key !== osCrypt?.encrypted_key) {
      throw new Error(
        "This environment encrypts cookies with another key than the saved logins. Sign in inside an " +
          `environment created without fresh: true, or ${startOver}`,
      );
    }

    const target = join(storeDir, "Cookies");
    const temporary = `${target}.${randomUUID().slice(0, 8)}.tmp`;
    await copyFile(source, temporary);
    try {
      const counts: Record<string, number> = {};
      const database = new Database(temporary);
      try {
        for (const domain of domains) {
          const row = database.query(`SELECT count(*) AS n FROM cookies WHERE ${hostFilter([domain])}`).get();
          counts[domain] = (row as { n: number }).n;
          if (counts[domain] === 0) throw new Error(`No cookies for ${domain}; sign in there first.`);
        }
        database.run(`DELETE FROM cookies WHERE NOT (${hostFilter(domains)})`);
        if (await exists(target)) {
          database.run("ATTACH DATABASE ? AS saved", [target]);
          if (columns(database, "main") !== columns(database, "saved")) {
            throw new Error(`The browser changed its cookie format since the last save; ${startOver}`);
          }
          database.run(`INSERT INTO main.cookies SELECT * FROM saved.cookies WHERE NOT (${hostFilter(domains)})`);
          database.run("DETACH DATABASE saved");
        }
        // Deleted rows stay readable in free pages until the file is rebuilt.
        database.run("VACUUM");
      } finally {
        database.close();
      }
      await rename(temporary, target);
      const savedAt = new Date().toISOString();
      const next: LoginStore = {
        domains: { ...store?.domains, ...Object.fromEntries(domains.map((domain) => [domain, savedAt])) },
        ...(osCrypt ? { osCrypt } : {}),
      };
      await writeFileAtomic(join(storeDir, "logins.json"), JSON.stringify(next, null, 2));
      return counts;
    } finally {
      await rm(temporary, { force: true });
    }
  });
}

/** Seeds a new profile with the saved logins, replacing cookies copied from the template. */
export async function applyLogins(storeDir: string, profileDir: string): Promise<string[]> {
  if (!(await exists(join(storeDir, "logins.json")))) return [];
  return await withFileLock(join(storeDir, ".lock"), async () => {
    const store = await readStore(storeDir);
    const saved = join(storeDir, "Cookies");
    if (!store || !(await exists(saved))) return [];

    const fallback = process.platform === "win32" ? NETWORK_COOKIES : LEGACY_COOKIES;
    const target = (await cookiesPath(profileDir)) ?? join(profileDir, fallback);
    await mkdir(dirname(target), { recursive: true, mode: PRIVATE_DIR });
    await rm(`${target}-journal`, { force: true });
    await copyFile(saved, target);
    if (process.platform === "win32") {
      // Without this marker Chromium migrates cookies from the old location over these.
      await writeFile(join(dirname(target), "NetworkDataMigrated"), "", { flag: "a" });
    }

    if (store.osCrypt) {
      const statePath = join(profileDir, "Local State");
      const state = (await readJson(statePath)) ?? {};
      state.os_crypt = store.osCrypt;
      await writeFile(statePath, JSON.stringify(state), "utf8");
    }
    return Object.keys(store.domains);
  });
}
