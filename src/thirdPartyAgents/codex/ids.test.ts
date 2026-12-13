import { describe, expect, test } from "bun:test";
import { idFor } from "../../assets/templates/thirdparty-shared/cdk/ids";

// idFor builds the construct IDs (and so the CloudFormation logical IDs) of each runtime's role,
// policy, bucket and outputs in the project CDK. Two runtimes must never get the same ID.
describe("idFor", () => {
  test("keeps letters and digits, so a plain name is unchanged", () => {
    expect(idFor("agent")).toBe("agent");
    expect(idFor("Agent2")).toBe("Agent2");
  });

  test("writes every other character as X and its hex code", () => {
    expect(idFor("a_b")).toBe("aX5Fb");
  });

  test("doubles X, so an X in a name cannot be read as the start of a code", () => {
    expect(idFor("X")).toBe("XX");
    expect(idFor("aX5Fb")).toBe("aXX5Fb");
  });

  test("gives different names different IDs", () => {
    const names = [
      "ab",
      "a_b",
      "aX5Fb",
      "aXX5Fb",
      "a__b",
      "aX5FX5Fb",
      "X",
      "XX",
      "_",
      "agent",
      "agent_",
      "agent_X",
    ];
    const ids = names.map(idFor);
    expect(new Set(ids).size).toBe(names.length);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9]+$/);
  });
});
