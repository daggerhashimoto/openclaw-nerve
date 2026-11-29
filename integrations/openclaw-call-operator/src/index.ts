/**
 * OpenClaw plugin entry: the `call_operator` agent tool.
 *
 * The tool is built per run by a factory so it can read the trusted tool
 * context (`agentId`, `sessionKey`) that OpenClaw supplies; the model cannot
 * choose which session the call opens in. Subagent sessions do not get it.
 *
 * It registers through `definePluginEntry`. OpenClaw 2026.11 demotes the
 * `openclaw/plugin-sdk/tool-plugin` helper and Doctor flags plugins that import
 * it, so `openclaw.plugin.json` is kept by hand to match this file.
 */

import { Type } from "typebox";
import { buildJsonPluginConfigSchema, definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import {
  CALL_OPERATOR_DESCRIPTION,
  TOOL_TIMEOUT_MS,
  formatOutcomeText,
  isSubagentSessionKey,
  placeOperatorCall,
  resolvePluginConfig,
  type CallOperatorParams,
} from "./call-operator.js";

const parameters = Type.Object(
  {
    reason: Type.String({
      minLength: 1,
      maxLength: 300,
      description:
        "Why you are calling, in one or two plain sentences. The operator reads it on the ringing screen before answering, and the call opens with it.",
    }),
    urgency: Type.Optional(
      Type.Union([Type.Literal("normal"), Type.Literal("critical")], {
        description:
          'Use "critical" only for an emergency that justifies waking the operator: it rings during quiet hours. Default "normal".',
      }),
    ),
  },
  { additionalProperties: false },
);

// Same JSON Schema as `configSchema` in openclaw.plugin.json; change both together.
const configSchema = {
  type: "object",
  properties: {
    nerveUrl: {
      type: "string",
      description:
        "Nerve origin reachable from the Gateway host. Default http://127.0.0.1:3080 (or the NERVE_URL environment variable).",
    },
    token: {
      type: "string",
      description:
        "The NERVE_CALLS_TOKEN value from Nerve's .env. Falls back to the NERVE_CALLS_TOKEN environment variable of the Gateway process.",
    },
  },
  additionalProperties: false,
};

export default definePluginEntry({
  id: "nerve-call-operator",
  name: "Nerve Call Operator",
  description: "Lets an agent ring the operator in Nerve for a live voice call when talking beats a message.",
  configSchema: buildJsonPluginConfigSchema(configSchema),
  register(api) {
    // OpenClaw validates this against configSchema before the plugin loads.
    const config = (api.pluginConfig ?? {}) as { nerveUrl?: string; token?: string };
    api.registerTool(
      (toolContext) => {
        if (isSubagentSessionKey(toolContext.sessionKey)) return null;
        const context = { agentId: toolContext.agentId, sessionKey: toolContext.sessionKey };
        return {
          name: "call_operator",
          label: "Call operator",
          description: CALL_OPERATOR_DESCRIPTION,
          parameters,
          // The phone rings for up to two minutes; keep the harness from cutting the wait short.
          getExecutionTimeoutMs: () => TOOL_TIMEOUT_MS,
          async execute(_toolCallId, params, signal, onUpdate) {
            const result = await placeOperatorCall(
              params as CallOperatorParams,
              context,
              resolvePluginConfig(config, process.env),
              {
                signal,
                onRinging: (callId) => {
                  onUpdate?.({
                    content: [{ type: "text", text: "Ringing the operator in Nerve…" }],
                    details: { ok: true, outcome: "ringing", callId },
                    progress: { text: "Ringing the operator…", visibility: "channel", privacy: "public" },
                  });
                },
              },
            );
            return {
              content: [{ type: "text", text: formatOutcomeText(result) }],
              details: result,
            };
          },
        };
      },
      // Neither the factory nor the call reads the session workspace, so the model can start during checkout.
      { name: "call_operator", workspaceAccess: false },
    );
  },
});
