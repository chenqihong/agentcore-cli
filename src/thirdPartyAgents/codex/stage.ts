// Staging moved to ../common/stage.ts, which every third-party agent shares; these are the Codex
// names for it, kept so imports stay valid.
import type { Project } from "../../handlers/project/types";
import { stageAgentCodeZip, type StageOptions } from "../common/stage";
import { CODEX_AGENT } from "./profile";
import type { CodexRelease } from "./release";

export { CODEX_DIST, CODEX_DIST_GITIGNORE } from "./template";

export type StageCodexOptions = Omit<StageOptions, "release"> & { release?: CodexRelease };

export function stageCodexCodeZip(
  project: Pick<Project, "rootPath" | "spec">,
  options: StageCodexOptions,
): Promise<string[]> {
  return stageAgentCodeZip(CODEX_AGENT, project, options);
}
