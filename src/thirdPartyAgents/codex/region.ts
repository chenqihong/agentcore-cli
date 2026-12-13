// The Region check moved to ../common/region.ts, which every third-party agent shares; these are
// the Codex names for it, kept so imports stay valid.
import {
  assertThirdPartyDeployRegion,
  assertThirdPartyRegion,
  isMantleRegion,
  MANTLE_REGIONS,
  regionMessage,
} from "../common/region";
import { CODEX_AGENT } from "./profile";

export const CODEX_SUPPORTED_REGIONS = MANTLE_REGIONS;
export const isCodexRegionSupported = isMantleRegion;
export const CODEX_REGION_MESSAGE = regionMessage(CODEX_AGENT);
export const assertCodexRegion = assertThirdPartyRegion;
export const assertCodexDeployRegion = assertThirdPartyDeployRegion;
