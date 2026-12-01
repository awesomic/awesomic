import { describe, expect, test } from "bun:test";
import { agentFusionModelChoices } from "../agent-fusion-ui";
import { agentModelPickerGroups, DEFAULT_AGENT_MODEL_TOGGLES } from "../agent-model-toggles";
import {
  agentModelListKeyChange,
  agentModelMentionKey,
  buildComposerMentionSuggestions,
  type ComposerMentionSuggestion,
  composerMentionAgents,
  composerMentionSection,
  filterMentionEntities,
} from "../composer-mention-suggestions";

const projects = [
  { id: "p1", name: "Marketing site" },
  { id: "p2", name: "Dev Website Awesomic" },
  { id: "p3", name: "Website refresh" },
  { id: "p4", name: "   " },
];

describe("filterMentionEntities", () => {
  test("ranks whole-name prefix, then word prefix, then substring", () => {
    expect(filterMentionEntities(projects, "web").map((p) => p.id)).toEqual(["p3", "p2"]);
    expect(filterMentionEntities(projects, "site").map((p) => p.id)).toEqual(["p1", "p2", "p3"]);
  });

  test("matches multi-word queries case-insensitively", () => {
    expect(filterMentionEntities(projects, "Dev Website").map((p) => p.id)).toEqual(["p2"]);
  });

  test("an empty query keeps the caller order, skips blank names, and caps the list", () => {
    expect(filterMentionEntities(projects, "").map((p) => p.id)).toEqual(["p1", "p2", "p3"]);
    expect(filterMentionEntities(projects, "", 2)).toHaveLength(2);
  });
});

describe("buildComposerMentionSuggestions", () => {
  const people = [{ id: "u1", name: "Ann Lee", email: "ann@x.test", avatarUrl: "ann.png" }];
  const groups = agentModelPickerGroups(DEFAULT_AGENT_MODEL_TOGGLES, "", null);
  const agents = composerMentionAgents(["codex", "claude"], groups);

  test("orders agents, people, projects", () => {
    const rows = buildComposerMentionSuggestions({ agents, expandedProvider: null, query: "", people, projects });
    expect(rows.map((row) => row.key)).toEqual([
      "agent-codex",
      "agent-claude",
      "person-u1",
      "project-p1",
      "project-p2",
      "project-p3",
    ]);
    expect(rows.map(composerMentionSection)).toEqual(["agent", "agent", "person", "project", "project", "project"]);
  });

  test("an agent row names its default model and whether it has a model list", () => {
    const [codex] = buildComposerMentionSuggestions({ agents, expandedProvider: null, query: null, people, projects });
    expect(codex).toEqual({
      type: "agent",
      key: "agent-codex",
      provider: "codex",
      defaultModel: { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
      hasModels: true,
      expanded: false,
    });
  });

  test("an expanded agent lists its models right under it, inside the Agents section", () => {
    const rows = buildComposerMentionSuggestions({ agents, expandedProvider: "claude", query: "", people, projects });
    const claudeModels = agentFusionModelChoices("claude", groups);
    expect(rows.map((row) => row.key)).toEqual([
      "agent-codex",
      "agent-claude",
      ...claudeModels.map((model) => agentModelMentionKey("claude", model.id)),
      "person-u1",
      "project-p1",
      "project-p2",
      "project-p3",
    ]);
    expect(rows[1]).toMatchObject({ type: "agent", expanded: true });
    expect(rows[2]).toMatchObject({ type: "agent-model", provider: "claude", model: claudeModels[0] });
    expect(composerMentionSection(rows[2] as ComposerMentionSuggestion)).toBe("agent");
  });

  test("an agent whose default is hidden names and targets its first offered model instead", () => {
    const hiddenDefault = agentModelPickerGroups(
      { ...DEFAULT_AGENT_MODEL_TOGGLES, models: { "gpt-6.1-terra": false } },
      "",
      null,
    );
    const offered = agentFusionModelChoices("codex", hiddenDefault);
    const first = offered[0];
    if (!first) throw new Error("missing offered model");
    expect(offered.map((model) => model.id)).not.toContain("gpt-6.1-terra");
    const [codex] = composerMentionAgents(["codex"], hiddenDefault);
    expect(codex?.defaultModel).toEqual({ id: first.id, label: first.label });

    const rows = buildComposerMentionSuggestions({
      agents: composerMentionAgents(["codex"], hiddenDefault),
      expandedProvider: "codex",
      query: null,
      people,
      projects,
    });
    const [agent] = rows;
    if (!agent) throw new Error("missing row");
    // Right lands on a row the open list really has, never on the hidden default.
    const target = agentModelListKeyChange("ArrowRight", agent)?.activeKey;
    expect(target).toBe(agentModelMentionKey("codex", first.id));
    expect(rows.findIndex((row) => row.key === target)).toBeGreaterThan(0);
  });

  test("an agent with no allowed models has no model list to expand", () => {
    const none = composerMentionAgents(["codex"], []);
    const rows = buildComposerMentionSuggestions({
      agents: none,
      expandedProvider: "codex",
      query: null,
      people,
      projects,
    });
    expect(rows).toEqual([expect.objectContaining({ key: "agent-codex", hasModels: false, expanded: false })]);
  });

  test("a null query shows agents only", () => {
    const rows = buildComposerMentionSuggestions({
      agents: agents.slice(0, 1),
      expandedProvider: null,
      query: null,
      people,
      projects,
    });
    expect(rows.map((row) => row.key)).toEqual(["agent-codex"]);
  });

  test("filters people and projects by the query; a person carries avatar and email", () => {
    const rows = buildComposerMentionSuggestions({
      agents: [],
      expandedProvider: null,
      query: "ann",
      people,
      projects,
    });
    expect(rows).toEqual([
      { type: "person", key: "person-u1", id: "u1", name: "Ann Lee", email: "ann@x.test", avatarUrl: "ann.png" },
    ]);
  });

  test("a person named by their email does not repeat it", () => {
    const rows = buildComposerMentionSuggestions({
      agents: [],
      expandedProvider: null,
      query: "",
      people: [{ id: "u2", name: "bo@x.test", email: "bo@x.test", avatarUrl: null }],
      projects: [],
    });
    expect(rows).toEqual([
      { type: "person", key: "person-u2", id: "u2", name: "bo@x.test", email: null, avatarUrl: null },
    ]);
  });
});

describe("agentModelListKeyChange", () => {
  const groups = agentModelPickerGroups(DEFAULT_AGENT_MODEL_TOGGLES, "", null);
  const [collapsed] = buildComposerMentionSuggestions({
    agents: composerMentionAgents(["codex"], groups),
    expandedProvider: null,
    query: null,
    people: [],
    projects: [],
  });
  const [expanded, firstModel] = buildComposerMentionSuggestions({
    agents: composerMentionAgents(["codex"], groups),
    expandedProvider: "codex",
    query: null,
    people: [],
    projects: [],
  });
  if (!collapsed || !expanded || !firstModel) throw new Error("missing rows");

  test("Right opens the agent's models on its default model", () => {
    expect(agentModelListKeyChange("ArrowRight", collapsed)).toEqual({
      provider: "codex",
      open: true,
      activeKey: "agent-codex-model-gpt-6.1-terra",
    });
    expect(agentModelListKeyChange("ArrowRight", expanded)?.activeKey).toBe("agent-codex-model-gpt-6.1-terra");
  });

  test("Left closes the list back onto the agent, from the agent or any model row", () => {
    const close = { provider: "codex", open: false, activeKey: "agent-codex" };
    expect(agentModelListKeyChange("ArrowLeft", expanded)).toEqual(close);
    expect(agentModelListKeyChange("ArrowLeft", firstModel)).toEqual(close);
  });

  test("keys with nothing to open or close stay with the text caret", () => {
    expect(agentModelListKeyChange("ArrowLeft", collapsed)).toBeNull();
    expect(agentModelListKeyChange("ArrowRight", firstModel)).toBeNull();
    const person: ComposerMentionSuggestion = {
      type: "person",
      key: "person-u1",
      id: "u1",
      name: "Ann",
      email: null,
      avatarUrl: null,
    };
    expect(agentModelListKeyChange("ArrowRight", person)).toBeNull();
    const [noModels] = buildComposerMentionSuggestions({
      agents: composerMentionAgents(["codex"], []),
      expandedProvider: null,
      query: null,
      people: [],
      projects: [],
    });
    if (!noModels) throw new Error("missing row");
    expect(agentModelListKeyChange("ArrowRight", noModels)).toBeNull();
  });
});
