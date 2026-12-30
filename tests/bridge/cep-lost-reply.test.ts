import { readFileSync } from "node:fs";
import { createContext, runInContext, runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendCommand } from "../../src/bridge/file-bridge.js";
import { buildScript, getHelpersSource } from "../../src/bridge/script-builder.js";
import { cleanupTempDirs, makePrivateBridgeTempDir } from "../helpers/temp-dir.js";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ID = "0f0f0f0f-1111-4222-8333-444444444444";
const panels = ["cep-plugin", "after-effects-cep-plugin"].map((name) => {
  const source = readFileSync(new URL(`../../${name}/main.js`, import.meta.url), "utf8");
  const start = source.indexOf("var REPLY_CHECK_MS"), end = source.indexOf("checkAfter(REPLY_CHECK_MS);\n", source.indexOf("cs.evalScript(script, finish);"));
  return { name, code: source.slice(start, source.indexOf("}", end) + 1) };
});
const saved = (value: string, id = ID) => `$.global.__mcpReply={id:"${id}",done:false};$.global.__mcpReply.value=(function(){return ${JSON.stringify(value)};})();$.global.__mcpReply.done=true;$.global.__mcpReply.value;`;

/** A host that answers in order, like Premiere; drop(n) decides which replies never arrive. */
function run(code: string, script: string, options: { drop?: (call: number) => boolean; busyMs?: number; id?: string } = {}) {
  const host = createContext({ $: { global: {} } });
  const replies: string[] = [];
  let calls = 0, freeAt = 0;
  const cs = { evalScript(text: string, callback: (result: string) => void) {
    const call = calls++;
    freeAt = Math.max(freeAt, Date.now()) + (call === 0 ? options.busyMs ?? 0 : 0);
    setTimeout(() => {
      let result: string;
      try { result = String(runInContext(text, host)); } catch { result = "EvalScript error."; }
      if (!options.drop?.(call)) callback(result);
    }, freeAt - Date.now());
  } };
  runInNewContext(`${code}\nexecuteScript(script, done, id);`, { cs, script, id: "id" in options ? options.id : ID, done: (reply: string) => replies.push(reply), setTimeout, clearTimeout });
  return { replies, calls: () => calls };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); cleanupTempDirs(); });

describe.each(panels)("$name lost reply", ({ code }) => {
  it("delivers a normal reply once and asks nothing more", () => {
    const panel = run(code, saved("fine"));
    vi.advanceTimersByTime(120_000);
    expect(panel.replies).toEqual(["fine"]);
    expect(panel.calls()).toBe(1);
  });
  it("delivers the saved result when the reply never arrives", () => {
    const panel = run(code, saved("exported"), { drop: (call) => call === 0 });
    vi.advanceTimersByTime(6_900);
    expect(panel.replies).toEqual([]);
    vi.advanceTimersByTime(200);
    expect(panel.replies).toEqual(["exported"]);
    vi.advanceTimersByTime(120_000);
    expect(panel.replies).toHaveLength(1);
  });
  it("asks again when the check's own reply is lost", () => {
    const panel = run(code, saved("exported"), { drop: (call) => call < 2 });
    vi.advanceTimersByTime(38_000);
    expect(panel.replies).toEqual(["exported"]);
  });
  it("waits for a long script and delivers its own reply", () => {
    const panel = run(code, saved("slow"), { busyMs: 600_000 });
    vi.advanceTimersByTime(599_000);
    expect(panel.replies).toEqual([]);
    vi.advanceTimersByTime(60_000);
    expect(panel.replies).toEqual(["slow"]);
  });
  it.each([
    ["a script still running", `$.global.__mcpReply={id:"${ID}",done:false};`],
    ["a script that failed", `$.global.__mcpReply={id:"${ID}",done:false};throw new Error("host");`],
    ["another command's result", saved("other", "another")],
    ["a script that saves nothing", `"raw"`],
  ])("never reports %s as finished", (_name, script) => {
    const panel = run(code, script, { drop: (call) => call === 0 });
    vi.advanceTimersByTime(600_000);
    expect(panel.replies).toEqual([]);
  });
  it.each([[undefined], ['x"+evil()+"']])("asks nothing for an unusable command id %s", (id) => {
    const panel = run(code, saved("x"), { drop: () => true, id });
    vi.advanceTimersByTime(120_000);
    expect(panel.calls()).toBe(1);
  });
});

describe("saved reply in the command file", () => {
  async function sent(script: string) {
    vi.useRealTimers();
    // Windows refuses a bridge folder the connector did not create, and checks it slowly.
    const tempDir = makePrivateBridgeTempDir("lost-reply-");
    const pending = sendCommand(script, { tempDir, timeoutMs: 20_000 });
    let file = "";
    await vi.waitFor(() => { file = readdirSync(tempDir).find((name) => /^cmd_.*\.jsx$/.test(name)) ?? ""; expect(file).not.toBe(""); }, { timeout: 15_000 });
    const id = file.slice(4, -4), text = readFileSync(join(tempDir, file), "utf8");
    writeFileSync(join(tempDir, `res_${id}.json`), '{"success":true}');
    await pending;
    expect(existsSync(join(tempDir, file))).toBe(false);
    return { id, body: text.slice(text.indexOf("\n") + 1) };
  }
  it("keeps the result under the command's own id and still returns it", async () => {
    const { id, body } = await sent(buildScript(`return __result({ name: "a" });`));
    const host = createContext({ $: { global: {}, os: "mac" }, app: {} });
    runInContext(getHelpersSource(), host);
    const reply = runInContext(body, host);
    expect(JSON.parse(reply)).toMatchObject({ success: true, data: { name: "a" } });
    expect(runInContext("$.global.__mcpReply", host)).toMatchObject({ id, done: true, value: reply });
  }, 30_000);
  it("leaves other script shapes unchanged", async () => {
    expect((await sent("var a = 1; a;")).body).toBe("var a = 1; a;");
  }, 30_000);
});
