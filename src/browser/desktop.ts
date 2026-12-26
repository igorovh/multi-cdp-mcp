import { dlopen, ptr, type Pointer } from "bun:ffi";

const DESKTOP_NAME = "multi-cdp-mcp";
const GENERIC_ALL = 0x10000000;
/** DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP */
const DETACHED = 0x0208;
/** sizeof(STARTUPINFOW) and offsetof(lpDesktop) on 64-bit Windows. */
const STARTUP_INFO_SIZE = 104;
const STARTUP_INFO_DESKTOP = 16;

/** Only Windows can run a full browser whose windows never reach the user. */
export const canHideWindows = process.platform === "win32";

function openLibraries() {
  const user32 = dlopen("user32.dll", {
    CreateDesktopW: { args: ["ptr", "ptr", "ptr", "u32", "u32", "ptr"], returns: "ptr" },
  }).symbols;
  const kernel32 = dlopen("kernel32.dll", {
    CloseHandle: { args: ["u64"], returns: "i32" },
    CreateProcessW: {
      args: ["ptr", "ptr", "ptr", "ptr", "i32", "u32", "ptr", "ptr", "ptr", "ptr"],
      returns: "i32",
    },
    GetLastError: { args: [], returns: "u32" },
  }).symbols;
  return { user32, kernel32 };
}

let libraries: ReturnType<typeof openLibraries> | null = null;
/** Kept open on purpose: Windows removes the desktop once nothing refers to it. */
let desktop: Pointer | bigint | null = null;

const wide = (text: string): Buffer => Buffer.from(`${text}\0`, "utf16le");

/** Quotes one argument the way CommandLineToArgvW parses it. */
export function quoteArgument(argument: string): string {
  if (argument !== "" && !/[\s"]/.test(argument)) return argument;
  return `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/**
 * Starts a process on its own Windows desktop. Its windows, popups and fullscreen pages render
 * normally there, but cannot appear on the user's desktop or take focus from it.
 */
export function spawnOnHiddenDesktop(executable: string, args: string[]): number {
  const { user32, kernel32 } = (libraries ??= openLibraries());
  const desktopName = wide(DESKTOP_NAME);
  desktop ||= user32.CreateDesktopW(ptr(desktopName), null, null, 0, GENERIC_ALL, null);
  if (!desktop) throw new Error(`Cannot create a hidden desktop (Windows error ${kernel32.GetLastError()}).`);

  const commandLine = wide([executable, ...args].map(quoteArgument).join(" "));
  const startupInfo = new DataView(new ArrayBuffer(STARTUP_INFO_SIZE));
  startupInfo.setUint32(0, STARTUP_INFO_SIZE, true);
  startupInfo.setBigUint64(STARTUP_INFO_DESKTOP, BigInt(ptr(desktopName)), true);
  const processInfo = new DataView(new ArrayBuffer(24));

  const started = kernel32.CreateProcessW(
    null,
    ptr(commandLine),
    null,
    null,
    0,
    DETACHED,
    null,
    null,
    ptr(startupInfo),
    ptr(processInfo),
  );
  if (!started) throw new Error(`Failed to start ${executable} (Windows error ${kernel32.GetLastError()}).`);
  kernel32.CloseHandle(processInfo.getBigUint64(0, true));
  kernel32.CloseHandle(processInfo.getBigUint64(8, true));
  return processInfo.getUint32(16, true);
}
