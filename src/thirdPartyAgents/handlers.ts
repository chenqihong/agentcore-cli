/**
 * The commands the hooks in src/handlers/ register (hooks 9 and 10 in codex/README.md). Apart from
 * ./index.ts, which src/core/ imports: these commands import the TUI and middleware, which import
 * src/core/, so exporting them from ./index.ts would close an import cycle through src/core/.
 */
export { createUndeployHandler } from "./common/undeploy";
export { createThirdPartyViewHandler } from "./common/view";
