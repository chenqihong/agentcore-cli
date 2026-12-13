// Moved to ../common/view.ts, which every third-party agent shares; kept so imports stay valid.
export * from "../common/view";
export { createThirdPartyViewHandler as createCodexViewHandler } from "../common/view";
export { CODEX_CONFIG_FIELD_EFFECTS as CONFIG_FIELD_EFFECTS } from "./profile";
