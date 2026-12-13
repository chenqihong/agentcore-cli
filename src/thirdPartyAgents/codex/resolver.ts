// The resolver moved to ../common/resolver.ts, which every third-party agent shares; this is the
// Codex name for it, kept so imports stay valid.
import type { AssetSource } from "../../core/project/source";
import { agentRuntimeResolver, type BuildRuntimeSpec } from "../common/resolver";
import { CODEX_AGENT } from "./profile";

export type { BuildRuntimeSpec };

export function codexRuntimeResolver(
  config: { assetSource: AssetSource },
  buildRuntimeSpec: BuildRuntimeSpec,
  options: { now?: () => Date } = {},
) {
  return agentRuntimeResolver(CODEX_AGENT, config, buildRuntimeSpec, options);
}
