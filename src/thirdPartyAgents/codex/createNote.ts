import { CODEX_RELEASE } from "./release";
import { CODEX_CONFIG_FILE, CODEX_TEMPLATE_NAME } from "./template";

/** The prompt of the invoke example. */
export const EXAMPLE_PROMPT = "Write hello.py that prints Hello, world! and run it with python3.";

/**
 * What `agentcore create` prints after `created project ...` for the codex template, in place of
 * the default next steps (src/handlers/project/create/index.ts). undefined for every other
 * template, which keeps the default.
 *
 * deploy comes first: `agentcore dev` needs Codex installed on this machine, which most first-time
 * users do not have. The invoke example names --runtime: a headless invoke must name one of
 * --runtime, --harness or --gateway (src/handlers/project/invoke/index.tsx, flaggedResource).
 */
export function codexNextSteps(
  template: string,
  projectName: string,
  runtimeName: string,
): string | undefined {
  if (template !== CODEX_TEMPLATE_NAME) return undefined;
  const config = `app/${runtimeName}/${CODEX_CONFIG_FILE}`;
  const payload = JSON.stringify({ prompt: EXAMPLE_PROMPT });
  return [
    "next steps:",
    `  cd ${projectName}`,
    "  agentcore deploy",
    `  agentcore invoke --runtime ${runtimeName} --payload '${payload}'`,
    "  agentcore view outputs    (where the results, the logs and the role are)",
    `optional, needs Codex installed on this machine (npm install -g @openai/codex@${CODEX_RELEASE.version}):`,
    "  agentcore dev             (runs the agent here, with the workspace-write sandbox)",
    `config: ${config} (model, reasoning effort, system prompt, sandbox, session timeouts, results)`,
    `  show it with 'agentcore view config'; edit the JSON to change it: 'agentcore dev' uses it at once, ` +
      `the deployed Runtime after 'agentcore deploy'`,
    "",
  ].join("\n");
}
