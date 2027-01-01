import type { CommandResult } from "../bridge/file-bridge.js";

/**
 * Adobe does not support HEVC through scripting. Premiere 26.5.2 carries the message "the
 * encoding format HEVC is not supported via scripting", but a script only receives
 * "Error: -1", and a Media Encoder job fails with "Preset unsupported". Presets are still
 * sent, so a host that does support HEVC keeps working; the failure is explained afterwards.
 */
const HEVC_FILE_TYPE = "1212503619";

export const HEVC_SCRIPTING_NOTE =
  "This is an HEVC (H.265) preset, and Adobe does not support HEVC export through scripting (confirmed on Premiere 26.5.2), so retrying, reinstalling the HEVC codec or changing the preset's settings does not help. Use an H.264 or ProRes preset, or have the user export HEVC by hand from Premiere's Export window.";

export function isHevcPresetText(xml: string): boolean {
  return new RegExp(`<ExporterFileType>\\s*${HEVC_FILE_TYPE}\\s*</ExporterFileType>`).test(xml);
}

/** Explain a direct export that Premiere itself rejected. Other failures keep their own error. */
export function explainHevcRejection(result: CommandResult, hevc: boolean): CommandResult {
  const data = result.data as { mutationOutcome?: unknown; exported?: unknown } | undefined;
  if (!hevc || result.success || data?.mutationOutcome !== "not_applied" || data.exported !== false) return result;
  return { ...result, error: `${result.error} ${HEVC_SCRIPTING_NOTE}`, data: { ...data, reason: "HEVC_NOT_SCRIPTABLE" } };
}

/** Media Encoder accepts an HEVC job and fails it later, so an accepted job carries the warning. */
export function warnHevcHandoff(result: CommandResult, hevc: boolean): CommandResult {
  if (!hevc) return result;
  if (!result.success) return /did not queue/.test(result.error ?? "") ? { ...result, error: `${result.error} ${HEVC_SCRIPTING_NOTE}` } : result;
  const data = (result.data ?? {}) as Record<string, unknown>;
  const warnings = Array.isArray(data.warnings) ? data.warnings : [];
  return { ...result, data: { ...data, warnings: [...warnings, `Expect this job to fail in Adobe Media Encoder. ${HEVC_SCRIPTING_NOTE}`] } };
}
