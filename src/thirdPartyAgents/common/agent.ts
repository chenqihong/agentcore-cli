/**
 * What every third-party agent template (Codex today) shares, and the profile each one fills in.
 * The registry of agents is ../agents.ts; the code that works for every agent is in this folder.
 */

/** The per-project config file (the "配置单"), in the runtime's code folder. */
export const CONFIG_FILE = "agent-config.json";

/**
 * The tag that records when a runtime was added to the project: UTC, to the second
 * (`2026-12-12T06:15:30Z`), so that runtimes a main agent adds in quick succession still sort.
 */
export const CREATED_AT_TAG_KEY = "agentcore:created-at";

/** The created-at tag value for `now`. */
export function createdAtTag(now: Date = new Date()): string {
  return `${now.toISOString().slice(0, 19)}Z`;
}

/** Under src/assets/: the agent files every agent shares (sync.py), and the project CDK files. */
export const SHARED_AGENT_ASSET_DIR = "templates/thirdparty-shared/agent";
export const SHARED_CDK_ASSET_DIR = "templates/thirdparty-shared/cdk";

/**
 * What create copies from an asset folder: everything but Python bytecode. Running a template's
 * Python (its tests import main.py and sync.py from src/assets/) can leave a __pycache__ there, and
 * the build would embed it; a new project never gets one.
 */
export function isTemplateFile(name: string, isDir: boolean): boolean {
  return isDir ? name !== "__pycache__" : !name.endsWith(".pyc");
}

/** One file of an agent's Linux package, by its path in the package layout. */
export type PackageFile = { path: string; executable: boolean };

/** How an agent's pinned Linux package gets into the code folder before CodeZip zips it. */
export type AgentPackage<Release = unknown> = {
  /** The folder in the code folder that holds the package (rewritten on every build). */
  distDir: string;
  /** The `.gitignore` written into that folder. */
  distGitignore: string;
  /** The release pinned by the CLI. */
  release: Release;
  /** The files of `release` to stage, in their layout. */
  files(release: Release): readonly PackageFile[];
  /** The folder of the cached package, downloading and checking it once. */
  resolve(env: NodeJS.ProcessEnv, options: { release: Release }): Promise<string>;
};

export type ThirdPartyAgent = {
  /** The `agent` its agent-config.json names, and what the views show (`codex`). */
  name: string;
  /** The name in sentences and errors (`Codex`). */
  displayName: string;
  /** The `--template` name (`agent-codex`). */
  templateName: string;
  /** The `framework` of its runtimes in agentcore.json (`codex`). */
  framework: string;
  /** The `agentcore:template` tag value that marks its runtimes (`Codex`). */
  tagValue: string;
  /** Under src/assets/: the files copied into the runtime's code folder. */
  agentAssetDir: string;
  /** Where each field of its agent-config.json takes effect (`agentcore view config`). */
  configEffects: Record<string, string>;
  /** What `agentcore create` prints after `created project ...`. */
  nextSteps(projectName: string, runtimeName: string): string;
  package: AgentPackage;
};
