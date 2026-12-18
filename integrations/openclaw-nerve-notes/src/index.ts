/**
 * OpenClaw plugin entry: the `nerve_notes` agent tool.
 *
 * The tool is built per run by a factory so it can read the trusted tool
 * context (`agentId`, `sessionKey`) and honour `allowedAgents`; the model
 * cannot choose another agent's identity. Unlike call_operator, subagent
 * sessions DO get the tool.
 *
 * It registers through `definePluginEntry`. OpenClaw 2026.11 demotes the
 * `openclaw/plugin-sdk/tool-plugin` helper and Doctor flags plugins that import
 * it, so `openclaw.plugin.json` is kept by hand to match this file.
 */

import { Type } from "typebox";
import { buildJsonPluginConfigSchema, definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import {
  MAX_NOTE_TEXT_LENGTH,
  MAX_QUERY_LENGTH,
  NERVE_NOTES_CONFIG_SCHEMA,
  NERVE_NOTES_DESCRIPTION,
  PLUGIN_DESCRIPTION,
  PLUGIN_ID,
  PLUGIN_NAME,
  resolveAllowedAgents,
  resolveNotesConfig,
  runNerveNotes,
  shouldRegisterTool,
  type NerveNotesConfigInput,
  type NerveNotesParams,
} from "./nerve-notes.js";

const parameters = Type.Object(
  {
    action: Type.Union(
      [
        Type.Literal("list"),
        Type.Literal("search"),
        Type.Literal("get"),
        Type.Literal("create"),
        Type.Literal("update"),
        Type.Literal("append"),
      ],
      {
        description:
          "What to do: list notes, search them, get one note, create a note, update a note (text with its version, or pinned/archived), or append text to an existing note.",
      },
    ),
    query: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: MAX_QUERY_LENGTH,
        description: "Words to search for (action search), at most 500 characters after trimming. Every term must match.",
      }),
    ),
    id: Type.Optional(
      Type.String({
        minLength: 1,
        description: "The note id (actions get, update and append), from list or search.",
      }),
    ),
    text: Type.Optional(
      Type.String({
        maxLength: MAX_NOTE_TEXT_LENGTH,
        description:
          "Note text (actions create, update and append). Maximum 20000 characters and not blank. For update, this replaces the whole note text. For append, the text is added after a newline.",
      }),
    ),
    version: Type.Optional(
      Type.Integer({
        minimum: 1,
        description:
          "The note's current version (action update with text). Get it from get or list (v3 means version 3); required with text.",
      }),
    ),
    pinned: Type.Optional(
      Type.Boolean({
        description: "Set whether the note is pinned (action update).",
      }),
    ),
    archived: Type.Optional(
      Type.Boolean({
        description:
          "Set whether the note is archived (action update). Archive instead of deleting; archived notes stay recoverable.",
      }),
    ),
    filter: Type.Optional(
      Type.Union([Type.Literal("active"), Type.Literal("archived"), Type.Literal("all")], {
        description:
          "Which notes list and search look at: active (default, not archived), archived (only archived), or all.",
      }),
    ),
    limit: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 500,
        description: "Maximum notes to return: list 1-500 (default 100), search 1-100 (default 20).",
      }),
    ),
    offset: Type.Optional(
      Type.Integer({
        minimum: 0,
        description: "How many notes to skip, for list pagination (default 0).",
      }),
    ),
  },
  { additionalProperties: false },
);

export default definePluginEntry({
  id: PLUGIN_ID,
  name: PLUGIN_NAME,
  description: PLUGIN_DESCRIPTION,
  configSchema: buildJsonPluginConfigSchema(NERVE_NOTES_CONFIG_SCHEMA),
  register(api) {
    // OpenClaw validates this against configSchema before the plugin loads.
    const rawConfig = (api.pluginConfig ?? {}) as NerveNotesConfigInput;
    const allowedAgents = resolveAllowedAgents(rawConfig.allowedAgents);

    api.registerTool(
      (toolContext) => {
        if (!shouldRegisterTool(allowedAgents, toolContext)) return null;
        return {
          name: "nerve_notes",
          label: "Nerve notes",
          description: NERVE_NOTES_DESCRIPTION,
          parameters,
          // Note text comes from Nerve over HTTP; OpenClaw treats it as network-sourced content.
          resultContentSource: "network" as const,
          async execute(_toolCallId, params, signal) {
            const result = await runNerveNotes(
              params as NerveNotesParams,
              resolveNotesConfig(rawConfig, process.env),
              { signal },
            );
            return {
              content: [{ type: "text", text: result.text }],
              details: result.details,
            };
          },
        };
      },
      // Neither the factory nor the request reads the session workspace, so the model can start during checkout.
      { name: "nerve_notes", workspaceAccess: false },
    );
  },
});
