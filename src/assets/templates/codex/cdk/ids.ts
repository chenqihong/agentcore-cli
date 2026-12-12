/**
 * Construct IDs for agent-resources.ts. No imports, so the AgentCore CLI's unit tests can load it
 * (src/thirdPartyAgents/codex/ids.test.ts).
 */

/**
 * A construct ID part from a runtime name, letters and digits only (a CloudFormation logical ID
 * allows nothing else), and different for different names: `X` becomes `XX` and every other
 * character `X<hex code>`, so `a_b` is `aX5Fb` and never the same as `ab`.
 */
export function idFor(runtimeName: string): string {
  return runtimeName.replace(/[^A-WYZa-z0-9]/g, (character) =>
    character === 'X' ? 'XX' : `X${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}
