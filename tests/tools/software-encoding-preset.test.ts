import { existsSync, readFileSync } from "node:fs";
import { dirname, basename } from "node:path";
import { describe, expect, it } from "vitest";
import { softwareEncodingPresetText, writeSoftwareEncodingPreset } from "../../src/tools/software-encoding-preset.js";

const PERFORMANCE = "ADBEMPEGVideoEncodingPerformanceParam";
const param = (id: string, value: string, extra = "") => `<ExporterParam ObjectID="1" Version="1">${value}<ParamType>2</ParamType>${extra}<ParamIdentifier>${id}</ParamIdentifier></ExporterParam>`;
const preset = (performance = "<ParamValue>1</ParamValue>", selected = "<ParamValue>-1</ParamValue>", type = "1211250228", extra = "") =>
  `<PremiereData><ExporterFileType>${type}</ExporterFileType>${param("Before", "<ParamValue>7</ParamValue>")}${param(`${PERFORMANCE}UserSelected`, selected)}${param(PERFORMANCE, performance, extra)}${param("After", "<ParamValue>8</ParamValue>")}</PremiereData>`;

describe("software encoding preset", () => {
  it("sets both encoder values and leaves every other parameter alone", () => {
    expect(softwareEncodingPresetText(preset("<ParamValue>0</ParamValue>"))).toBe(preset("<ParamValue>1</ParamValue>", "<ParamValue>1</ParamValue>"));
  });
  it("is unchanged when software encoding is already selected", () => {
    const software = preset("<ParamValue>1</ParamValue>", "<ParamValue>1</ParamValue>");
    expect(softwareEncodingPresetText(software)).toBe(software);
  });
  it.each([
    ["HEVC", preset(undefined, undefined, "1212503619")],
    ["a disabled choice", preset(undefined, undefined, undefined, "<ParamIsDisabled>true</ParamIsDisabled>")],
    ["no stored value", preset("")],
    ["no encoder parameters", "<PremiereData><ExporterFileType>1211250228</ExporterFileType></PremiereData>"],
    ["an unclosed parameter", preset().replaceAll("</ExporterParam>", "")],
  ])("refuses %s", (_name, xml) => {
    expect(softwareEncodingPresetText(xml)).toBeNull();
    expect(() => writeSoftwareEncodingPreset(xml, "/presets/Mine.epr")).toThrow("Mine.epr does not");
  });
  it("writes a private copy under the same name and removes it", () => {
    const copy = writeSoftwareEncodingPreset(preset(), "/presets/It's mine.epr");
    expect(basename(copy.path)).toBe("It's mine.epr");
    expect(readFileSync(copy.path, "utf8")).toContain(`<ParamValue>1</ParamValue><ParamType>2</ParamType><ParamIdentifier>${PERFORMANCE}UserSelected`);
    copy.remove();
    expect(existsSync(dirname(copy.path))).toBe(false);
  });
});
