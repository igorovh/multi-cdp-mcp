import { expect, test } from "bun:test";
import { quoteArgument } from "./desktop.ts";

test("arguments survive the Windows command line", () => {
  expect(quoteArgument("--no-first-run")).toBe("--no-first-run");
  expect(quoteArgument("")).toBe('""');
  expect(quoteArgument("--user-data-dir=C:\\my data\\env")).toBe('"--user-data-dir=C:\\my data\\env"');
  // A trailing backslash would otherwise escape the closing quote.
  expect(quoteArgument("C:\\my data\\")).toBe('"C:\\my data\\\\"');
  expect(quoteArgument('say \\"hi"')).toBe('"say \\\\\\"hi\\""');
});
