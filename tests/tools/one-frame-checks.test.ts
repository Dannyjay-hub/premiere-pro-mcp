import { runInNewContext } from "node:vm";
import { parse } from "acorn";
import { describe, expect, it, vi } from "vitest";
vi.mock("../../src/bridge/file-bridge.js", () => ({ sendCommand: vi.fn(), sendRawCommand: vi.fn() }));
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { MOGRT_DURATION_HELPER } from "../../src/tools/text.js";

const T = 254016000000;
const run = (code: string, globals: Record<string, unknown>) => {
  const script = `${getHelpersSource()}\n${MOGRT_DURATION_HELPER}\n${code}`;
  parse(script, { ecmaVersion: 3, allowReserved: "never" });
  return runInNewContext(script, globals);
};

describe("title and MOGRT length", () => {
  function setLength(seconds: number, { fps = 25, current = 5, ignoreWrites = false, start = 0 } = {}) {
    let end = Math.round((start + current) * T);
    const writes: number[] = [];
    const clip = { start: { ticks: String(Math.round(start * T)) }, get end() { return { ticks: String(end) }; },
      set end(value: { ticks: string }) { writes.push(Number(value.ticks)); if (!ignoreWrites) end = Number(value.ticks); } };
    const app = { project: { activeSequence: { timebase: String(T / fps), videoTracks: { 0: { clips: { numItems: 1, 0: clip } } } } } };
    const check = run(`__mogrtSetDuration(clip, 0, ${seconds})`, { clip, app, Time: class { ticks = "0"; } });
    return { check, writes, frames: Math.round((end - start * T) / (T / fps)) };
  }

  it.each([[5.04, 126], [4.96, 124]])("sets %s s when the template is one frame away", (seconds, frames) => {
    const result = setLength(seconds);
    expect(result.check.status).toBe("verified");
    expect(result.frames).toBe(frames);
  });

  it("does not verify a length that stays one frame off", () => {
    expect(setLength(5.04, { ignoreWrites: true }).check).toMatchObject({ status: "mismatch", actualSeconds: 5 });
  });

  it("leaves a matching length alone and uses the nearest frame between frames", () => {
    expect(setLength(5).writes).toEqual([]);
    expect(setLength(3.33, { start: 2 })).toMatchObject({ check: { status: "verified" }, frames: 83 });
  });
});

describe("finding a stored keyframe by time", () => {
  const find = (fps: number, keys: number[], frame: number) => run("__findKeyNear(prop, time)", {
    app: { project: { activeSequence: { timebase: String(T / fps) } } },
    prop: { getKeys: () => keys.map(key => ({ ticks: String(Math.round(key * T / fps)) })) },
    time: { ticks: String(Math.round(frame * T / fps)) },
  });

  it("does not take the neighbouring keyframe at 120 fps", () => {
    expect(find(120, [99, 101], 100)).toBeNull();
    expect(Number(find(120, [99, 100, 101], 100).ticks)).toBe(100 * T / 120);
  });

  it("still accepts a rounded time at 25 fps", () => {
    expect(Number(find(25, [100], 100.2).ticks)).toBe(100 * T / 25);
    expect(find(25, [100], 101)).toBeNull();
  });
});
