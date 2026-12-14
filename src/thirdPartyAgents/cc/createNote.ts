import { CONFIG_FILE } from "../common/agent";
import { CC_RELEASE, ccLocalInstallCommand } from "./release";
import { CC_TEMPLATE_NAME } from "./template";

/** The prompt of the invoke example (the same as the Codex template's). */
export const EXAMPLE_PROMPT = "Write hello.py that prints Hello, world! and run it with python3.";

/**
 * What `agentcore create` prints after `created project ...` for the cc template, in place of the
 * default next steps. deploy comes first, as for Codex; the invoke example names --runtime.
 */
export function ccNextSteps(
  template: string,
  projectName: string,
  runtimeName: string,
): string | undefined {
  if (template !== CC_TEMPLATE_NAME) return undefined;
  const config = `app/${runtimeName}/${CONFIG_FILE}`;
  const payload = JSON.stringify({ prompt: EXAMPLE_PROMPT });
  return [
    "next steps:",
    `  cd ${projectName}`,
    "  agentcore deploy",
    `  agentcore invoke --runtime ${runtimeName} --payload '${payload}'`,
    "  agentcore view outputs    (where the results, the logs and the role are)",
    `optional, needs cc ${CC_RELEASE.version} installed on this machine (${ccLocalInstallCommand()}):`,
    "  agentcore dev             (runs the agent here, in acceptEdits mode with cc's sandbox)",
    `config: ${config} (model, system prompt, permission mode, tools, session timeouts, results)`,
    `  show it with 'agentcore view config'; edit the JSON to change it: 'agentcore dev' uses it at once, ` +
      `the deployed Runtime after 'agentcore deploy'`,
    "",
  ].join("\n");
}
