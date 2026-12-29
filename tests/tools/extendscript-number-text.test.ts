import { runInNewContext } from "node:vm";
import { parse } from "acorn";
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../src/bridge/file-bridge.js", () => ({ sendCommand: vi.fn(), sendRawCommand: vi.fn() }));
import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { getSourceMonitorTools } from "../../src/tools/source-monitor.js";
import { getTrackTargetingTools } from "../../src/tools/track-targeting.js";

const T = 254016000000;
const helpers = getHelpersSource();

// parseFloat reads a number through its text and ignores an exponent. Live
// 26.5.2 did this for fractional numbers from 1e14. Whole numbers from 1e15 are
// modelled too, because __tickDigits records that text form on 26.5.3.
function hostText(value: unknown) {
  if (typeof value !== "number") return String(value);
  const size = Math.abs(value);
  return size >= 1e15 || (size >= 1e14 && !Number.isInteger(value)) ? value.toExponential(14) : String(value);
}
const hostGlobals = { parseFloat: (value: unknown) => Number.parseFloat(hostText(value).split("e")[0]) };

function evaluate(expression: string, globals: Record<string, unknown> = {}) {
  parse(helpers, { ecmaVersion: 3, allowReserved: "never" });
  return runInNewContext(`${helpers}\n${expression}`, { ...hostGlobals, ...globals });
}

beforeEach(() => { vi.mocked(sendCommand).mockReset(); });

describe("large tick numbers in ExtendScript", () => {
  it("models the host text form", () => {
    expect(hostGlobals.parseFloat(20000 * T / 23.976023976024)).toBeLessThan(10);
    expect(hostGlobals.parseFloat(4000 * T)).toBeLessThan(10);
    expect(hostGlobals.parseFloat(String(4000 * T))).toBe(4000 * T);
  });

  it.each([
    ["a fractional number", 834.1666 * T + 0.25],
    ["a whole number after 1:05:37", 4000 * T],
    ["digits", String(4000 * T)],
    ["text with an exponent", (4000 * T).toExponential(14)],
  ])("reads %s as the same time", (_name, ticks) => {
    expect(evaluate("__ticksToSeconds(value)", { value: ticks })).toBeCloseTo(Number(ticks) / T, 6);
  });

  it("keeps a missing time unreadable and a tiny time tiny", () => {
    for (const value of [null, undefined, "", "none"]) expect(evaluate("__ticksToSeconds(value)", { value })).toBeNaN();
    expect(evaluate("__secondsToTicks('2.5e-7')")).toBe(63504);
  });

  it("keeps timecode, frame snapping and mark seconds after one hour", () => {
    const frame = T / 25;
    expect(evaluate(`__ticksToTimecode(${4000 * T}, 25)`)).toBe("01:06:40:00");
    expect(evaluate(`__snapSequenceTicks({ timebase: "${frame}" }, ${4000 * T + 3})`)).toBe(4000 * T);
    expect(evaluate(`__biasedMarkSeconds(${4000 * T}, ${frame})`)).toBeCloseTo(4000.01, 6);
    expect(evaluate(`__restoreSecondsFromTicks(${4000 * T}, ${frame})`)).toBeCloseTo(4000.01, 6);
  });
});

describe("in and out marks on long clips", () => {
  function host(fps: number, frameTicks: number) {
    let inside = 0, outside = Math.round(200000 * frameTicks);
    const floor = (seconds: number) => Math.round(Math.floor(seconds * T / frameTicks - 1e-7) * frameTicks);
    const item = {
      nodeId: "long", name: "Long clip", getFootageInterpretation: () => ({ frameRate: fps }), getProjectMetadata: () => "",
      getInPoint: () => ({ ticks: String(inside), seconds: inside / T }),
      getOutPoint: () => ({ ticks: String(outside), seconds: outside / T }),
      setInPoint: (seconds: number) => { inside = floor(seconds); },
      setOutPoint: (seconds: number) => { outside = floor(seconds); },
    };
    const children = { numItems: 1, 0: item };
    const app = { project: { rootItem: { children }, activeSequence: null }, sourceMonitor: { getProjectItem: () => item } };
    class Time { ticks = "0"; get seconds() { return Number(this.ticks) / T; } set seconds(value: number) { this.ticks = String(Math.round(value * T)); } }
    vi.mocked(sendCommand).mockImplementation(async (script) => {
      const reply = runInNewContext(`${helpers}\n${script}`, { ...hostGlobals, app, Time });
      return JSON.parse(String(reply));
    });
    return { marks: () => [inside, outside] };
  }

  // The rates as Premiere 26.5.2 reports them.
  it.each([
    ["set_item_in_out", 23.976023976024, 24000 / 1001, 20000],
    ["set_source_in_out", 23.976023976024, 24000 / 1001, 20000],
    ["set_item_in_out", 29.97002997003, 30000 / 1001, 60000],
    ["set_source_in_out", 29.97002997003, 30000 / 1001, 60000],
    ["set_item_in_out", 25, 25, 100000],
    ["set_source_in_out", 25, 25, 100000],
  ])("%s at %f fps lands on the requested frame", async (tool, reported, rate, frame) => {
    const frameTicks = T / rate, { marks } = host(reported, frameTicks);
    const times = { in_seconds: frame / rate, out_seconds: (frame + 100) / rate };
    const result = tool === "set_item_in_out"
      ? await getTrackTargetingTools({} as never).set_item_in_out.handler({ item_id: "long", ...times })
      : await getSourceMonitorTools({} as never).set_source_in_out.handler(times);
    expect(result, JSON.stringify(result)).toMatchObject({ success: true, data: { verified: true } });
    expect(marks()).toEqual([Math.round(frame * frameTicks), Math.round((frame + 100) * frameTicks)]);
  });
});
