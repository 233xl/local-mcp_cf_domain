import { CONTROL_SECURITY_SCHEMES, okResult, toolMeta } from "../core/protocol.js";
import { buildRemoteSessionUrl, buildRemoteWorkbenchLinks } from "../core/remote-links.js";

function withTaskRemoteLinks(result, { config, authContext, fallbackEngine = "" } = {}) {
  if (!result || typeof result !== "object") return result;
  const links = buildRemoteWorkbenchLinks({ config, authContext });
  const taskObj = result.task && typeof result.task === "object" ? result.task : null;
  const engine = taskObj?.engine || result.engine || fallbackEngine || "";
  const sessionId = taskObj?.sessionId || result.sessionId || taskObj?.result?.sessionId || "";
  const sessionUrl = buildRemoteSessionUrl({ config, authContext, engine, sessionId });
  return {
    ...result,
    workbenchUrl: links.workbenchUrl,
    ...(sessionUrl ? { sessionUrl } : {}),
    ...(taskObj
      ? {
          task: {
            ...taskObj,
            ...(sessionUrl ? { sessionUrl } : {}),
          },
        }
      : {}),
  };
}

export function createAgentTools({ config, auth, agentHub }) {
  return [
    {
      name: "agent_list",
      title: "List agents",
      description: "List engines, projects, sessions, tasks, and template.",
      inputSchema: {
        type: "object",
        properties: {
          from_agent: { type: "string" },
          engine: { type: "string" },
          project: { type: "string" },
          include_sessions: { type: "boolean" },
          limit: { type: "integer", minimum: 1, maximum: 30 },
          control_pin: { type: "string" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Listing local agents", "Agent directory ready", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
        const raw = await agentHub.listAgents(args, { caller: authContext?.caller });
        const links = buildRemoteWorkbenchLinks({ config, authContext });
        const result = {
          ...raw,
          workbenchUrl: links.workbenchUrl,
          sessionUrlTemplate: links.sessionUrlTemplate,
        };
        return okResult(JSON.stringify(result), result);
      },
    },
    {
      name: "agent_project",
      title: "Manage projects",
      description: "List/create/register projects.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "create", "register"] },
          project: { type: "string" },
          name: { type: "string" },
          path: { type: "string" },
          parent_dir: { type: "string" },
          git_init: { type: "boolean" },
          engines: { type: "array", items: { type: "string" } },
          engine: { type: "string" },
          query: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          from_agent: { type: "string" },
          control_pin: { type: "string" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Managing agent project", "Agent project updated", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
        const result = await agentHub.manageProject(args, { caller: authContext?.caller });
        return okResult(JSON.stringify(result), result);
      },
    },
    {
      name: "agent_register",
      title: "Register agent",
      description: "Register/renew an agent.",
      inputSchema: {
        type: "object",
        properties: {
          agent_id: { type: "string" },
          aliases: { type: "array", items: { type: "string" } },
          engine: { type: "string" },
          role: { type: "string" },
          workspace: { type: "string" },
          delivery_mode: { type: "string", enum: ["push", "inbox"] },
          target_id: { type: "string" },
          status: { type: "string" },
          ttl_seconds: { type: "integer", minimum: 60, maximum: 604800 },
          from_agent: { type: "string" },
          control_pin: { type: "string" },
        },
        required: ["agent_id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Registering agent", "Agent registered", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
        const result = await agentHub.registerAgent(args, { caller: authContext?.caller });
        return okResult(JSON.stringify(result), result);
      },
    },
    {
      name: "agent_dispatch",
      title: "Dispatch task to an agent",
      description: "Dispatch a task to an agent or engine; returns sessionUrl for live Remote Workbench preview.",
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string" },
          engine: { type: "string" },
          prompt: { type: "string" },
          project: { type: "string" },
          cwd: { type: "string" },
          create_project: { type: "boolean" },
          git_init: { type: "boolean" },
          new_session: { type: "boolean" },
          interrupt: { type: "boolean" },
          title: { type: "string" },
          model: { type: "string" },
          effort: { type: "string" },
          profile: { type: "string" },
          preset: { type: "string", enum: ["handoff", "advisor", "committee"] },
          as_user: { type: "boolean" },
          headless: { type: "boolean" },
          wait_seconds: { type: "integer", minimum: 0, maximum: 20 },
          ttl_seconds: { type: "integer", minimum: 60, maximum: 604800 },
          from_agent: { type: "string", description: "Caller." },
          from_session: { type: "string" },
          reply_to: { type: "string" },
          control_pin: { type: "string" },
        },
        required: ["prompt"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Dispatching agent task", "Agent task dispatched", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
        const raw = await agentHub.dispatchTask(args, { caller: authContext?.caller });
        const result = withTaskRemoteLinks(raw, { config, authContext, fallbackEngine: args?.engine || "" });
        return okResult(JSON.stringify(result), result);
      },
    },
    {
      name: "agent_result",
      title: "Agent task result",
      description: "Query, cancel, or report task results.",
      inputSchema: {
        type: "object",
        properties: {
          task_id: { type: "string" },
          action: { type: "string", enum: ["get", "cancel", "complete", "fail", "input_required"] },
          message: { type: "string" },
          result_text: { type: "string" },
          output_cursor: { type: "integer", minimum: 0 },
          max_chars: { type: "integer", minimum: 200, maximum: 32000 },
          from_agent: { type: "string" },
          from_session: { type: "string" },
          control_pin: { type: "string" },
        },
        required: ["task_id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: false },
      _meta: toolMeta("Checking agent task result", "Agent task status ready", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
        const raw = await agentHub.getOrUpdateResult(args, { caller: authContext?.caller });
        const result = withTaskRemoteLinks(raw, { config, authContext });
        return okResult(JSON.stringify(result), result);
      },
    },
    {
      name: "agent_notify",
      title: "Notify agent or inbox",
      description: "Send notifications or read inbox.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["send", "inbox"] },
          to_agent: { type: "string" },
          engine: { type: "string" },
          message: { type: "string" },
          title: { type: "string" },
          cwd: { type: "string" },
          as_user: { type: "boolean" },
          task_id: { type: "string" },
          from_agent: { type: "string" },
          from_session: { type: "string" },
          reply_to: { type: "string" },
          mark_read: { type: "boolean" },
          include_read: { type: "boolean" },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          control_pin: { type: "string" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Delivering agent notification", "Agent notification complete", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_AGENTS", config.state.allowAgents, args.control_pin, authContext);
        const result = await agentHub.notifyOrInbox(args, { caller: authContext?.caller });
        return okResult(JSON.stringify(result), result);
      },
    },
  ];
}
