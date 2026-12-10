// src/index.ts
import { Buffer as Buffer2 } from "node:buffer";
import { randomUUID as randomUUID3 } from "node:crypto";
import { realpath as realpath2 } from "node:fs/promises";
import { createRequire as createRequire2 } from "node:module";
import { isAbsolute as isAbsolute4, resolve as resolve3 } from "node:path";
import { Readable, Writable } from "node:stream";
import { brandString as brandString2 } from "@deepseek-ai/dsh-brand";
import { ReasoningEffortId as ReasoningEffortId2, errorChain as errorChain2, isAgentLoopRequest as isAgentLoopRequest2 } from "@deepseek-ai/dsh-llm";
import {
  agent as createAcpAgentApp,
  methods as methods2,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError as RequestError3
} from "@agentclientprotocol/sdk";
import { agentProtocolRouter, methods as v2Methods } from "@agentclientprotocol/sdk/experimental/v2";

// src/config.ts
import Schema from "@deepseek-ai/schemastery";
var Config = Schema.object({
  provider: Schema.string().description("Provider route for agents created by this bridge, e.g. deepseek-official."),
  model: Schema.string().description("Exact model id for agents created by this bridge, e.g. deepseek-v4-flash."),
  sessionListPageSize: Schema.natural().min(1).default(100).description("Maximum sessions returned by one session/list page."),
  enableSessionLoad: Schema.boolean().default(false).description("Advertise and serve session/load: replay the persisted transcript after reopening."),
  enableAdditionalDirectories: Schema.boolean().default(false).description("Accept additionalDirectories; verified single-target writes under a declared root are pre-approved."),
  additionalDirectoriesPrompt: Schema.union(["routing", "map", "off"]).default("routing").description("Describe declared roots in the system prompt: routing adds @alias/ path routing, map lists roots only, off injects nothing."),
  workspaceAttach: Schema.boolean().default(true).description("Attach ACP sessions to the Workspace owning their cwd. Disable when a Web-side adopter owns grouping.")
});
function resolveSpec(config) {
  const selection = config.provider === void 0 || config.model === void 0 ? void 0 : { provider: config.provider, model: config.model };
  return {
    provider: config.provider,
    model: config.model,
    selection,
    sessionListPageSize: config.sessionListPageSize ?? 100,
    stream: config.stream,
    features: {
      sessionLoad: config.enableSessionLoad ?? false,
      additionalDirectories: config.enableAdditionalDirectories ?? false,
      additionalDirectoriesPrompt: config.additionalDirectoriesPrompt ?? "routing",
      workspaceAttach: config.workspaceAttach ?? true
    }
  };
}

// src/content.ts
import { Buffer } from "node:buffer";
import { isImageAdmissionError } from "@deepseek-ai/dsh-attachment";
var IMAGE_MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif"
];
var CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
var AcpPlusContentError = class extends Error {
  /** Whether the bridge should report invalid params or an internal failure. */
  kind;
  /**
   * @param message - safe protocol-facing detail without inline binary data.
   * @param kind - request-failure category.
   * @param options - optional causal chain for diagnostics.
   */
  constructor(message, kind, options) {
    super(message, options);
    this.name = "AcpPlusContentError";
    this.kind = kind;
  }
};
function imageMediaType(value) {
  return IMAGE_MEDIA_TYPES.includes(value) ? value : void 0;
}
function decodeImage(block) {
  const mediaType = imageMediaType(block.mimeType);
  if (mediaType === void 0) {
    throw new AcpPlusContentError("image mimeType must be image/png, image/jpeg, image/webp, or image/gif", "invalid");
  }
  if (!CANONICAL_BASE64.test(block.data)) {
    throw new AcpPlusContentError("image data must be canonical base64", "invalid");
  }
  const data = Buffer.from(block.data, "base64");
  if (data.toString("base64") !== block.data) {
    throw new AcpPlusContentError("image data must be canonical base64", "invalid");
  }
  return { data, mediaType };
}
async function assertImageRoute(ctx, route, signal) {
  const provider = route?.provider;
  const model = route?.model;
  const llm = ctx.get("llm");
  if (provider === void 0 || model === void 0 || llm === void 0) {
    throw new AcpPlusContentError("the current model route could not be resolved for image input", "invalid");
  }
  let info;
  try {
    info = await llm.resolveModelInfo(provider, model, signal);
  } catch (error) {
    throw new AcpPlusContentError("the current model route could not be verified for image input", "internal", { cause: error });
  }
  if (info.inputModalities === void 0 || !info.inputModalities.includes("image")) {
    throw new AcpPlusContentError(`model "${model}" does not declare image input`, "invalid");
  }
}
async function supportsAcpImagePrompts(ctx, provider, model) {
  const attachments = ctx.get("attachments");
  const llm = ctx.get("llm");
  if (attachments === void 0 || llm === void 0 || provider === void 0 || model === void 0) return false;
  if (!attachments.imageLimits.mediaTypes.some((mediaType) => IMAGE_MEDIA_TYPES.includes(mediaType))) return false;
  try {
    const info = await llm.resolveModelInfo(provider, model);
    return info.inputModalities?.includes("image") === true;
  } catch {
    return false;
  }
}
function resourceLinkText(block) {
  return `
[resource_link name=${JSON.stringify(block.name)} uri=${JSON.stringify(block.uri)}]
`;
}
async function admitAcpPrompt(ctx, route, prompt, imageEnabled, signal) {
  const images = [];
  for (const block of prompt) {
    switch (block.type) {
      case "text":
      case "resource_link":
        break;
      case "image":
        if (!imageEnabled) throw new AcpPlusContentError("inline image prompts were not advertised by this connection", "invalid");
        images.push(decodeImage(block));
        break;
      case "audio":
        throw new AcpPlusContentError("audio prompt content is not supported", "invalid");
      case "resource":
        throw new AcpPlusContentError("embedded resource prompt content is not supported", "invalid");
      default:
        throw new AcpPlusContentError("unsupported ACP prompt content", "invalid");
    }
  }
  let refs = [];
  if (images.length > 0) {
    const attachments = ctx.get("attachments");
    if (attachments === void 0) throw new AcpPlusContentError("no attachment store is mounted", "invalid");
    await assertImageRoute(ctx, route, signal);
    signal.throwIfAborted();
    try {
      refs = await attachments.saveImages(images);
    } catch (error) {
      if (isImageAdmissionError(error)) {
        throw new AcpPlusContentError(error.message, "invalid", { cause: error });
      }
      throw new AcpPlusContentError("unable to persist the prompt image batch", "internal", { cause: error });
    }
    signal.throwIfAborted();
  }
  const content = [];
  let pendingText = "";
  let imageIndex = 0;
  const flushText = () => {
    if (pendingText.length === 0) return;
    content.push({ type: "text", text: pendingText });
    pendingText = "";
  };
  for (const block of prompt) {
    switch (block.type) {
      case "text":
        pendingText += block.text;
        break;
      case "resource_link":
        pendingText += resourceLinkText(block);
        break;
      case "image": {
        flushText();
        const ref = refs[imageIndex++];
        content.push({ type: "image", attachment: ref });
        break;
      }
      // The validation pass above rejects both tags before reconstruction.
      case "audio":
      case "resource":
        break;
      default:
        break;
    }
  }
  flushText();
  if (!content.some((block) => block.type === "image" || block.type === "text" && block.text.trim().length > 0)) {
    throw new AcpPlusContentError("empty prompt", "invalid");
  }
  return content;
}
async function assistantBlockToAcp(ctx, block) {
  if (block.type === "text") {
    return block.text.length === 0 ? void 0 : { type: "text", text: block.text };
  }
  if (block.type !== "image") return void 0;
  const attachments = ctx.get("attachments");
  if (attachments === void 0) {
    throw new AcpPlusContentError("cannot deliver assistant image: no attachment store is mounted", "internal");
  }
  let stored;
  try {
    stored = await attachments.readImage(block.attachment);
  } catch (error) {
    throw new AcpPlusContentError("cannot deliver assistant image: the attachment is unavailable or corrupt", "internal", { cause: error });
  }
  return {
    type: "image",
    data: Buffer.from(stored.data).toString("base64"),
    mimeType: stored.ref.mediaType
  };
}

// src/features/additional-directories.ts
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve, sep } from "node:path";
var MAX_ADDITIONAL_DIRECTORIES = 16;
var SINGLE_TARGET_TOOLS = /* @__PURE__ */ new Set(["write", "edit"]);
var AcpPlusAdditionalDirectoriesError = class extends Error {
  /** @param message - detail preserved on the wire as invalid params. */
  constructor(message) {
    super(message);
    this.name = "AcpPlusAdditionalDirectoriesError";
  }
};
async function canonicalDirectory(path) {
  try {
    const [canonical, info] = await Promise.all([realpath(path), stat(path)]);
    return info.isDirectory() ? canonical : void 0;
  } catch (_unresolvablePath) {
    return void 0;
  }
}
function isPathUnder(path, root) {
  if (path === root) return true;
  const prefix = root.endsWith(sep) ? root : root + sep;
  return process.platform === "win32" ? path.toLowerCase().startsWith(prefix.toLowerCase()) : path.startsWith(prefix);
}
async function authorizeAdditionalDirectories(cwd, directories) {
  if (directories.length === 0) return [];
  if (directories.length > MAX_ADDITIONAL_DIRECTORIES) {
    throw new AcpPlusAdditionalDirectoriesError(
      `additionalDirectories accepts at most ${MAX_ADDITIONAL_DIRECTORIES} entries`
    );
  }
  const canonicalCwd = await canonicalDirectory(cwd) ?? resolve(cwd);
  const roots = [];
  const seen = /* @__PURE__ */ new Set();
  for (const entry of directories) {
    if (!isAbsolute(entry)) {
      throw new AcpPlusAdditionalDirectoriesError(`additionalDirectories entries must be absolute paths: ${entry}`);
    }
    const canonical = await canonicalDirectory(entry);
    if (canonical === void 0) {
      throw new AcpPlusAdditionalDirectoriesError(`additionalDirectories entry is not an existing directory: ${entry}`);
    }
    if (canonical === canonicalCwd || seen.has(canonical)) continue;
    seen.add(canonical);
    roots.push(canonical);
  }
  return roots;
}
async function preApprovedEscalation(ctx, session, roots, toolName, filePath) {
  if (roots.length === 0 || filePath === void 0 || !SINGLE_TARGET_TOOLS.has(toolName)) return false;
  const policy = ctx.get("sandboxPolicy");
  if (policy !== void 0 && policy.resolve({ session }).mode !== "workspace-write") return false;
  const fs = ctx.get("fs");
  if (fs === void 0) return false;
  let target;
  try {
    target = await fs.resolve(filePath, {
      ...session.header.cwd === void 0 ? {} : { cwd: session.header.cwd }
    });
  } catch (_unresolvableTarget) {
    return false;
  }
  return roots.some((root) => isPathUnder(String(target.targetKey), root));
}

// src/features/elicitation.ts
var OTHER_SUFFIX = "__other";
function choiceField(question) {
  const options = question.options ?? [];
  const title = question.header ?? question.question;
  const description = question.header === void 0 ? question.detail : question.question;
  const base = {
    title,
    ...description === void 0 ? {} : { description }
  };
  return question.multiSelect === true ? {
    type: "array",
    ...base,
    items: { type: "string", enum: options.map((option) => option.label) }
  } : {
    type: "string",
    ...base,
    oneOf: options.map((option) => ({
      const: option.label,
      title: option.label,
      ...option.description === void 0 ? {} : { description: option.description }
    }))
  };
}
function buildFormRequest(sessionId, request) {
  const properties = {};
  for (const question of request.questions) {
    const options = question.options ?? [];
    if (options.length === 0) {
      properties[question.id] = {
        type: "string",
        title: question.header ?? question.question,
        ...question.detail === void 0 ? {} : { description: question.detail }
      };
      continue;
    }
    properties[question.id] = choiceField(question);
    properties[`${question.id}${OTHER_SUFFIX}`] = {
      type: "string",
      title: "Other (optional)",
      description: "Free-text answer instead of the listed choices."
    };
  }
  return {
    sessionId,
    mode: "form",
    message: request.questions.map((question) => question.question).join("\n\n"),
    requestedSchema: { type: "object", properties }
  };
}
function answerItem(question, content) {
  const value = content[question.id];
  const selected = question.multiSelect === true ? Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [] : typeof value === "string" && value.length > 0 ? [value] : [];
  const other = content[`${question.id}${OTHER_SUFFIX}`];
  const custom = typeof other === "string" ? other.trim() : "";
  return {
    id: question.id,
    selected,
    ...custom.length === 0 ? {} : { custom }
  };
}
function mapFormAnswer(request, response) {
  if (response.action !== "accept") {
    throw new Error(response.action === "decline" ? "The user declined to answer the question." : "The user cancelled the question.");
  }
  const content = response.content ?? {};
  return { answers: request.questions.map((question) => answerItem(question, content)) };
}
async function raceAbort(promise, signal) {
  if (signal === void 0) return promise;
  signal.throwIfAborted();
  const aborted = Promise.withResolvers();
  const onAbort = () => {
    aborted.reject(signal.reason ?? new Error("the question was withdrawn"));
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([promise, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
async function answerWithElicitation(host, sessionId, request) {
  const response = await raceAbort(host.create(buildFormRequest(sessionId, request), request.signal), request.signal);
  return mapFormAnswer(request, response);
}

// src/features/agent-presets.ts
var AGENT_PRESET_ENV = "DSH_ACP_AGENT_PRESET";
var AcpPlusAgentPresetError = class extends Error {
  /** @param message - detail preserved on the wire as invalid params. */
  constructor(message) {
    super(message);
    this.name = "AcpPlusAgentPresetError";
  }
};
function agentPresetFromEnvironment(env = process.env) {
  const value = env[AGENT_PRESET_ENV]?.trim();
  return value === void 0 || value.length === 0 ? void 0 : value;
}
async function resolveAgentPreset(ctx, id) {
  if (id === void 0) return void 0;
  const presets = ctx.get("agentPresets");
  if (presets === void 0) {
    throw new AcpPlusAgentPresetError(
      `${AGENT_PRESET_ENV} requests agent preset "${id}", but @deepseek-ai/dsh-agent-preset-registry is not mounted`
    );
  }
  try {
    const preset = await presets.resolve(id);
    if (preset.broken !== void 0) {
      throw new AcpPlusAgentPresetError(`agent preset "${id}" is unavailable: ${preset.broken}`);
    }
    return preset.id;
  } catch (error) {
    if (error instanceof AcpPlusAgentPresetError) throw error;
    throw new AcpPlusAgentPresetError(
      `agent preset "${id}" is unavailable: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}
async function mountAgentPreset(ctx, agentCtx, id) {
  const presets = ctx.get("agentPresets");
  if (presets === void 0) {
    throw new AcpPlusAgentPresetError(
      `agent preset "${id}" cannot be mounted: @deepseek-ai/dsh-agent-preset-registry is not mounted`
    );
  }
  try {
    await presets.mount(agentCtx, id);
  } catch (error) {
    throw new AcpPlusAgentPresetError(
      `agent preset "${id}" could not be mounted: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

// src/features/modes.ts
var DEFAULT_MODE_ID = "default";
var PLAN_MODE_ID = "plan";
var DEFAULT_MODE = {
  id: DEFAULT_MODE_ID,
  name: "Default",
  description: "Carry out the task directly."
};
var PLAN_MODE = {
  id: PLAN_MODE_ID,
  name: "Plan",
  description: "Research and present a plan before making changes."
};
var AcpPlusSessionModeError = class extends Error {
  /** @param message - detail preserved on the wire as invalid params. */
  constructor(message) {
    super(message);
    this.name = "AcpPlusSessionModeError";
  }
};
function availableSessionModes(ctx) {
  return ctx.get("planMode") === void 0 ? [DEFAULT_MODE] : [DEFAULT_MODE, PLAN_MODE];
}
function planModeActive(ctx, session) {
  const state = ctx.get("sessionProjections")?.stateOf(session, "plan");
  return state?.active === true;
}
function sessionModeState(ctx, session) {
  if (ctx.get("planMode") === void 0) return void 0;
  return {
    currentModeId: planModeActive(ctx, session) ? PLAN_MODE_ID : DEFAULT_MODE_ID,
    availableModes: [...availableSessionModes(ctx)]
  };
}
function setSessionMode(ctx, agent2, modeId) {
  const planMode = ctx.get("planMode");
  if (modeId === DEFAULT_MODE_ID) {
    planMode?.set(agent2, false);
    return;
  }
  if (modeId === PLAN_MODE_ID && planMode !== void 0) {
    planMode.set(agent2, true);
    return;
  }
  throw new AcpPlusSessionModeError(`unknown session mode: ${modeId}`);
}

// src/features/skill-activation.ts
import { createUserMessage } from "@deepseek-ai/dsh-llm";
var SKILL_COMMAND_PREFIX = "skills:";
function skillCommandName(name2) {
  return `${SKILL_COMMAND_PREFIX}${name2}`;
}
function prefixedSkillNames(messages) {
  const names = [];
  const pattern = /(^|\s)\/skills:([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g;
  for (const message of messages) {
    if (message.source.kind !== "user") continue;
    for (const block of message.content) {
      if (block.type !== "text") continue;
      pattern.lastIndex = 0;
      for (const match of block.text.matchAll(pattern)) {
        const name2 = match[2];
        if (name2 !== void 0 && !names.includes(name2)) names.push(name2);
      }
    }
  }
  return names;
}
async function prefixedSkillMessages(ctx, agent2, messages, signal) {
  const names = prefixedSkillNames(messages);
  if (names.length === 0) return [];
  const skills = ctx.get("skills");
  if (skills === void 0) return [];
  const workingDirectory = ctx.get("workingDirectory");
  const cwd = workingDirectory === void 0 ? agent2.session.header.cwd : await workingDirectory.ensure(agent2, signal);
  const injected = [];
  for (const name2 of names) {
    let skill;
    try {
      skill = await skills.get(name2, { scope: agent2, signal, ...cwd === void 0 ? {} : { cwd } });
    } catch (error) {
      if (signal.aborted) throw error;
      ctx.logger.warn(`acp-plus: skill lookup failed for ${name2}: ${String(error)}`);
      continue;
    }
    signal.throwIfAborted();
    if (skill === void 0 || !skill.invocation.userInvocable) continue;
    injected.push(createUserMessage({
      content: [{ type: "text", text: renderSkillContent(skill) }],
      source: { kind: "skill-invocation", name: name2, form: "instructions" }
    }));
  }
  return injected;
}
function renderSkillContent(skill) {
  return [
    `<skill_content name="${escapeAttr(skill.name)}">`,
    "<skill_resources>",
    ...resourceHint(skill),
    "</skill_resources>",
    "",
    "<skill_instructions>",
    skill.content,
    "</skill_instructions>",
    "</skill_content>"
  ].join("\n");
}
function resourceHint(skill) {
  const base = skill.resourceBase;
  if (base === void 0) {
    return [
      `Resources for this skill are managed by provider "${escapeText(skill.provider)}".`,
      "Load referenced resources only as needed."
    ];
  }
  switch (base.kind) {
    case "directory":
      return [
        `Base directory for this skill: ${escapeText(base.path)}`,
        "Resolve relative paths mentioned by this skill against the base directory before using them. Load referenced resources only as needed."
      ];
    case "url":
      return [
        `Base URL for this skill: ${escapeText(base.url)}`,
        "Resolve relative URLs mentioned by this skill against the base URL before using them. Load referenced resources only as needed."
      ];
    case "opaque":
      return [
        `Resources for this skill: ${escapeText(base.description)}`,
        "Load referenced resources only as needed."
      ];
  }
}
function escapeAttr(value) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}
function escapeText(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

// src/model-control.ts
import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";
var MODEL_CONFIG_ID = "model";
var REASONING_CONFIG_ID = "reasoning_effort";
var PROVIDER_DEFAULT_REASONING_VALUE = "";
var AcpPlusModelConfigError = class extends Error {
  /** @param message - detail preserved on the wire as invalid params. */
  constructor(message) {
    super(message);
    this.name = "AcpPlusModelConfigError";
  }
};
var AcpPlusModelControl = class {
  /**
   * @param llm - live LLM runtime supplying the provider/model catalog.
   * @param model - Agent-owned durable selection; it already falls back to the
   *   Agent's route options (deployment config or `agent-default-model`).
   */
  constructor(llm, model) {
    this.llm = llm;
    this.model = model;
  }
  tail = Promise.resolve();
  hasResolvedState = false;
  /**
   * Snapshot the selection the next accepted ACP prompt will use.
   * @returns a detached future selection, or undefined when no route is recorded.
   */
  snapshot() {
    return this.current();
  }
  /**
   * Read the route the next unprepared step will use.
   * @returns a detached selection, or undefined when the Agent has no route.
   */
  current() {
    const current = this.model.current();
    return current === void 0 ? void 0 : { ...current };
  }
  /**
   * Return the complete standard config-option state after prior mutations settle.
   * @param signal - optional catalog and exact-model cancellation.
   * @returns all current standard configuration options.
   */
  options(signal) {
    return this.serialize(async () => (await this.state(signal)).options);
  }
  /**
   * Set one advertised option and return the complete resulting option state.
   * @param configId - standard option id.
   * @param value - opaque selected value returned by a previous option state.
   * @param signal - optional catalog and exact-model cancellation.
   * @returns all standard options after the serialized mutation.
   */
  set(configId, value, signal) {
    return this.serialize(async () => {
      if (typeof value !== "string") throw new AcpPlusModelConfigError(`${configId} requires a select value`);
      const current = this.current();
      if (current === void 0) throw new AcpPlusModelConfigError("this session has no model selection");
      if (configId === MODEL_CONFIG_ID) {
        const state = await this.state(signal);
        const selected = state.choices.get(value);
        if (selected === void 0) throw new AcpPlusModelConfigError(`unknown model option: ${value}`);
        this.model.select(await this.resolveSelection(selected, signal));
      } else if (configId === REASONING_CONFIG_ID) {
        const info = await this.llm.resolveModelInfo(current.provider, current.model, signal);
        const providerDefault = value === PROVIDER_DEFAULT_REASONING_VALUE && info.reasoning?.defaultEffort === void 0;
        if (info.reasoning === void 0 || !providerDefault && !info.reasoning.efforts.some((effort) => effort.id === value)) {
          throw new AcpPlusModelConfigError(`unknown reasoning effort for ${current.provider}/${current.model}: ${value}`);
        }
        this.model.select(await this.resolveSelection({
          provider: current.provider,
          model: current.model,
          ...providerDefault ? {} : { reasoningEffort: ReasoningEffortId(value) }
        }, signal));
      } else {
        throw new AcpPlusModelConfigError(`unknown session config option: ${configId}`);
      }
      return (await this.state(signal)).options;
    });
  }
  /** Keep concurrent client mutations in receive order without wedging after rejection. */
  serialize(operation) {
    const result = this.tail.then(operation);
    this.tail = result.then(() => void 0, () => void 0);
    return result;
  }
  /** Build detached model choices and the dependent reasoning option. */
  async state(signal) {
    const selected = this.current();
    if (selected === void 0) return { choices: /* @__PURE__ */ new Map(), options: [] };
    let resolved;
    let routeAvailable = true;
    try {
      resolved = await this.resolveSelection(selected, signal);
      this.hasResolvedState = true;
    } catch (error) {
      if (!this.hasResolvedState) throw error;
      resolved = selected;
      routeAvailable = false;
    }
    const choices = /* @__PURE__ */ new Map();
    const groups = await Promise.all(this.llm.listProviders().map(async (provider) => {
      try {
        const models = await this.llm.listModels(provider.id);
        const entries = models.map((model) => {
          const choice = {
            value: modelValue(provider.id, model.id),
            selection: { provider: provider.id, model: model.id }
          };
          choices.set(choice.value, choice.selection);
          return {
            value: choice.value,
            name: model.name,
            ...model.description === void 0 ? {} : { description: model.description }
          };
        });
        return { group: provider.id, name: provider.name, options: entries };
      } catch (_providerCatalogUnavailable) {
        return { group: provider.id, name: provider.name, options: [] };
      }
    }));
    const currentValue = modelValue(resolved.provider, resolved.model);
    if (!choices.has(currentValue)) {
      choices.set(currentValue, { provider: resolved.provider, model: resolved.model });
      let group = groups.find((item) => item.group === resolved.provider);
      if (group === void 0) {
        group = { group: resolved.provider, name: resolved.provider, options: [] };
        groups.push(group);
      }
      group.options.unshift({ value: currentValue, name: resolved.model });
    }
    const options = [{
      id: MODEL_CONFIG_ID,
      name: "Model",
      category: "model",
      type: "select",
      currentValue,
      options: groups.filter((group) => group.options.length > 0)
    }];
    const info = routeAvailable ? await this.llm.resolveModelInfo(resolved.provider, resolved.model, signal) : void 0;
    if (info?.reasoning !== void 0) {
      options.push({
        id: REASONING_CONFIG_ID,
        name: "Reasoning effort",
        category: "thought_level",
        type: "select",
        currentValue: resolved.reasoningEffort === void 0 ? PROVIDER_DEFAULT_REASONING_VALUE : String(resolved.reasoningEffort),
        options: [
          ...info.reasoning.defaultEffort === void 0 ? [{ value: PROVIDER_DEFAULT_REASONING_VALUE, name: "Provider default" }] : [],
          ...info.reasoning.efforts.map((effort) => ({
            value: String(effort.id),
            name: effort.name,
            ...effort.description === void 0 ? {} : { description: effort.description }
          }))
        ]
      });
    }
    return { choices, options };
  }
  /** Validate an exact route and retain only Agent-owned selection fields. */
  async resolveSelection(selection, signal) {
    const resolved = await this.llm.resolveCallConfig(selection, signal);
    return {
      provider: resolved.provider,
      model: resolved.model,
      ...resolved.reasoningEffort === void 0 ? {} : { reasoningEffort: resolved.reasoningEffort }
    };
  }
};
function modelValue(provider, model) {
  return JSON.stringify([provider, model]);
}

// src/features/session-options.ts
var SESSION_MODE_CONFIG_ID = "mode";
var PERMISSION_CONFIG_ID = "permission";
var CONFIG_OPTION_ORDER = [
  PERMISSION_CONFIG_ID,
  SESSION_MODE_CONFIG_ID,
  REASONING_CONFIG_ID,
  MODEL_CONFIG_ID
];
var CUSTOM_PRESET = "custom";
var AcpPlusSessionOptionError = class extends Error {
  /** @param message - detail preserved on the wire as invalid params. */
  constructor(message) {
    super(message);
    this.name = "AcpPlusSessionOptionError";
  }
};
var MODE_OPTIONS = [
  {
    value: DEFAULT_MODE_ID,
    name: "Default",
    description: "Carry out the task directly."
  },
  {
    value: PLAN_MODE_ID,
    name: "Plan",
    description: "Research and present a plan before making changes."
  }
];
function modeConfigOption(ctx, agent2) {
  const planMode = ctx.get("planMode");
  if (planMode === void 0) return void 0;
  try {
    const state = planMode.get(agent2);
    const active = state.pending === true ? !state.active : state.active;
    return {
      id: SESSION_MODE_CONFIG_ID,
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: active ? PLAN_MODE_ID : DEFAULT_MODE_ID,
      options: MODE_OPTIONS.map((option) => ({ ...option }))
    };
  } catch (_unavailablePlanState) {
    return void 0;
  }
}
function permissionConfigOption(ctx, session) {
  const presets = ctx.get("permissionPresets");
  if (presets === void 0) return void 0;
  try {
    const current = presets.current(session);
    const options = presets.catalog().options.map((option) => ({
      value: option.value,
      name: option.name,
      ...option.description === void 0 ? {} : { description: option.description }
    }));
    if (!options.some((option) => option.value === current)) {
      options.push({
        value: current,
        name: current === CUSTOM_PRESET ? "Custom" : current,
        ...current === CUSTOM_PRESET ? { description: "The effective settings match no available preset." } : {}
      });
    }
    return {
      id: PERMISSION_CONFIG_ID,
      name: "Permission",
      // Custom categories are reserved for extensions unless prefixed with `_`.
      category: "_permission",
      type: "select",
      currentValue: current,
      options
    };
  } catch (_unavailablePermissionState) {
    return void 0;
  }
}
function orderConfigOptions(options) {
  const rank = new Map(CONFIG_OPTION_ORDER.map((id, index) => [id, index]));
  return [...options].sort((left, right) => (rank.get(left.id) ?? CONFIG_OPTION_ORDER.length) - (rank.get(right.id) ?? CONFIG_OPTION_ORDER.length));
}
function sessionConfigOptions(ctx, agent2) {
  return [
    modeConfigOption(ctx, agent2),
    permissionConfigOption(ctx, agent2.session)
  ].filter((option) => option !== void 0);
}
function setSessionConfigOption(ctx, agent2, configId, value) {
  if (configId === SESSION_MODE_CONFIG_ID) {
    setSessionMode(ctx, agent2, value);
    return true;
  }
  if (configId !== PERMISSION_CONFIG_ID) return false;
  const presets = ctx.get("permissionPresets");
  if (presets === void 0) return false;
  if (value === CUSTOM_PRESET) return true;
  try {
    presets.set(agent2.session, value);
  } catch (error) {
    throw new AcpPlusSessionOptionError(
      `unknown permission preset: ${value} (${error instanceof Error ? error.message : String(error)})`
    );
  }
  return true;
}

// src/updates.ts
async function assistantUpdates(ctx, session, event, options = {}) {
  const updates = [];
  for (const block of event.data.message.content) {
    if (block.type === "reasoning") {
      if (options.includeReasoning !== false && block.text.length > 0) {
        updates.push({
          sessionUpdate: "agent_thought_chunk",
          messageId: event.data.message.id,
          content: { type: "text", text: block.text }
        });
      }
      continue;
    }
    const content = await assistantBlockToAcp(ctx, block);
    if (content !== void 0) {
      updates.push({
        sessionUpdate: "agent_message_chunk",
        messageId: event.data.message.id,
        content
      });
    }
  }
  const usage = event.data.usage === void 0 ? void 0 : usageUpdate(ctx, session);
  if (usage !== void 0) updates.push(usage);
  return updates;
}
function toolCallUpdate(event) {
  const rawInput = parseToolArguments(event.data.arguments);
  const { title, kind } = toolPresentation(event.data.name, rawInput);
  return {
    sessionUpdate: "tool_call",
    toolCallId: event.data.callId,
    title,
    kind,
    status: "in_progress",
    rawInput
  };
}
function toolPresentation(name2, rawInput) {
  const args = typeof rawInput === "object" && rawInput !== null ? rawInput : {};
  const text = (...keys) => {
    for (const key of keys) {
      const value = args[key];
      if (typeof value === "string" && value.trim() !== "") return value;
    }
    return void 0;
  };
  switch (name2) {
    case "bash":
    case "pwsh":
      return { title: text("command") ?? name2, kind: "execute" };
    case "read":
    case "read_image":
      return { title: text("path", "file_path") ?? name2, kind: "read" };
    case "write":
    case "edit":
      return { title: text("path", "file_path") ?? name2, kind: "edit" };
    case "glob":
    case "grep":
      return { title: text("pattern", "query") ?? name2, kind: "search" };
    case "web_fetch":
      return { title: text("url") ?? name2, kind: "fetch" };
    case "web_search":
      return { title: text("query") ?? name2, kind: "fetch" };
    default:
      return { title: name2, kind: "other" };
  }
}
async function toolResultUpdate(ctx, event) {
  const message = event.data.message;
  const content = [];
  for (const block of message.content) {
    const converted = await assistantBlockToAcp(ctx, block);
    if (converted !== void 0) content.push({ type: "content", content: converted });
  }
  return {
    sessionUpdate: "tool_call_update",
    toolCallId: message.toolCallId,
    status: message.isError === true ? "failed" : "completed",
    content
  };
}
function usageUpdate(ctx, session) {
  const size = session.requestContext()?.contextWindow;
  const meter = ctx.get("tokenMeter");
  if (size === void 0 || meter === void 0) return void 0;
  return {
    sessionUpdate: "usage_update",
    used: meter.measure(session).totalTokens,
    size
  };
}
var TODO_PLAN_ID = "plan";
function todoPlanUpdate(todos, planOperations = true) {
  const entries = todos.map((todo) => ({
    content: todo.content,
    priority: "medium",
    status: todo.status
  }));
  if (!planOperations) return { sessionUpdate: "plan", entries };
  if (entries.length === 0) return { sessionUpdate: "plan_removed", planId: TODO_PLAN_ID };
  return {
    sessionUpdate: "plan_update",
    plan: { type: "items", planId: TODO_PLAN_ID, entries }
  };
}
function todoPlanClear(planOperations = true) {
  return planOperations ? { sessionUpdate: "plan_removed", planId: TODO_PLAN_ID } : { sessionUpdate: "plan", entries: [] };
}
function parseToolArguments(value) {
  try {
    return JSON.parse(value);
  } catch (_invalidModelJson) {
    return value;
  }
}

// src/features/session-load.ts
var REPLAY_SESSION = { requestContext: () => void 0 };
async function replaySession(ctx, sessionId, notify, signal, projection = {}) {
  const options = signal === void 0 ? void 0 : { signal };
  const handle = await ctx.sessionPersistence.open(sessionId, "read", options);
  let events;
  try {
    events = (await handle.read(0, void 0, options)).events;
  } catch (error) {
    try {
      await handle.close();
    } catch {
    }
    throw error;
  }
  await handle.close();
  let planShown = false;
  for (const event of events) {
    signal?.throwIfAborted();
    if (event.type === "assistant/message") {
      for (const update of await assistantUpdates(ctx, REPLAY_SESSION, event)) {
        await notify({ sessionId, update });
      }
    } else if (event.type === "tool/call") {
      await notify({ sessionId, update: toolCallUpdate(event) });
    } else if (event.type === "tool/result") {
      await notify({ sessionId, update: await toolResultUpdate(ctx, event) });
    } else if (event.type === "todo/write") {
      planShown = event.data.todos.length > 0;
      await notify({ sessionId, update: todoPlanUpdate(event.data.todos, projection.planUpdates === true) });
    } else if (event.type === "turn/start" && planShown) {
      planShown = false;
      await notify({ sessionId, update: todoPlanClear(projection.planUpdates === true) });
    }
  }
}

// src/features/steering.ts
var STEERING_METHOD = "_session/steering";
function steeringInitializeMeta() {
  return { steering: { supported: true } };
}
function parseSteeringRequest(params) {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw new Error("_session/steering params must be an object");
  }
  return params;
}
function steeringText(prompt) {
  if (!Array.isArray(prompt) || prompt.length === 0) return void 0;
  const texts = [];
  for (const block of prompt) {
    if (typeof block !== "object" || block === null) return void 0;
    const { type, text: text2 } = block;
    if (type !== "text" || typeof text2 !== "string") return void 0;
    texts.push(text2);
  }
  const text = texts.join("");
  return text.trim() === "" ? void 0 : text;
}

// src/mcp.ts
import { createHash } from "node:crypto";
import { validateHeaderName, validateHeaderValue } from "node:http";
import { isAbsolute as isAbsolute2 } from "node:path";
import * as McpClient from "@deepseek-ai/dsh-mcp-client";
var VALID_SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/;
var AcpPlusMcpConfigError = class extends Error {
  /** @param message - detail preserved on the wire as invalid params. */
  constructor(message) {
    super(message);
    this.name = "AcpPlusMcpConfigError";
  }
};
async function mountAcpMcpServers(agentCtx, servers, sessionCwd) {
  const configs = resolveMcpConfigs(servers, sessionCwd);
  for (const config of configs) await agentCtx.plugin(McpClient, config);
}
function resolveMcpConfigs(servers, sessionCwd) {
  const names = /* @__PURE__ */ new Set();
  return servers.map((server, index) => {
    const serverName = normalizeServerName(server.name);
    if (names.has(serverName)) {
      throw new AcpPlusMcpConfigError(`mcpServers contains duplicate normalized name: ${serverName}`);
    }
    names.add(serverName);
    if (!("type" in server)) {
      if (!isAbsolute2(server.command)) {
        throw new AcpPlusMcpConfigError(`mcpServers[${index}].command must be an absolute path`);
      }
      const env = entriesToRecord(server.env, `mcpServers[${index}].env`, "environment");
      const config = validateClientConfig(index, () => McpClient.Config({
        transport: "stdio",
        serverName,
        command: server.command,
        args: server.args,
        env,
        cwd: sessionCwd,
        failOnStartupError: true
      }));
      return { ...config, env };
    }
    if (server.type === "http") {
      assertHttpUrl(server.url, `mcpServers[${index}].url`);
      const headers = entriesToRecord(server.headers, `mcpServers[${index}].headers`, "header");
      const config = validateClientConfig(index, () => McpClient.Config({
        transport: "streamable-http",
        serverName,
        url: server.url,
        headers,
        failOnStartupError: true
      }));
      return { ...config, headers };
    }
    throw new AcpPlusMcpConfigError(`mcpServers[${index}] transport ${server.type} is not supported`);
  });
}
function entriesToRecord(entries, field, kind) {
  const result = /* @__PURE__ */ Object.create(null);
  const names = /* @__PURE__ */ new Set();
  for (const entry of entries) {
    if (kind === "header") {
      try {
        validateHeaderName(entry.name);
        validateHeaderValue(entry.name, entry.value);
      } catch (_invalidHeader) {
        throw new AcpPlusMcpConfigError(`${field} contains an invalid header entry`);
      }
    } else if (entry.name.length === 0 || entry.name.includes("=") || entry.name.includes("\0") || entry.value.includes("\0")) {
      throw new AcpPlusMcpConfigError(`${field} contains an invalid environment entry`);
    }
    const identity = kind === "header" ? entry.name.toLowerCase() : entry.name;
    if (names.has(identity)) throw new AcpPlusMcpConfigError(`${field} contains duplicate name: ${entry.name}`);
    names.add(identity);
    result[entry.name] = entry.value;
  }
  return result;
}
function normalizeServerName(name2) {
  if (name2.trim().length === 0 || /[\u0000-\u001f\u007f]/.test(name2)) {
    throw new AcpPlusMcpConfigError("mcpServers contains an invalid server name");
  }
  if (VALID_SERVER_NAME.test(name2)) return name2;
  const slug = name2.normalize("NFKD").replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 20) || "server";
  const digest = createHash("sha256").update(name2).digest("hex").slice(0, 8);
  return `${slug}_${digest}`.slice(0, 32);
}
function assertHttpUrl(value, field) {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("unsupported protocol");
  } catch (_invalidUrl) {
    throw new AcpPlusMcpConfigError(`${field} must be an absolute HTTP(S) URL`);
  }
}
function validateClientConfig(index, parse) {
  try {
    return parse();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new AcpPlusMcpConfigError(`mcpServers[${index}] is invalid: ${detail}`);
  }
}

// src/sessions.ts
import {
  RequestError
} from "@agentclientprotocol/sdk";
import { installModelSelection } from "@deepseek-ai/dsh-agent";
import { createUserMessage as createUserMessage2, errorChain } from "@deepseek-ai/dsh-llm";
import { randomUUID } from "node:crypto";

// src/codec.ts
function turnEndToStopReason(reason) {
  switch (reason.kind) {
    case "completed":
      return "end_turn";
    case "max-tokens":
      return "max_tokens";
    // `cancelled` is reserved for explicit client cancellation (`session/cancel`)
    // and disposal, both settled out of band; a turn aborted by a hook or
    // another owner is ordinary quiescence and reports `end_turn`.
    case "aborted":
      return "end_turn";
    case "interrupted":
      return "cancelled";
    case "blocked":
    case "error":
      return "end_turn";
    // TurnEndReason is merge-extensible; seed-only variants (`forked`) never
    // end an ACP prompt turn, so every remaining member is ordinary quiescence.
    default:
      return "end_turn";
  }
}

// src/features/commands.ts
var parseCommand;
async function availableCommands(ctx, agent2) {
  const commands = ctx.get("commands");
  const available = commands === void 0 ? [] : commands.list(agent2).map((descriptor) => ({
    name: descriptor.name,
    description: descriptor.description,
    ...descriptor.input === void 0 ? {} : { input: { hint: descriptor.input.hint } }
  }));
  const skills = ctx.get("skills");
  if (skills === void 0) return available;
  try {
    const catalog = await skills.list({
      scope: agent2,
      ...agent2.session.header.cwd === void 0 ? {} : { cwd: agent2.session.header.cwd }
    });
    for (const skill of catalog) {
      if (!skill.invocation.userInvocable) continue;
      const name2 = skillCommandName(skill.name);
      if (available.some((command) => command.name === name2)) continue;
      available.push({ name: name2, description: skill.description });
    }
  } catch (error) {
    ctx.logger.warn(`acp-plus: skill command discovery failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return available;
}
function promptCommandLine(prompt) {
  if (prompt.length === 0) return void 0;
  let text = "";
  for (const block of prompt) {
    if (block.type !== "text") return void 0;
    text += block.text;
  }
  const line = text.trimStart();
  return line.startsWith("/") ? line : void 0;
}
async function parseSlashCommand(line) {
  if (parseCommand === void 0) {
    parseCommand = (await import("@deepseek-ai/dsh-commands")).parseCommand;
  }
  const parsed = parseCommand(line);
  return parsed === void 0 ? void 0 : { name: parsed.name, line };
}
function commandRunUpdate(event) {
  return {
    sessionUpdate: "user_message_chunk",
    content: { type: "text", text: `/${event.data.name}${event.data.args ?? ""}` }
  };
}
function commandDoneUpdate(event) {
  const text = event.data.text;
  if (text === void 0 || text.length === 0) return void 0;
  return { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
}

// src/features/workspace-roots.ts
import { basename, resolve as resolve2 } from "node:path";
var WORKSPACE_ROOTS_SECTION = "acp-plus:workspace-roots";
var WORKSPACE_ROOTS_ORDER = 950;
var PATH_ARGUMENT_KEYS = ["file_path", "path", "workdir", "cwd"];
var ALIAS_PATH = /^@([A-Za-z0-9][A-Za-z0-9._-]*)(?:\/(.*))?$/s;
function aliasBase(path) {
  const base = basename(path).normalize("NFKD").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[._-]+|[._-]+$/g, "").toLowerCase();
  return base.length === 0 ? "root" : base;
}
function buildWorkspaceRoots(directories) {
  const used = /* @__PURE__ */ new Set();
  return [...directories].sort((left, right) => left < right ? -1 : left > right ? 1 : 0).map((path) => {
    const base = aliasBase(path);
    let alias = base;
    for (let suffix = 2; used.has(alias); suffix += 1) alias = `${base}-${suffix}`;
    used.add(alias);
    return { alias, path };
  });
}
function expandWorkspacePath(path, roots) {
  const match = ALIAS_PATH.exec(path);
  if (match === null) return path;
  const root = roots.find((candidate) => candidate.alias === match[1]);
  if (root === void 0) return path;
  const rest = match[2];
  return rest === void 0 || rest.length === 0 ? root.path : resolve2(root.path, rest);
}
function expandToolArguments(args, roots) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return args;
  const source = args;
  let next;
  for (const key of PATH_ARGUMENT_KEYS) {
    const value = source[key];
    if (typeof value !== "string") continue;
    const expanded = expandWorkspacePath(value, roots);
    if (expanded === value) continue;
    next ??= { ...source };
    next[key] = expanded;
  }
  return next ?? args;
}
function codeSpan(value) {
  const longest = Math.max(0, ...Array.from(value.matchAll(/`+/g), (match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${value}${fence}`;
}
function tableCell(value) {
  return codeSpan(value.replace(/[\r\n\t]+/g, " ").replace(/\|/g, "\\|"));
}
function accessLabel(mode) {
  switch (mode) {
    case "workspace-write":
      return "read; write/edit pre-approved";
    case "read-only":
      return "read-only";
    case "danger-full-access":
      return "read-write";
    default:
      return "per session policy";
  }
}
function writesSection(mode) {
  switch (mode) {
    case "read-only":
      return "This session's standing sandbox policy is `read-only`. Reads and searches are allowed in every listed root; writes and mutating shell commands are not pre-approved anywhere and still ask the client. When a write target is ambiguous, ask instead of guessing.";
    case "danger-full-access":
      return "This session's standing sandbox policy is `danger-full-access`; the sandbox does not restrict writes to the listed roots. Prefer the root that owns the file, and do not treat that standing policy as permission to edit unrelated paths. When a write target is ambiguous, ask instead of guessing.";
    case "workspace-write":
      return 'Write only to roots whose Access column permits writes. Additional roots are not a blanket write grant: under `workspace-write`, a `write` or `edit` inside a declared root still goes through one containment-checked escalation, and the bridge pre-approves it only when the resolved target is inside a declared root. On such a call, include `sandbox_permissions="danger-full-access"` and a one-sentence justification. Bash writes, paths outside every declared root, and every write in a `read-only` session still ask the client. When a write target is ambiguous, ask instead of guessing.';
    default:
      return "The session's sandbox policy is resolved per call. Writes may still ask the client; only roots marked writable in the Access column are intended targets. When a write target is ambiguous, ask instead of guessing.";
  }
}
function rootMap(roots, mode, routing) {
  if (!routing) {
    return [
      "| Absolute path | Access |",
      "|---------------|--------|",
      ...roots.map((root) => `| ${tableCell(root.path)} | ${accessLabel(mode)} |`)
    ].join("\n");
  }
  return [
    "| Alias | Absolute path | Access |",
    "|-------|---------------|--------|",
    ...roots.map((root) => `| ${tableCell(root.alias)} | ${tableCell(root.path)} | ${accessLabel(mode)} |`)
  ].join("\n");
}
function routingSection(roots, routing) {
  if (!routing) {
    return "Use absolute paths for the additional roots. Relative paths resolve against the current working directory. This session does not rewrite `@alias/` prefixes.";
  }
  const example = roots[0];
  const lines = [
    "The shipped file tools (`read`, `read_image`, `write`, `edit`, `grep`, `glob`) and `bash` accept an `@alias/` prefix on their top-level path argument (`file_path`, `path`, `workdir`, or `cwd`). The bridge expands it before the tool runs."
  ];
  if (example !== void 0) {
    lines.push("", `- \`@${example.alias}/relative/path\` resolves to \`${resolve2(example.path, "relative/path")}\`.`);
  }
  lines.push(
    "",
    "Without a prefix, relative paths resolve against the current working directory. Absolute paths work unchanged. Do not use `@alias/` inside a bash command string: only the `workdir` argument is expanded."
  );
  return lines.join("\n");
}
function workspaceRootsPrompt(cwd, roots, mode, promptMode) {
  const routing = promptMode === "routing";
  return [
    "## Multi-root workspace",
    "This session operates across its primary working directory plus the additional roots in the root map. Treat them as one logical workspace; no listed root is subordinate to another.",
    `Current working directory: ${codeSpan(cwd)}`,
    "### Root map",
    rootMap(roots, mode, routing),
    "### Path routing",
    routingSection(roots, routing),
    "### When to use which root",
    [
      "- If the user names a project, component, or file that clearly belongs to one root, route there directly.",
      "- If the target is ambiguous, ask the user which root before writing.",
      "- Before editing a root for the first time in a session, read that root's `AGENTS.md` or `CLAUDE.md` if present. If absent, fall back to the default root's file. Do not infer one root's conventions from another without checking. These files are not injected automatically."
    ].join("\n"),
    "### Writes and scope",
    writesSection(mode)
  ].join("\n\n");
}
function sandboxMode(ctx, agent2) {
  try {
    return ctx.get("sandboxPolicy")?.resolve({ session: agent2.session }).mode;
  } catch (_unresolvablePolicy) {
    return void 0;
  }
}
function registerWorkspaceRoots(agentCtx, agent2, directories, promptMode) {
  if (directories.length === 0 || promptMode === "off") return [];
  const roots = buildWorkspaceRoots(directories);
  const systemPrompt = agentCtx.get("systemPrompt");
  if (systemPrompt !== void 0) {
    systemPrompt.section({
      name: WORKSPACE_ROOTS_SECTION,
      order: WORKSPACE_ROOTS_ORDER,
      // Paths may contain `{{…}}`; never let prompt interpolation reinterpret them.
      interpolate: false,
      text: () => {
        const cwd = agentCtx.get("workingDirectory")?.get(agent2.session) ?? agent2.session.header.cwd ?? process.cwd();
        return workspaceRootsPrompt(cwd, roots, sandboxMode(agentCtx, agent2), promptMode);
      }
    });
  }
  if (promptMode === "routing") {
    agentCtx.on("tools/execute", (exec, next) => {
      const expanded = expandToolArguments(exec.arguments, roots);
      if (expanded !== exec.arguments) {
        Object.assign(exec, { arguments: expanded });
      }
      return next();
    });
  }
  return promptMode === "routing" ? roots : [];
}

// src/sessions.ts
function invalidParams(detail) {
  return RequestError.invalidParams(void 0, detail);
}
function internalError(detail) {
  return RequestError.internalError(void 0, detail);
}
function parseToolArguments2(value) {
  try {
    return JSON.parse(value);
  } catch (_invalidModelJson) {
    return void 0;
  }
}
var AcpPlusSession = class _AcpPlusSession {
  constructor(ctx, handle, modelControl, additionalDirectories, workspaceRoots, notify, planUpdates) {
    this.ctx = ctx;
    this.notify = notify;
    this.planUpdates = planUpdates;
    this.agent = handle.agent;
    this.modelControl = modelControl;
    this.additionalDirectories = additionalDirectories;
    this.workspaceRoots = workspaceRoots;
    this.disposeAgent = () => handle.dispose();
  }
  /** The exact top-level Agent owned by this ACP session. */
  agent;
  modelControl;
  outputTail = Promise.resolve();
  /** Last published usage reading, so periodic refreshes do not spam the client. */
  lastUsageSnapshot;
  /** Last published session title, so repeated title events emit once. */
  lastTitleSnapshot;
  /** Whether the client currently shows a plan this session published. */
  planShown = false;
  /** Whether the current model attempt streamed reasoning to the client already. */
  streamedReasoning = false;
  inflight;
  closing;
  /** One config-option snapshot is in flight; later changes coalesce into another. */
  configPublishPending = false;
  configPublishDirty = false;
  /** Last delivered option state, so multi-event knob changes emit once. */
  configOptionsSnapshot = "";
  /** Current slash-command execution, aborted by session cancellation or close. */
  commandAbort;
  /** Model-supplied arguments of in-flight tool calls, for escalation checks. */
  toolCalls = /* @__PURE__ */ new Map();
  /** Client-declared additional workspace roots, canonical and deduplicated. */
  additionalDirectories;
  /** Alias-to-root mapping used for prompt routing and approval containment. */
  workspaceRoots;
  disposeAgent;
  /**
   * Compose a fresh Agent and all requested MCP clients before publication.
   * @param ctx - plugin context carrying the agent factory, LLM, and persistence.
   * @param options - fresh identity, workspace, route, MCP, and notifier.
   * @returns the fully composed per-session module.
   */
  static async create(ctx, options) {
    let workspaceRoots = [];
    const handle = await ctx.agents.create({
      sessionId: options.sessionId,
      meta: {
        cwd: options.cwd,
        ...options.agentPreset === void 0 ? {} : { agentPreset: options.agentPreset }
      },
      agentOptions: options.agentOptions,
      signal: options.signal,
      setup: async (agentCtx, agent2) => {
        installModelSelection(agentCtx);
        if (options.agentPreset !== void 0) {
          await mountAgentPreset(ctx, agentCtx, options.agentPreset);
        }
        workspaceRoots = registerWorkspaceRoots(
          agentCtx,
          agent2,
          options.additionalDirectories,
          options.workspacePrompt
        );
        await mountAcpMcpServers(agentCtx, options.mcpServers, options.cwd);
      }
    });
    return new _AcpPlusSession(
      ctx,
      handle,
      new AcpPlusModelControl(ctx.llm, handle.agent.model),
      options.additionalDirectories,
      workspaceRoots,
      options.notify,
      options.planUpdates === true
    );
  }
  /**
   * Restore a persisted Agent and compose the request's fresh MCP connections.
   * @param ctx - plugin context carrying the agent factory, LLM, and persistence.
   * @param options - persisted identity, workspace, fallback route, MCP, and notifier.
   * @returns the restored per-session module.
   */
  static async resume(ctx, options) {
    let workspaceRoots = [];
    const handle = await ctx.agents.resume({
      resumeSessionId: options.sessionId,
      agentOptions: options.agentOptions,
      signal: options.signal,
      setup: async (agentCtx, agent2) => {
        installModelSelection(agentCtx);
        const persistedPreset = agent2.session.header.agentPreset;
        if (persistedPreset !== void 0) {
          await mountAgentPreset(ctx, agentCtx, persistedPreset);
        }
        workspaceRoots = registerWorkspaceRoots(
          agentCtx,
          agent2,
          options.additionalDirectories,
          options.workspacePrompt
        );
        await mountAcpMcpServers(agentCtx, options.mcpServers, options.cwd);
      }
    });
    return new _AcpPlusSession(
      ctx,
      handle,
      new AcpPlusModelControl(ctx.llm, handle.agent.model),
      options.additionalDirectories,
      workspaceRoots,
      options.notify,
      options.planUpdates === true
    );
  }
  /**
   * Whether this module owns an exact Agent reference.
   * @param agent - Agent observed on a scoped runtime event.
   * @returns true only for this session's owned Agent.
   */
  owns(agent2) {
    return this.agent === agent2;
  }
  /**
   * Whether this module owns an exact Session reference.
   * @param session - Session observed on a durable event.
   * @returns true only for this session's owned Session.
   */
  ownsSession(session) {
    return this.agent.session === session;
  }
  /**
   * Return the complete standard model configuration state.
   * @param signal - optional request cancellation.
   * @returns every advertised configuration option.
   */
  async configOptions(signal) {
    this.assertActive();
    const modelOptions = await this.modelControl.options(signal);
    return orderConfigOptions([...modelOptions, ...sessionConfigOptions(this.ctx, this.agent)]);
  }
  /**
   * Apply one standard configuration option to later ACP turns.
   * @param configId - advertised standard option id.
   * @param value - selected standard option value.
   * @param signal - optional request cancellation.
   * @returns the complete resulting option state.
   */
  async setConfig(configId, value, signal) {
    this.assertActive();
    if (typeof value !== "string") throw new AcpPlusSessionOptionError(`${configId} requires a select value`);
    if (setSessionConfigOption(this.ctx, this.agent, configId, value)) return this.configOptions(signal);
    await this.modelControl.set(configId, value, signal);
    return this.configOptions(signal);
  }
  /** Publish the current command and skill list to this session's client. */
  async publishCommands() {
    if (this.ctx.get("commands") === void 0 && this.ctx.get("skills") === void 0) return;
    try {
      const availableCommandsForAgent = await availableCommands(this.ctx, this.agent);
      this.enqueue(() => this.notify({
        sessionId: this.agent.session.id,
        update: { sessionUpdate: "available_commands_update", availableCommands: availableCommandsForAgent }
      }));
    } catch (error) {
      this.ctx.logger.warn(`acp-plus: command publication failed: ${errorChain(error)}`);
    }
  }
  /**
   * Read the complete ACP mode state for this session.
   * @returns current mode id plus every mode this deployment offers, or undefined.
   */
  modeState() {
    return sessionModeState(this.ctx, this.agent.session);
  }
  /**
   * Apply one requested ACP mode to this session's agent.
   * @param modeId - requested ACP mode id.
   */
  setMode(modeId) {
    this.assertActive();
    setSessionMode(this.ctx, this.agent, modeId);
    this.configChanged();
  }
  /** Publish the complete option state after a session-owned control changes. */
  configChanged() {
    if (this.closing !== void 0) return;
    if (this.configPublishPending) {
      this.configPublishDirty = true;
      return;
    }
    void this.publishConfigOptions();
  }
  /** Resolve topology state off-chain, then serialize its notification without blocking execution updates. */
  topologyChanged() {
    this.configChanged();
  }
  /** Re-read model and session options, then publish one complete update. */
  async publishConfigOptions() {
    if (this.closing !== void 0) return;
    this.configPublishPending = true;
    try {
      const configOptions = await this.configOptions();
      if (this.closing !== void 0) return;
      const snapshot = JSON.stringify(configOptions);
      if (snapshot === this.configOptionsSnapshot) return;
      this.configOptionsSnapshot = snapshot;
      this.enqueue(() => this.notify({
        sessionId: this.agent.session.id,
        update: { sessionUpdate: "config_option_update", configOptions }
      }));
    } catch (error) {
      if (this.closing === void 0) {
        this.ctx.logger.warn(`acp-plus: config-option update failed: ${errorChain(error)}`);
      }
    } finally {
      this.configPublishPending = false;
      if (this.configPublishDirty) {
        this.configPublishDirty = false;
        this.configChanged();
      }
    }
  }
  /**
   * Admit, enqueue, and settle one prompt at whole-Agent quiescence.
   * @param params - standard ACP prompt request for this session.
   * @param imageEnabled - connection capability advertised at initialization.
   * @param requestSignal - JSON-RPC request cancellation signal.
   * @returns the correlated standard stop reason after ordered updates drain.
   */
  async prompt(params, imageEnabled, requestSignal) {
    const started = await this.startPrompt(params, imageEnabled, requestSignal);
    return { stopReason: await started.completion };
  }
  /**
   * Admit one prompt and return once its user message is inserted.
   *
   * Separate from {@link prompt} for ACP v2, where `session/prompt`
   * acknowledges insertion with the user `messageId` and the turn completes
   * later through `state_update`. `completion` settles with the same stop
   * reason the v1 handler returns; an admission failure throws before a
   * message exists, so the request can still be answered with an error.
   * @param params - standard ACP prompt request for this session.
   * @param imageEnabled - connection capability advertised at initialization.
   * @param requestSignal - JSON-RPC request cancellation signal.
   * @param options - `commands: false` keeps slash lines as ordinary prompts
   *   (v2 answers a command with the user `messageId` it does not have).
   * @returns the inserted message id, when admission won the race, and the
   *   turn's completion promise.
   */
  async startPrompt(params, imageEnabled, requestSignal, options = {}) {
    this.assertActive();
    const commandLine = options.commands === false ? void 0 : promptCommandLine(params.prompt);
    if (commandLine !== void 0) {
      const command = await parseSlashCommand(commandLine);
      if (command !== void 0 && this.ctx.get("commands")?.find(this.agent, command.name) !== void 0) {
        const executed = await this.executeCommand(command.line, requestSignal);
        return { completion: Promise.resolve(executed.stopReason) };
      }
    }
    if (this.inflight !== void 0) throw invalidParams("a prompt is already in flight for this session");
    const completion = Promise.withResolvers();
    const admission = Promise.withResolvers();
    const admissionController = new AbortController();
    const inflight = {
      resolve: completion.resolve,
      reject: completion.reject,
      messageId: void 0,
      messageQueued: false,
      turn: void 0,
      endReason: void 0,
      admissionDone: admission.promise,
      finishAdmission: admission.resolve,
      admissionController,
      cancelRequested: false,
      settlementStarted: false,
      outputError: void 0,
      agentError: void 0
    };
    this.inflight = inflight;
    const onRequestAbort = () => {
      this.cancelPrompt("ACP prompt request cancelled");
    };
    const cleanup = () => {
      requestSignal?.removeEventListener("abort", onRequestAbort);
    };
    requestSignal?.addEventListener("abort", onRequestAbort, { once: true });
    if (requestSignal?.aborted === true) onRequestAbort();
    try {
      let admissionFailure;
      const promptSelection = this.modelControl.snapshot();
      try {
        if (this.ctx.agents.get(this.agent.id) !== this.agent) {
          throw internalError("prompt was not queued: the agent was disposed outside the bridge");
        }
        const content = await admitAcpPrompt(
          this.ctx,
          promptSelection,
          params.prompt,
          imageEnabled,
          admissionController.signal
        );
        admissionController.signal.throwIfAborted();
        if (this.ctx.agents.get(this.agent.id) !== this.agent) {
          throw internalError("prompt was not queued: the agent was disposed outside the bridge");
        }
        const message = createUserMessage2({
          content,
          source: { kind: "user" }
        });
        inflight.messageId = message.id;
        inflight.messageQueued = true;
        try {
          this.agent.followup(message);
        } catch (error) {
          inflight.messageQueued = false;
          throw error;
        }
      } catch (error) {
        admissionFailure = error;
      } finally {
        inflight.finishAdmission();
      }
      if (inflight.cancelRequested) {
        this.settleAfterQuiescence(inflight);
        completion.promise.then(cleanup, cleanup);
        return {
          ...inflight.messageId === void 0 ? {} : { messageId: inflight.messageId },
          completion: completion.promise
        };
      }
      if (admissionFailure !== void 0) {
        this.inflight = void 0;
        cleanup();
        if (admissionFailure instanceof AcpPlusContentError) {
          throw admissionFailure.kind === "invalid" ? invalidParams(admissionFailure.message) : internalError(admissionFailure.message);
        }
        if (admissionFailure instanceof RequestError) throw admissionFailure;
        throw internalError(`prompt was not queued: ${admissionFailure.message}`);
      }
      this.settleAfterQuiescence(inflight);
      completion.promise.then(cleanup, cleanup);
      return {
        ...inflight.messageId === void 0 ? {} : { messageId: inflight.messageId },
        completion: completion.promise
      };
    } catch (error) {
      cleanup();
      throw error;
    }
  }
  /** Cancel the active prompt, or autonomous work when no ACP prompt exists. */
  cancel() {
    const inflight = this.inflight;
    this.cancelPrompt("ACP prompt cancelled");
    if (inflight === void 0) this.agent.cancel({ kind: "user" });
    this.commandAbort?.abort(new Error("ACP session cancelled"));
  }
  /**
   * Inject one client steer into the live turn at its next step boundary.
   * @param text - steering text already validated by the feature module.
   * @returns true when a live ACP prompt consumed it; false when the session
   *   is idle, cancelling, or otherwise not running, so the caller answers
   *   `promptRequired` instead of waking an untracked turn.
   */
  steer(text) {
    const inflight = this.inflight;
    if (inflight === void 0 || inflight.cancelRequested || this.agent.status !== "running") return false;
    this.agent.steer(createUserMessage2({
      content: [{ type: "text", text }],
      source: { kind: "user" }
    }));
    return true;
  }
  /**
   * Process one durable event and enqueue its standard ACP projections.
   * @param session - exact event-owning Session.
   * @param event - committed durable event.
   */
  onSessionEvent(session, event) {
    if (event.type === "tool/call") {
      this.toolCalls.set(String(event.data.callId), {
        name: event.data.name,
        arguments: parseToolArguments2(event.data.arguments)
      });
    } else if (event.type === "tool/result") {
      this.toolCalls.delete(String(event.data.message.toolCallId));
    }
    try {
      if (event.type === "assistant/message") {
        const inflight = this.inflight?.turn === event.data.turn ? this.inflight : void 0;
        if (event.data.usage !== void 0) {
          const usage = usageUpdate(this.ctx, session);
          if (usage !== void 0) this.lastUsageSnapshot = JSON.stringify(usage);
        }
        const includeReasoning = !this.streamedReasoning;
        this.streamedReasoning = false;
        const previous = this.outputTail;
        const delivery = previous.then(async () => {
          for (const update of await assistantUpdates(this.ctx, session, event, { includeReasoning })) {
            if (update.sessionUpdate === "usage_update") this.lastUsageSnapshot = JSON.stringify(update);
            await this.notify({ sessionId: this.agent.session.id, update });
          }
        });
        this.outputTail = delivery.catch((error) => {
          const failure = error;
          if (inflight !== void 0) inflight.outputError ??= failure;
          this.ctx.logger.warn(`acp-plus: assistant output conversion failed: ${errorChain(error)}`);
        });
      } else if (event.type === "tool/call") {
        this.enqueue(() => this.notify({ sessionId: this.agent.session.id, update: toolCallUpdate(event) }));
      } else if (event.type === "todo/write") {
        this.planShown = event.data.todos.length > 0;
        this.enqueue(() => this.notify({
          sessionId: this.agent.session.id,
          update: todoPlanUpdate(event.data.todos, this.planUpdates)
        }));
      } else if (event.type === "turn/start") {
        if (this.planShown) {
          this.planShown = false;
          this.enqueue(() => this.notify({
            sessionId: this.agent.session.id,
            update: todoPlanClear(this.planUpdates)
          }));
        }
      } else if (event.type === "tool/result") {
        this.enqueue(async () => this.notify({
          sessionId: this.agent.session.id,
          update: await toolResultUpdate(this.ctx, event)
        }));
      } else if (event.type === "command/run") {
        this.enqueue(() => this.notify({ sessionId: this.agent.session.id, update: commandRunUpdate(event) }));
      } else if (event.type === "command/done") {
        const update = commandDoneUpdate(event);
        if (update !== void 0) {
          this.enqueue(() => this.notify({ sessionId: this.agent.session.id, update }));
        }
        this.publishUsage();
      } else if (event.type === "plan/mode") {
        this.enqueue(() => this.notify({
          sessionId: this.agent.session.id,
          update: {
            sessionUpdate: "current_mode_update",
            currentModeId: event.data.active ? PLAN_MODE_ID : DEFAULT_MODE_ID
          }
        }));
        this.configChanged();
      } else if (event.type === "permission/preset" || event.type === "sandbox/mode" || event.type === "approval/policy") {
        this.configChanged();
      }
    } finally {
      const inflight = this.inflight;
      if (inflight !== void 0 && event.type === "turn/end" && inflight.turn === event.data.turn) {
        inflight.endReason = event.data.reason;
      }
      if (event.type === "turn/end") {
        this.streamedReasoning = false;
        this.publishUsage();
      }
    }
  }
  /**
   * Publish the current context reading after events that can change it but
   * carry no assistant usage sample (notably manual or automatic compaction).
   * Identical consecutive readings are suppressed; the client keeps its last
   * value instead of receiving a redundant update.
   */
  publishUsage() {
    if (this.closing !== void 0) return;
    const update = usageUpdate(this.ctx, this.agent.session);
    if (update === void 0) return;
    const snapshot = JSON.stringify(update);
    if (snapshot === this.lastUsageSnapshot) return;
    this.lastUsageSnapshot = snapshot;
    this.enqueue(() => this.notify({ sessionId: this.agent.session.id, update }));
  }
  /**
   * Forward one main model attempt's reasoning to the client as it streams.
   *
   * The durable assistant message is the replay source, but some providers
   * commit reasoning with empty text (encrypted or response-summary reasoning),
   * and even when text is kept it only arrives at step end. Streaming the live
   * deltas gives ACP clients the same thinking the harness UIs show, and the
   * matching committed block is skipped so the thought is not duplicated.
   * @param stream - the model attempt's chunks, yielded unchanged.
   * @returns the same chunks, in order.
   */
  async *observeReasoning(stream) {
    const attemptId = randomUUID();
    let pending = "";
    let timer;
    const flush = () => {
      if (timer !== void 0) {
        clearTimeout(timer);
        timer = void 0;
      }
      if (pending.length === 0) return;
      const text = pending;
      pending = "";
      if (this.closing !== void 0) return;
      this.enqueue(() => this.notify({
        sessionId: this.agent.session.id,
        update: {
          sessionUpdate: "agent_thought_chunk",
          messageId: attemptId,
          content: { type: "text", text }
        }
      }));
    };
    try {
      for await (const chunk of stream) {
        if (chunk.type === "reasoning-delta") {
          if (chunk.text.length > 0) {
            this.streamedReasoning = true;
            pending += chunk.text;
            if (pending.length >= 320) flush();
            else if (timer === void 0) timer = setTimeout(flush, 35);
          }
        } else if (chunk.type === "finish") {
          flush();
        }
        yield chunk;
      }
    } finally {
      flush();
    }
  }
  /**
   * Publish the session's current title as a standard `session_info_update`.
   * ACP clients that render thread names (Zed's session list) update in place;
   * identical consecutive titles are suppressed so a repeated title event does
   * not spam the client.
   * @param title - normalized title, or null to clear it.
   * @param updatedAt - epoch-millisecond activity timestamp, when known.
   */
  publishSessionInfo(title, updatedAt) {
    if (this.closing !== void 0) return;
    const snapshot = JSON.stringify([title, updatedAt]);
    if (snapshot === this.lastTitleSnapshot) return;
    this.lastTitleSnapshot = snapshot;
    this.enqueue(() => this.notify({
      sessionId: this.agent.session.id,
      update: {
        sessionUpdate: "session_info_update",
        title,
        ...updatedAt === void 0 ? {} : { updatedAt: new Date(updatedAt).toISOString() }
      }
    }));
  }
  /**
   * Correlate an accepted user message with its Agent turn.
   * @param message - claimed durable inbox message.
   * @param turn - allocated Agent turn.
   */
  onInboxClaimed(message, turn) {
    if (this.inflight !== void 0 && this.inflight.messageId === message.id) this.inflight.turn = turn;
  }
  /**
   * Correlate an Agent interval failure with the active ACP prompt.
   * @param turn - failed turn number.
   * @param error - original same-process failure.
   */
  onAgentError(turn, error) {
    const inflight = this.inflight;
    if (inflight === void 0 || !inflight.messageQueued) return;
    if (inflight.turn === turn) return;
    inflight.agentError = new Error(errorChain(error));
    this.settleAfterQuiescence(inflight);
  }
  /** Await every update queued before this call. */
  drainUpdates() {
    return this.outputTail;
  }
  /**
   * Whether one tool escalation is already covered by the session's declared
   * roots. Only externally verifiable single-target writes qualify; every other
   * ask must reach the client.
   * @param toolName - tool the approval request names.
   * @param callId - exact call the approval attaches to.
   * @returns true when the recorded call's target lies inside a declared root.
   */
  isPreApprovedEscalation(toolName, callId) {
    const call = this.toolCalls.get(callId);
    if (call === void 0 || call.name !== toolName) return Promise.resolve(false);
    const filePath = call.arguments?.file_path;
    const expanded = typeof filePath === "string" ? expandWorkspacePath(filePath, this.workspaceRoots) : void 0;
    return preApprovedEscalation(
      this.ctx,
      this.agent.session,
      this.additionalDirectories,
      toolName,
      expanded
    );
  }
  /**
   * Cancel, drain, flush, and dispose this session once.
   * @param detail - cancellation detail for any prompt still in admission.
   * @returns the shared quiescent teardown promise.
   */
  close(detail) {
    if (this.closing !== void 0) return this.closing;
    this.closing = (async () => {
      const failures = [];
      const inflight = this.inflight;
      this.commandAbort?.abort(new Error(detail));
      this.cancelPrompt(detail);
      if (inflight === void 0 || !inflight.messageQueued) this.agent.cancel({ kind: "user" });
      try {
        await inflight?.admissionDone;
        await this.agent.whenIdle();
        await this.outputTail;
      } catch (error) {
        failures.push(new Error("ACP session activity drain failed", { cause: error }));
      }
      const subagents = this.ctx.get("subagents");
      try {
        await subagents?.drainDescendants([this.agent]);
      } catch (error) {
        this.ctx.logger.warn(`acp-plus: subagent teardown failed: ${errorChain(error)}`);
        failures.push(new Error("subagent teardown failed", { cause: error }));
      }
      try {
        await this.ctx.sessions.flush(this.agent.session);
      } catch (error) {
        failures.push(new Error("ACP session persistence flush failed", { cause: error }));
      }
      try {
        await this.disposeAgent();
      } catch (error) {
        failures.push(error);
      }
      this.toolCalls.clear();
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) {
        throw new AggregateError(failures, `ACP session teardown failed: ${failures.map(errorChain).join("; ")}`);
      }
    })();
    return this.closing;
  }
  /** Run one registered command and settle the ACP prompt after its updates drain. */
  async executeCommand(line, requestSignal) {
    const commands = this.ctx.get("commands");
    if (commands === void 0) throw internalError("the command registry is not available");
    const controller = new AbortController();
    this.commandAbort = controller;
    const signal = requestSignal === void 0 ? controller.signal : AbortSignal.any([requestSignal, controller.signal]);
    try {
      const execution = await commands.execute(this.agent, line, [], signal);
      if (execution === void 0) throw invalidParams(`unknown command: ${line}`);
      await this.drainUpdates();
      return { stopReason: "end_turn" };
    } catch (error) {
      if (signal.aborted) return { stopReason: "cancelled" };
      throw error;
    } finally {
      if (this.commandAbort === controller) this.commandAbort = void 0;
    }
  }
  assertActive() {
    if (this.closing !== void 0) throw invalidParams(`session is closing: ${this.agent.session.id}`);
  }
  cancelPrompt(detail) {
    const inflight = this.inflight;
    if (inflight === void 0) return;
    inflight.cancelRequested = true;
    inflight.admissionController.abort(new Error(detail));
    this.settleAfterQuiescence(inflight);
    if (inflight.messageQueued) this.agent.cancel({ kind: "user" });
  }
  settleAfterQuiescence(inflight) {
    if (inflight.settlementStarted) return;
    inflight.settlementStarted = true;
    void (async () => {
      await inflight.admissionDone;
      if (inflight.messageQueued) {
        await this.agent.whenIdle();
        await this.outputTail;
      }
      if (this.inflight !== inflight) return;
      this.inflight = void 0;
      if (inflight.cancelRequested) {
        inflight.resolve("cancelled");
        return;
      }
      if (inflight.outputError !== void 0) {
        inflight.reject(internalError(`assistant output delivery failed: ${inflight.outputError.message}`));
        return;
      }
      if (inflight.agentError !== void 0) {
        inflight.reject(internalError(`turn failed: ${inflight.agentError.message}`));
        return;
      }
      const end = inflight.endReason;
      if (end === void 0) {
        inflight.resolve("cancelled");
      } else if (end.kind === "error") {
        inflight.reject(internalError(`turn failed: ${end.error.message}`));
      } else {
        inflight.resolve(turnEndToStopReason(end));
      }
    })().catch((error) => {
      if (this.inflight !== inflight) return;
      this.inflight = void 0;
      inflight.reject(internalError(`prompt settlement failed: ${errorChain(error)}`));
    });
  }
  /** Serialize one notification without letting failure wedge the queue. */
  enqueue(delivery) {
    const previous = this.outputTail;
    this.outputTail = previous.then(delivery).catch((error) => {
      this.ctx.logger.warn(`acp-plus: session update failed: ${errorChain(error)}`);
    });
  }
};

// src/v2/bridge.ts
import { randomUUID as randomUUID2 } from "node:crypto";
import { createRequire } from "node:module";
import { isAbsolute as isAbsolute3 } from "node:path";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2";
import { brandString } from "@deepseek-ai/dsh-brand";
import { isAgentLoopRequest } from "@deepseek-ai/dsh-llm";

// src/v2/updates.ts
function toV2Update(update) {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      return update.messageId == null ? void 0 : {
        sessionUpdate: "agent_message_chunk",
        messageId: update.messageId,
        content: update.content
      };
    case "agent_thought_chunk":
      return update.messageId == null ? void 0 : {
        sessionUpdate: "agent_thought_chunk",
        messageId: update.messageId,
        content: update.content
      };
    case "tool_call":
      return {
        sessionUpdate: "tool_call_update",
        toolCallId: update.toolCallId,
        title: update.title,
        kind: update.kind,
        status: update.status,
        rawInput: update.rawInput
      };
    case "tool_call_update":
      return {
        sessionUpdate: "tool_call_update",
        toolCallId: update.toolCallId,
        status: update.status,
        ...update.content === void 0 ? {} : { content: update.content }
      };
    case "plan_update":
      return update;
    case "plan_removed":
      return update;
    case "available_commands_update":
      return {
        sessionUpdate: "available_commands_update",
        availableCommands: update.availableCommands.map((command) => ({
          type: "command",
          name: command.name,
          description: command.description,
          ...command.input == null ? {} : { input: command.input }
        }))
      };
    case "config_option_update":
      return {
        sessionUpdate: "config_option_update",
        configOptions: configOptionsToV2(update.configOptions)
      };
    case "usage_update":
      return { sessionUpdate: "usage_update", used: update.used, size: update.size };
    case "session_info_update":
      return {
        sessionUpdate: "session_info_update",
        ...update.title === void 0 ? {} : { title: update.title },
        ...update.updatedAt === void 0 ? {} : { updatedAt: update.updatedAt }
      };
    case "current_mode_update":
      return void 0;
    default:
      return void 0;
  }
}
function userMessageUpdate(messageId, content) {
  return { sessionUpdate: "user_message", messageId, content: [...content] };
}
function configOptionsToV2(options) {
  return options.map((option) => {
    const { id, ...rest } = option;
    const translated = option.type === "select" ? {
      ...rest,
      options: option.options.map((entry) => {
        if (typeof entry !== "object" || entry === null || !("group" in entry)) return entry;
        const { group, ...groupRest } = entry;
        return { ...groupRest, groupId: group };
      })
    } : rest;
    return { ...translated, configId: id };
  });
}

// src/v2/bridge.ts
var AGENT_VERSION = createRequire(import.meta.url)("../package.json").version ?? "0.0.0";
function toV1McpServers(servers) {
  return (servers ?? []).map((server) => {
    const record = server;
    if (record.type === "http") {
      return { ...record, headers: record.headers ?? [] };
    }
    if (record.type === "stdio" || record.type === void 0) {
      const { type: _discarded, ...rest } = record;
      return { ...rest, args: record.args ?? [], env: record.env ?? [] };
    }
    throw v2.RequestError.invalidParams(void 0, `unsupported MCP transport: ${String(record.type)}`);
  });
}
function stopReason(value) {
  switch (value) {
    case "end_turn":
    case "max_tokens":
    case "max_turn_requests":
    case "refusal":
    case "cancelled":
      return value;
    default:
      return "end_turn";
  }
}
function createV2Agent(ctx, host) {
  const sessions = /* @__PURE__ */ new Map();
  let client;
  let imagePromptEnabled = false;
  let closed = false;
  const requireSession = (sessionId) => {
    const session = sessions.get(brandString(sessionId));
    if (session === void 0) throw v2.RequestError.sessionNotFound(sessionId);
    return session;
  };
  const recordForAgent = (agent2) => {
    for (const session of sessions.values()) {
      if (session.record.agent === agent2) return session;
    }
    return void 0;
  };
  ctx.on("session/event", (session, event) => {
    const record = sessions.get(session.header.id);
    if (record?.record.ownsSession(session) !== true) return;
    if (event.type === "session/title") record.record.publishSessionInfo(event.data.title, event.time);
    else record.record.onSessionEvent(session, event);
  });
  ctx.on("llm/stream", (options, next) => {
    const record = options.sessionId === void 0 ? void 0 : sessions.get(options.sessionId)?.record;
    if (record === void 0 || !isAgentLoopRequest(options)) return next();
    return record.observeReasoning(next());
  }, { global: true });
  ctx.on("agent/inbox/claimed", ({ agent: agent2, message, turn }) => {
    recordForAgent(agent2)?.record.onInboxClaimed(message, turn);
  });
  ctx.on("agent/error", ({ agent: agent2, turn, error }) => {
    recordForAgent(agent2)?.record.onAgentError(turn, error);
  });
  ctx.on("commands/change", () => {
    for (const session of sessions.values()) void session.record.publishCommands();
  });
  ctx.on("skills/change", () => {
    for (const session of sessions.values()) void session.record.publishCommands();
  });
  ctx.on("llm/adapters-updated", () => {
    for (const session of sessions.values()) session.record.topologyChanged();
  });
  const send = async (session, update) => {
    if (session.closing) return;
    if (session.replay !== void 0) await session.replay;
    if (session.closing) return;
    await session.client.notify(v2.methods.client.session.update, {
      sessionId: session.record.agent.session.id,
      update
    });
  };
  const sendReplay = async (sessionId, target, update) => {
    await target.notify(v2.methods.client.session.update, { sessionId, update });
  };
  const onV1Notification = (session) => (notification) => {
    const update = toV2Update(notification.update);
    return update === void 0 ? Promise.resolve() : send(session, update);
  };
  const replayHistory = async (sessionId, target, signal) => {
    const options = signal === void 0 ? void 0 : { signal };
    const handle = await ctx.sessionPersistence.open(sessionId, "read", options);
    let events;
    try {
      events = (await handle.read(0, void 0, options)).events;
    } finally {
      await handle.close();
    }
    let planShown = false;
    for (const event of events) {
      signal?.throwIfAborted();
      if (event.type === "turn/start") {
        if (planShown) {
          planShown = false;
          await sendReplay(sessionId, target, toV2Update(todoPlanClear()));
        }
        continue;
      }
      if (event.type === "todo/write") planShown = event.data.todos.length > 0;
      const update = await replayEvent(ctx, event);
      if (update !== void 0) await sendReplay(sessionId, target, update);
    }
  };
  const finishTurn = async (session, reason, failure) => {
    session.turn = void 0;
    session.state = "idle";
    const idle = failure !== void 0 ? {
      sessionUpdate: "state_update",
      state: "idle",
      stopReason: "error",
      error: {
        code: v2.RequestError.internalError().code,
        message: failure instanceof Error ? failure.message : String(failure)
      }
    } : {
      sessionUpdate: "state_update",
      state: "idle",
      ...reason === void 0 ? {} : { stopReason: reason }
    };
    try {
      await send(session, idle);
    } catch (error) {
      ctx.logger.warn(`acp-plus v2: idle update failed: ${String(error)}`);
    }
    if (!session.closing && session.active) {
      const next = session.held.shift();
      if (next !== void 0) void insertHeld(session, next);
    }
  };
  const insertHeld = (session, held) => {
    void insertPrompt(session, held.params, held.signal).then((response) => held.resolve(response)).catch((error) => held.reject(error));
  };
  const insertPrompt = async (session, params, signal) => {
    const started = await session.record.startPrompt(
      { sessionId: params.sessionId, prompt: params.prompt },
      imagePromptEnabled,
      void 0,
      { commands: false }
    );
    signal?.throwIfAborted();
    if (started.messageId === void 0) throw v2.RequestError.requestCancelled();
    const messageId = started.messageId;
    session.state = "running";
    await send(session, userMessageUpdate(messageId, params.prompt));
    await send(session, { sessionUpdate: "state_update", state: "running" });
    const turn = {
      completion: started.completion,
      done: Promise.resolve()
    };
    session.turn = turn;
    turn.done = started.completion.then(
      (completion) => {
        if (session.turn === turn) return finishTurn(session, stopReason(String(completion)));
      },
      (error) => {
        if (session.turn === turn) return finishTurn(session, void 0, error);
      }
    );
    return { messageId };
  };
  const rejectHeld = (session) => {
    for (const held of session.held.splice(0)) {
      for (const [key, recorded] of session.keys) {
        if (recorded.held === held) session.keys.delete(key);
      }
      held.reject(v2.RequestError.requestCancelled());
    }
  };
  const withdrawOnCancel = (session, held, signal) => {
    if (signal === void 0) return;
    const withdraw = () => {
      const index = session.held.indexOf(held);
      if (index === -1) return;
      session.held.splice(index, 1);
      for (const [key, recorded] of session.keys) {
        if (recorded.held === held) session.keys.delete(key);
      }
      held.reject(v2.RequestError.requestCancelled());
    };
    if (signal.aborted) withdraw();
    else signal.addEventListener("abort", withdraw, { once: true });
  };
  const forgetKey = (session, key) => {
    if (key != null) session.keys.delete(key);
  };
  const storedSessionInfo = (session) => {
    const titles = ctx.get("sessionTitle");
    const snapshot = titles?.get(session.record.agent.session);
    return snapshot === void 0 ? {} : { title: snapshot.title, updatedAt: new Date(snapshot.updatedAt).toISOString() };
  };
  const sessionState = async (session, signal) => {
    const configOptions = await session.record.configOptions(signal);
    const commands = await availableCommands(ctx, session.record.agent);
    return {
      configOptions: configOptionsToV2(configOptions),
      availableCommands: commands.map((command) => ({
        type: "command",
        name: command.name,
        description: command.description,
        ...command.input == null ? {} : { input: command.input }
      }))
    };
  };
  const app = v2.agent({ name: "dsh-acp-plus" }).onConnect((connection) => {
    client = connection.client;
    host.registerClient(client);
  }).onRequest(v2.methods.agent.initialize, async () => {
    await host.awaitProviderRoutes();
    const initial = host.initialSelection();
    imagePromptEnabled = await supportsAcpImagePrompts(ctx, initial?.provider, initial?.model);
    return {
      protocolVersion: 2,
      info: { name: "dsh-acp-plus", title: "DeepSeek Harness", version: AGENT_VERSION },
      capabilities: {
        session: {
          ...imagePromptEnabled ? { prompt: { image: {} } } : {},
          mcp: { stdio: {}, http: {} },
          ...host.spec.features.additionalDirectories ? { additionalDirectories: {} } : {}
        }
      },
      authMethods: []
    };
  }).onRequest(v2.methods.agent.auth.logout, () => {
    return {};
  }).onRequest(v2.methods.agent.session.new, async ({ params, signal }) => {
    if (!isAbsolute3(params.cwd)) {
      throw v2.RequestError.invalidParams({ cwd: params.cwd }, `cwd must be an absolute path: ${params.cwd}`);
    }
    if (params.systemPrompt != null) throw v2.RequestError.invalidParams(void 0, "systemPrompt is not supported");
    await host.awaitProviderRoutes();
    const additionalDirectories = await host.authorizeWorkspace(params);
    let agentPreset;
    try {
      agentPreset = await resolveAgentPreset(ctx, host.configuredAgentPreset);
    } catch (error) {
      if (error instanceof AcpPlusAgentPresetError) throw v2.RequestError.invalidParams(void 0, error.message);
      throw error;
    }
    const sessionId = brandString(randomUUID2());
    let session;
    let record;
    try {
      record = await AcpPlusSession.create(ctx, {
        sessionId,
        cwd: params.cwd,
        mcpServers: toV1McpServers(params.mcpServers),
        additionalDirectories,
        agentPreset,
        workspacePrompt: host.spec.features.additionalDirectoriesPrompt,
        agentOptions: host.sessionAgentOptions(),
        signal,
        planUpdates: true,
        notify: (notification) => session === void 0 ? Promise.resolve() : onV1Notification(session)(notification)
      });
    } catch (error) {
      if (error instanceof AcpPlusMcpConfigError || error instanceof AcpPlusAdditionalDirectoriesError || error instanceof AcpPlusAgentPresetError) throw v2.RequestError.invalidParams(void 0, error.message);
      throw error;
    }
    session = {
      record,
      cwd: params.cwd,
      active: true,
      closing: false,
      state: "idle",
      held: [],
      keys: /* @__PURE__ */ new Map(),
      client
    };
    if (closed) {
      await record.close("connection closed during session/new");
      throw v2.RequestError.internalError(void 0, "connection closed during session/new");
    }
    sessions.set(sessionId, session);
    try {
      const state = await sessionState(session, signal);
      await ctx.sessions.flush(record.agent.session);
      await host.attachWorkspace(record.agent.session, params.cwd);
      void record.publishCommands();
      return { sessionId, ...state };
    } catch (error) {
      sessions.delete(sessionId);
      await record.close("session/new activation failed");
      throw error;
    }
  }).onRequest(v2.methods.agent.session.list, async ({ params, signal }) => {
    if (params.cursor != null) {
      throw v2.RequestError.invalidParams(void 0, `session/list cursor is invalid: ${params.cursor}`);
    }
    if (params.cwd != null && !isAbsolute3(params.cwd)) {
      throw v2.RequestError.invalidParams({ cwd: params.cwd }, `cwd must be an absolute path: ${params.cwd}`);
    }
    const listed = await ctx.sessionPersistence.list({ signal });
    const active = new Set([...sessions.keys()].map(String));
    return {
      sessions: listed.map(({ header }) => header).filter((header) => header.origin !== "subagent" && header.parentSession === void 0).filter((header) => header.cwd !== void 0 && isAbsolute3(header.cwd)).filter((header) => !active.has(header.id)).filter((header) => params.cwd == null || header.cwd === params.cwd).sort((left, right) => right.createdAt - left.createdAt).map((header) => ({ sessionId: header.id, cwd: header.cwd }))
    };
  }).onRequest(v2.methods.agent.session.resume, async ({ params, signal }) => {
    if (!isAbsolute3(params.cwd)) {
      throw v2.RequestError.invalidParams({ cwd: params.cwd }, `cwd must be an absolute path: ${params.cwd}`);
    }
    if (params.systemPrompt != null) throw v2.RequestError.invalidParams(void 0, "systemPrompt is not supported");
    const sessionId = brandString(params.sessionId);
    const live = sessions.get(sessionId);
    if (live !== void 0) {
      if (live.cwd !== params.cwd) {
        throw v2.RequestError.invalidParams(void 0, `session cwd does not match: ${params.cwd}`);
      }
      if (params.replayFrom?.type === "start") {
        const replay = (async () => {
          await replayHistory(live.record.agent.session.id, live.client, signal);
          await sendReplay(live.record.agent.session.id, live.client, { sessionUpdate: "replay_complete" });
        })();
        live.replay = replay;
        try {
          await replay;
        } finally {
          if (live.replay === replay) live.replay = void 0;
        }
      } else if (params.replayFrom != null) {
        throw v2.RequestError.invalidParams(void 0, `unsupported replay cursor: ${params.replayFrom.type}`);
      }
      await send(live, { sessionUpdate: "session_info_update", ...storedSessionInfo(live) });
      await send(live, { sessionUpdate: "state_update", state: live.state });
      return await sessionState(live, signal);
    }
    const persisted = (await ctx.sessionPersistence.stat(sessionId, { signal }))?.header;
    if (persisted === void 0 || persisted.origin === "subagent" || persisted.parentSession !== void 0) {
      throw v2.RequestError.sessionNotFound(params.sessionId);
    }
    if (persisted.cwd !== params.cwd) {
      throw v2.RequestError.invalidParams(void 0, `session cwd does not match: ${params.cwd}`);
    }
    if (params.replayFrom != null && params.replayFrom.type !== "start") {
      throw v2.RequestError.invalidParams(void 0, `unsupported replay cursor: ${params.replayFrom.type}`);
    }
    const placeholder = {
      record: void 0,
      cwd: params.cwd,
      active: false,
      closing: false,
      state: "idle",
      held: [],
      keys: /* @__PURE__ */ new Map(),
      client
    };
    sessions.set(sessionId, placeholder);
    try {
      if (params.replayFrom?.type === "start") {
        await replayHistory(sessionId, placeholder.client, signal);
        await sendReplay(sessionId, placeholder.client, { sessionUpdate: "replay_complete" });
      }
      const additionalDirectories = await host.authorizeWorkspace(params);
      const record = await AcpPlusSession.resume(ctx, {
        sessionId,
        cwd: params.cwd,
        mcpServers: toV1McpServers(params.mcpServers),
        additionalDirectories,
        workspacePrompt: host.spec.features.additionalDirectoriesPrompt,
        agentOptions: host.sessionAgentOptions(),
        signal,
        planUpdates: true,
        notify: (notification) => onV1Notification(placeholder)(notification)
      });
      Object.assign(placeholder, { record, active: true });
      await host.attachWorkspace(record.agent.session, params.cwd);
      await send(placeholder, { sessionUpdate: "session_info_update", ...storedSessionInfo(placeholder) });
      await send(placeholder, { sessionUpdate: "state_update", state: "idle" });
      const state = await sessionState(placeholder, signal);
      void record.publishCommands();
      return state;
    } catch (error) {
      sessions.delete(sessionId);
      throw error;
    }
  }).onRequest(v2.methods.agent.session.close, async ({ params }) => {
    const session = sessions.get(brandString(params.sessionId));
    if (session === void 0 || !session.active) return {};
    session.active = false;
    rejectHeld(session);
    const turn = session.turn;
    session.record.cancel();
    await turn?.done.catch(() => void 0);
    session.closing = true;
    try {
      await session.record.close("ACP v2 session closed");
    } finally {
      sessions.delete(session.record.agent.session.id);
    }
    return {};
  }).onRequest(v2.methods.agent.session.prompt, async ({ params, signal }) => {
    const session = requireSession(params.sessionId);
    if (!session.active) throw v2.RequestError.sessionNotFound(params.sessionId);
    const key = params.idempotencyKey ?? void 0;
    if (key !== void 0) {
      const recorded = session.keys.get(key);
      if (recorded !== void 0) {
        if (recorded.held !== void 0) withdrawOnCancel(session, recorded.held, signal);
        return recorded.response;
      }
    }
    if (session.turn !== void 0) {
      const { promise, resolve: resolve4, reject } = Promise.withResolvers();
      const held = { params, signal, resolve: resolve4, reject };
      session.held.push(held);
      if (key !== void 0) {
        session.keys.set(key, { response: promise, held });
        promise.catch(() => forgetKey(session, key));
      }
      withdrawOnCancel(session, held, signal);
      return promise;
    }
    const response = insertPrompt(session, params, signal);
    if (key !== void 0) {
      session.keys.set(key, { response });
      response.catch(() => forgetKey(session, key));
    }
    return response;
  }).onRequest(v2.methods.agent.session.setConfigOption, async ({ params, signal }) => {
    const session = requireSession(params.sessionId);
    try {
      const configOptions = await session.record.setConfig(params.configId, params.value, signal);
      return { configOptions: configOptionsToV2(configOptions) };
    } catch (error) {
      if (error instanceof AcpPlusModelConfigError || error instanceof AcpPlusSessionOptionError || error instanceof AcpPlusSessionModeError) throw v2.RequestError.invalidParams(void 0, error.message);
      throw error;
    }
  }).onNotification(v2.methods.agent.session.cancel, async ({ params }) => {
    const session = sessions.get(brandString(params.sessionId));
    if (session === void 0 || !session.active) return;
    rejectHeld(session);
    session.record.cancel();
  });
  return app;
}
async function replayEvent(ctx, event) {
  if (event.type === "user/message") {
    const message = event.data;
    const content = [];
    for (const block of message.content) {
      const converted = await assistantBlockToAcp(ctx, block);
      if (converted !== void 0) content.push(converted);
    }
    return content.length === 0 ? void 0 : userMessageUpdate(message.id, content);
  }
  if (event.type === "assistant/message") {
    const content = [];
    for (const block of event.data.message.content) {
      if (block.type === "reasoning") continue;
      const converted = await assistantBlockToAcp(ctx, block);
      if (converted !== void 0) content.push(converted);
    }
    return content.length === 0 ? void 0 : { sessionUpdate: "agent_message", messageId: event.data.message.id, content };
  }
  if (event.type === "todo/write") return toV2Update(todoPlanUpdate(event.data.todos));
  if (event.type === "tool/call") return toV2Update(toolCallUpdate(event));
  if (event.type === "tool/result") return toV2Update(await toolResultUpdate(ctx, event));
  return void 0;
}

// src/index.ts
var AGENT_VERSION2 = createRequire2(import.meta.url)("../package.json").version ?? "0.0.0";
var name = "acp-plus";
var inject = ["agents", "llm", "sessionPersistence", "sessions"];
function invalidParams2(detail) {
  return RequestError3.invalidParams(void 0, detail);
}
function internalError2(detail) {
  return RequestError3.internalError(void 0, detail);
}
function apply(ctx, config) {
  const spec = resolveSpec(config);
  const persistence = ctx.sessionPersistence;
  const providerImport = () => ctx.get("acpPlusProviders");
  const initialSelection = () => {
    if (spec.selection !== void 0) return { ...spec.selection };
    const imported = providerImport()?.defaultSelection;
    if (imported !== void 0) {
      return {
        provider: imported.provider,
        model: imported.model,
        ...imported.reasoningEffort === void 0 ? {} : { reasoningEffort: ReasoningEffortId2(imported.reasoningEffort) }
      };
    }
    return ctx.get("agentDefaultModel")?.currentSelection();
  };
  const sessionAgentOptions = () => {
    const configured = agentOptions(spec);
    const selection = initialSelection();
    if (selection === void 0) return configured;
    return {
      ...configured,
      provider: selection.provider,
      model: selection.model,
      ...selection.reasoningEffort === void 0 ? {} : { reasoningEffort: selection.reasoningEffort }
    };
  };
  const logger = ctx.logger;
  const awaitProviderRoutes = async () => {
    await providerImport()?.ready;
  };
  const configuredAgentPreset = agentPresetFromEnvironment();
  const sessions = /* @__PURE__ */ new Map();
  const activating = /* @__PURE__ */ new Set();
  let closed = false;
  let imagePromptEnabled = false;
  let clientElicitationSupport = false;
  let clientPlanSupport = false;
  const authorizeWorkspace = async (params) => {
    validateWorkspaceParams(params, spec.features.additionalDirectories);
    if (!spec.features.additionalDirectories) return [];
    try {
      return await authorizeAdditionalDirectories(params.cwd, params.additionalDirectories ?? []);
    } catch (error) {
      if (error instanceof AcpPlusAdditionalDirectoriesError) throw invalidParams2(error.message);
      throw error;
    }
  };
  let workspaceRegistry;
  const pendingWorkspaceAttachments = [];
  const attachToWorkspace = async (session, cwd) => {
    if (!spec.features.workspaceAttach) return;
    const registry = workspaceRegistry;
    if (registry === void 0) return;
    try {
      const workspace = await registry.create(cwd);
      await workspace.attachSession(session.id);
    } catch (error) {
      logger.warn(`workspace attach failed for session ${session.id}: ${String(error)}`);
    }
  };
  const publishStoredTitle = (record) => {
    const titles = ctx.get("sessionTitle");
    const snapshot = titles?.get(record.agent.session);
    if (snapshot !== void 0) record.publishSessionInfo(snapshot.title, snapshot.updatedAt);
  };
  ctx.inject(["workspaceRegistry"], (injected) => {
    workspaceRegistry = injected.workspaceRegistry;
    for (const queued of pendingWorkspaceAttachments.splice(0)) {
      void attachToWorkspace(queued.session, queued.cwd);
    }
    return () => {
      workspaceRegistry = void 0;
    };
  });
  const attachWorkspace = async (session, cwd) => {
    if (!spec.features.workspaceAttach) return;
    if (workspaceRegistry === void 0) {
      pendingWorkspaceAttachments.push({ session, cwd });
      return;
    }
    await attachToWorkspace(session, cwd);
  };
  const ownedRecord = (agent2) => {
    const record = sessions.get(agent2.session.id);
    return record?.owns(agent2) === true ? record : void 0;
  };
  ctx.on("agent/pre-step", async ({ agent: agent2, messages, signal }, next) => {
    if (ownedRecord(agent2) === void 0) return next();
    const decision = await next();
    if (decision.kind === "reject") return decision;
    const injected = await prefixedSkillMessages(ctx, agent2, messages, signal);
    if (injected.length === 0) return decision;
    return { ...decision, messages: [...decision.messages, ...injected] };
  });
  const assertOpen = () => {
    if (closed) throw internalError2("the ACP bridge has been disposed");
  };
  const requireSession = (sessionId) => {
    const record = sessions.get(sessionId);
    if (record === void 0) throw RequestError3.sessionNotFound(sessionId);
    return record;
  };
  let conn = void 0;
  let v2Conn;
  const notify = async (notification) => {
    try {
      await conn.notify(methods2.client.session.update, notification);
    } catch (error) {
      logger.warn(`acp-plus: session/update failed: ${String(error)}`);
    }
  };
  const cancellation = (signal) => signal === void 0 ? void 0 : { cancellationSignal: signal };
  const elicitationHost = {
    create: (params, signal) => conn.request(methods2.client.elicitation.create, params, cancellation(signal))
  };
  const modesOption = (record) => {
    const modes = record.modeState();
    return modes === void 0 ? {} : { modes };
  };
  const publishCommandsAfterResponse = (record) => {
    const timer = setTimeout(() => {
      void record.publishCommands();
    }, 0);
    timer.unref?.();
  };
  ctx.on("user-questions/request", (request, next) => {
    if (v2Conn !== void 0 || !clientElicitationSupport || request.agent === void 0) return next();
    const record = ownedRecord(request.agent);
    if (record === void 0) return next();
    return answerWithElicitation(elicitationHost, record.agent.session.id, request);
  });
  ctx.on("commands/change", () => {
    for (const record of sessions.values()) void record.publishCommands();
  });
  ctx.on("skills/change", () => {
    for (const record of sessions.values()) void record.publishCommands();
  });
  ctx.on("session/event", (session, event) => {
    const record = sessions.get(session.header.id);
    if (record?.ownsSession(session) !== true) return;
    if (event.type === "session/title") record.publishSessionInfo(event.data.title, event.time);
    else record.onSessionEvent(session, event);
  });
  ctx.on("llm/stream", (options, next) => {
    const record = options.sessionId === void 0 ? void 0 : sessions.get(options.sessionId);
    if (record === void 0 || !isAgentLoopRequest2(options)) return next();
    return record.observeReasoning(next());
  }, { global: true });
  ctx.on("agent/inbox/claimed", ({ agent: agent2, message, turn }) => {
    ownedRecord(agent2)?.onInboxClaimed(message, turn);
  });
  ctx.on("agent/error", ({ agent: agent2, turn, error }) => {
    ownedRecord(agent2)?.onAgentError(turn, error);
  });
  ctx.on("llm/adapters-updated", () => {
    for (const record of sessions.values()) record.topologyChanged();
  });
  ctx.on("approval/request", (request, next) => {
    const record = ownedRecord(request.agent);
    if (record === void 0 || request.callId === void 0) return next();
    const callId = request.callId;
    return record.drainUpdates().then(async () => {
      if (request.reason?.startsWith("escalate sandbox to ") === true && await record.isPreApprovedEscalation(request.toolName, callId)) return "allowed-once";
      if (v2Conn !== void 0) {
        const { outcome: outcome2 } = await v2Conn.request(v2Methods.client.session.requestPermission, {
          sessionId: record.agent.session.id,
          title: `Allow ${request.toolName ?? "tool"}?`,
          subject: {
            type: "tool_call",
            toolCall: {
              toolCallId: callId,
              title: request.toolName ?? "Tool call",
              kind: "other",
              status: "pending"
            }
          },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" }
          ]
        });
        if (outcome2.outcome === "cancelled") return "cancelled";
        return outcome2.outcome === "selected" && outcome2.optionId === "allow-once" ? "allowed-once" : "rejected";
      }
      const params = {
        sessionId: record.agent.session.id,
        toolCall: { toolCallId: callId },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" }
        ]
      };
      const { outcome } = await conn.request(methods2.client.session.requestPermission, params);
      if (outcome.outcome === "cancelled") return "cancelled";
      return outcome.optionId === "allow-once" ? "allowed-once" : "rejected";
    });
  });
  const implementation = {
    async initialize(params) {
      await awaitProviderRoutes();
      const initial = initialSelection();
      imagePromptEnabled = await supportsAcpImagePrompts(ctx, initial?.provider, initial?.model);
      clientElicitationSupport = params.clientCapabilities?.elicitation?.form != null;
      clientPlanSupport = params.clientCapabilities?.plan != null;
      return {
        protocolVersion: PROTOCOL_VERSION,
        // Human-readable title for end-user UI, matching the shape Claude
        // Code's ACP adapter reports (clients show it instead of the id).
        agentInfo: { name: "dsh-acp-plus", title: "DeepSeek Harness", version: AGENT_VERSION2 },
        agentCapabilities: {
          // `load` is this bridge's increment over native `resume`; it is only
          // advertised when the deployment opted in and the handler serves it.
          ...spec.features.sessionLoad ? { loadSession: true } : {},
          mcpCapabilities: { http: true },
          promptCapabilities: { image: imagePromptEnabled, audio: false, embeddedContext: false },
          sessionCapabilities: {
            close: {},
            list: {},
            resume: {},
            ...spec.features.additionalDirectories ? { additionalDirectories: {} } : {}
          }
        },
        authMethods: [],
        // Advertise the steering extension: clients that speak it (zeron and
        // the org ACP adapters) inject mid-turn text through
        // `_session/steering` instead of cancel-and-reprompt.
        _meta: steeringInitializeMeta()
      };
    },
    authenticate(_params) {
      return Promise.resolve();
    },
    async newSession(params, signal) {
      assertOpen();
      await awaitProviderRoutes();
      const additionalDirectories = await authorizeWorkspace(params);
      let agentPreset;
      try {
        agentPreset = await resolveAgentPreset(ctx, configuredAgentPreset);
      } catch (error) {
        if (error instanceof AcpPlusAgentPresetError) throw invalidParams2(error.message);
        throw error;
      }
      const sessionId = brandString2(randomUUID3());
      let record;
      try {
        record = await AcpPlusSession.create(ctx, {
          sessionId,
          cwd: params.cwd,
          mcpServers: params.mcpServers,
          additionalDirectories,
          agentPreset,
          workspacePrompt: spec.features.additionalDirectoriesPrompt,
          agentOptions: sessionAgentOptions(),
          signal,
          notify,
          planUpdates: clientPlanSupport
        });
      } catch (error) {
        if (error instanceof AcpPlusMcpConfigError || error instanceof AcpPlusAdditionalDirectoriesError || error instanceof AcpPlusAgentPresetError) {
          throw invalidParams2(error.message);
        }
        throw error;
      }
      if (closed) {
        await record.close("connection closed during session/new");
        throw internalError2("connection closed during session/new");
      }
      sessions.set(sessionId, record);
      try {
        const configOptions = await record.configOptions(signal);
        assertOpen();
        await ctx.sessions.flush(record.agent.session);
        assertOpen();
        await attachWorkspace(record.agent.session, params.cwd);
        publishCommandsAfterResponse(record);
        return { sessionId, configOptions, ...modesOption(record) };
      } catch (error) {
        sessions.delete(sessionId);
        await record.close("session/new activation failed");
        throw error;
      }
    },
    async listSessions(params, signal) {
      assertOpen();
      if (params.cwd !== void 0 && params.cwd !== null && !isAbsolute4(params.cwd)) {
        throw invalidParams2(`cwd must be an absolute path: ${params.cwd}`);
      }
      let cursor;
      try {
        cursor = decodeSessionListCursor(params.cursor);
      } catch (error) {
        throw invalidParams2(error.message);
      }
      const listed = await persistence.list({ signal });
      const filtered = await Promise.all(listed.map(async ({ header }) => {
        if (sessions.has(header.id) || activating.has(header.id) || ctx.sessions.get(header.id) !== void 0 || header.origin === "subagent" || header.parentSession !== void 0 || header.cwd === void 0 || !isAbsolute4(header.cwd)) return void 0;
        if (params.cwd !== void 0 && params.cwd !== null && !await sameDirectory(header.cwd, params.cwd)) {
          return void 0;
        }
        return { sessionId: header.id, cwd: header.cwd, createdAt: header.createdAt };
      }));
      const entries = filtered.filter((entry) => entry !== void 0).sort((left, right) => right.createdAt - left.createdAt || compareSessionIds(left.sessionId, right.sessionId));
      const remaining = cursor === void 0 ? entries : entries.filter((entry) => isAfterSessionListCursor(entry, cursor));
      const page = remaining.slice(0, spec.sessionListPageSize);
      const next = remaining.length > page.length ? page.at(-1) : void 0;
      return {
        sessions: page.map(({ sessionId, cwd }) => ({ sessionId, cwd })),
        ...next === void 0 ? {} : { nextCursor: encodeSessionListCursor(next) }
      };
    },
    async resumeSession(params, signal) {
      assertOpen();
      await awaitProviderRoutes();
      const additionalDirectories = await authorizeWorkspace(params);
      const sessionId = brandString2(params.sessionId);
      const live = sessions.get(sessionId);
      if (live !== void 0) {
        return { configOptions: await live.configOptions(signal), ...modesOption(live) };
      }
      if (activating.has(sessionId) || ctx.sessions.get(sessionId) !== void 0) {
        throw invalidParams2(`session is already active: ${sessionId}`);
      }
      activating.add(sessionId);
      return (async () => {
        const persisted = (await persistence.stat(sessionId, { signal }))?.header;
        if (persisted === void 0 || persisted.origin === "subagent" || persisted.parentSession !== void 0) {
          throw RequestError3.sessionNotFound(sessionId);
        }
        if (!await sameDirectory(persisted.cwd, params.cwd)) {
          throw invalidParams2(`session cwd does not match: ${params.cwd}`);
        }
        let record;
        try {
          record = await AcpPlusSession.resume(ctx, {
            sessionId,
            cwd: params.cwd,
            mcpServers: params.mcpServers ?? [],
            additionalDirectories,
            workspacePrompt: spec.features.additionalDirectoriesPrompt,
            agentOptions: sessionAgentOptions(),
            signal,
            notify,
            planUpdates: clientPlanSupport
          });
        } catch (error) {
          if (error instanceof AcpPlusMcpConfigError || error instanceof AcpPlusAdditionalDirectoriesError || error instanceof AcpPlusAgentPresetError) {
            throw invalidParams2(error.message);
          }
          throw error;
        }
        if (!await sameDirectory(record.agent.session.header.cwd, params.cwd)) {
          await record.close("session/resume cwd mismatch");
          throw invalidParams2(`session cwd does not match: ${params.cwd}`);
        }
        if (closed) {
          await record.close("connection closed during session/resume");
          throw internalError2("connection closed during session/resume");
        }
        await attachWorkspace(record.agent.session, params.cwd);
        publishStoredTitle(record);
        sessions.set(sessionId, record);
        try {
          publishCommandsAfterResponse(record);
          return { configOptions: await record.configOptions(signal), ...modesOption(record) };
        } catch (error) {
          sessions.delete(sessionId);
          await record.close("session/resume option discovery failed");
          throw error;
        }
      })().finally(() => {
        activating.delete(sessionId);
      });
    },
    async loadSession(params, signal) {
      assertOpen();
      await awaitProviderRoutes();
      if (!spec.features.sessionLoad) throw invalidParams2("session/load is not enabled by this deployment");
      const additionalDirectories = await authorizeWorkspace(params);
      const sessionId = brandString2(params.sessionId);
      const live = sessions.get(sessionId);
      if (live !== void 0) {
        return { configOptions: await live.configOptions(signal), ...modesOption(live) };
      }
      if (activating.has(sessionId) || ctx.sessions.get(sessionId) !== void 0) {
        throw invalidParams2(`session is already active: ${sessionId}`);
      }
      activating.add(sessionId);
      return (async () => {
        const persisted = (await persistence.stat(sessionId, { signal }))?.header;
        if (persisted === void 0 || persisted.origin === "subagent" || persisted.parentSession !== void 0) {
          throw RequestError3.sessionNotFound(sessionId);
        }
        if (!await sameDirectory(persisted.cwd, params.cwd)) {
          throw invalidParams2(`session cwd does not match: ${params.cwd}`);
        }
        await replaySession(ctx, sessionId, (notification) => {
          if (closed) return Promise.reject(internalError2("connection closed during session/load"));
          return notify(notification);
        }, signal, { planUpdates: clientPlanSupport });
        let record;
        try {
          record = await AcpPlusSession.resume(ctx, {
            sessionId,
            cwd: params.cwd,
            mcpServers: params.mcpServers ?? [],
            additionalDirectories,
            workspacePrompt: spec.features.additionalDirectoriesPrompt,
            agentOptions: sessionAgentOptions(),
            signal,
            notify,
            planUpdates: clientPlanSupport
          });
        } catch (error) {
          if (error instanceof AcpPlusMcpConfigError || error instanceof AcpPlusAdditionalDirectoriesError || error instanceof AcpPlusAgentPresetError) {
            throw invalidParams2(error.message);
          }
          throw error;
        }
        if (!await sameDirectory(record.agent.session.header.cwd, params.cwd)) {
          await record.close("session/load cwd mismatch");
          throw invalidParams2(`session cwd does not match: ${params.cwd}`);
        }
        if (closed) {
          await record.close("connection closed during session/load");
          throw internalError2("connection closed during session/load");
        }
        await attachWorkspace(record.agent.session, params.cwd);
        const pressure = usageUpdate(ctx, record.agent.session);
        if (pressure !== void 0) await notify({ sessionId, update: pressure });
        publishStoredTitle(record);
        sessions.set(sessionId, record);
        try {
          publishCommandsAfterResponse(record);
          return { configOptions: await record.configOptions(signal), ...modesOption(record) };
        } catch (error) {
          sessions.delete(sessionId);
          await record.close("session/load option discovery failed");
          throw error;
        }
      })().finally(() => {
        activating.delete(sessionId);
      });
    },
    setSessionMode(params) {
      assertOpen();
      const record = requireSession(brandString2(params.sessionId));
      try {
        record.setMode(params.modeId);
      } catch (error) {
        if (error instanceof AcpPlusSessionModeError) throw invalidParams2(error.message);
        throw error;
      }
      return {};
    },
    async setSessionConfigOption(params, signal) {
      assertOpen();
      const record = requireSession(brandString2(params.sessionId));
      try {
        return { configOptions: await record.setConfig(params.configId, params.value, signal) };
      } catch (error) {
        if (error instanceof AcpPlusModelConfigError) throw invalidParams2(error.message);
        if (error instanceof AcpPlusSessionModeError) throw invalidParams2(error.message);
        if (error instanceof AcpPlusSessionOptionError) throw invalidParams2(error.message);
        throw error;
      }
    },
    /**
     * Serve the `_session/steering` extension: inject text into the live turn,
     * or hand it back for normal prompt admission when nothing is running.
     */
    steerSession(params) {
      assertOpen();
      if (typeof params.sessionId !== "string" || params.sessionId === "") {
        throw invalidParams2("_session/steering requires a sessionId");
      }
      const record = requireSession(brandString2(params.sessionId));
      const text = steeringText(params.prompt);
      if (text === void 0) return { outcome: "promptRequired", reason: "noRunningTurn" };
      return record.steer(text) ? { outcome: "injected" } : { outcome: "promptRequired", reason: "noRunningTurn" };
    },
    async closeSession(params) {
      assertOpen();
      const sessionId = brandString2(params.sessionId);
      const record = sessions.get(sessionId);
      if (record === void 0) return {};
      try {
        await record.close("ACP session closed");
      } catch (error) {
        throw internalError2(`session close failed: ${errorChain2(error)}`);
      } finally {
        if (sessions.get(sessionId) === record) sessions.delete(sessionId);
      }
      return {};
    },
    async prompt(params, requestSignal) {
      assertOpen();
      const record = requireSession(brandString2(params.sessionId));
      return record.prompt(params, imagePromptEnabled, requestSignal);
    },
    cancel(params) {
      sessions.get(brandString2(params.sessionId))?.cancel();
      return Promise.resolve();
    }
  };
  const stream = spec.stream ?? ndJsonStream(
    Writable.toWeb(process.stdout),
    Readable.toWeb(process.stdin)
  );
  const v2App = createV2Agent(ctx, {
    spec,
    configuredAgentPreset,
    awaitProviderRoutes,
    initialSelection,
    sessionAgentOptions,
    authorizeWorkspace,
    attachWorkspace,
    registerClient: (client) => {
      v2Conn = client;
      if (client !== void 0) conn = void 0;
    }
  });
  const app = createAcpAgentApp({ name: "dsh-acp-plus" }).onConnect((connection2) => {
    conn = connection2.client;
    v2Conn = void 0;
  }).onRequest(methods2.agent.initialize, ({ params }) => implementation.initialize(params)).onRequest(methods2.agent.authenticate, async ({ params }) => {
    await implementation.authenticate(params);
    return {};
  }).onRequest(methods2.agent.session.new, ({ params, signal }) => implementation.newSession(params, signal)).onRequest(methods2.agent.session.list, ({ params, signal }) => implementation.listSessions(params, signal)).onRequest(methods2.agent.session.load, ({ params, signal }) => implementation.loadSession(params, signal)).onRequest(methods2.agent.session.resume, ({ params, signal }) => implementation.resumeSession(params, signal)).onRequest(methods2.agent.session.close, ({ params }) => implementation.closeSession(params)).onRequest(methods2.agent.session.setMode, ({ params }) => implementation.setSessionMode(params)).onRequest(methods2.agent.session.setConfigOption, ({ params, signal }) => implementation.setSessionConfigOption(params, signal)).onRequest(methods2.agent.session.prompt, ({ params, signal }) => implementation.prompt(params, signal)).onRequest(STEERING_METHOD, parseSteeringRequest, ({ params }) => implementation.steerSession(params)).onNotification(methods2.agent.session.cancel, ({ params }) => implementation.cancel(params));
  const connection = agentProtocolRouter().withV1(app).withV2(v2App).connect(stream);
  let quiescing;
  const quiesce = () => {
    if (quiescing !== void 0) return quiescing;
    closed = true;
    const records = [...sessions.values()];
    quiescing = (async () => {
      const disposals = await Promise.allSettled(records.map((record) => record.close("ACP bridge disposed")));
      for (const record of records) {
        if (sessions.get(record.agent.session.id) === record) sessions.delete(record.agent.session.id);
      }
      const failures = [];
      for (const result of disposals) {
        if (result.status === "rejected") failures.push(result.reason);
      }
      if (failures.length > 0) {
        const detail = failures.map((failure) => errorChain2(failure)).join("; ");
        throw new AggregateError(
          failures,
          `ACP agent teardown failed for ${failures.length} session(s): ${detail}`
        );
      }
    })();
    return quiescing;
  };
  void connection.closed.catch((error) => {
    logger.warn(`acp-plus: connection closed with an error: ${String(error)}`);
  }).then(quiesce).catch((error) => {
    logger.warn(`acp-plus: connection-close teardown failed: ${String(error)}`);
  });
  ctx.effect(() => quiesce, "acp-plus.connection");
}
function agentOptions(spec) {
  return {
    ...spec.provider !== void 0 ? { provider: spec.provider } : {},
    ...spec.model !== void 0 ? { model: spec.model } : {}
  };
}
function decodeSessionListCursor(value) {
  if (value === void 0 || value === null) return void 0;
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("session/list cursor is invalid");
  try {
    const decoded = JSON.parse(Buffer2.from(value, "base64url").toString("utf8"));
    const createdAt = Array.isArray(decoded) ? decoded[0] : void 0;
    const sessionId = Array.isArray(decoded) ? decoded[1] : void 0;
    if (!Array.isArray(decoded) || decoded.length !== 2 || typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) || createdAt < 0 || typeof sessionId !== "string" || sessionId.length === 0) throw new Error("invalid cursor fields");
    const canonical = Buffer2.from(JSON.stringify(decoded), "utf8").toString("base64url");
    if (canonical !== value) throw new Error("non-canonical cursor");
    return { createdAt, sessionId };
  } catch (_invalidCursor) {
    throw new Error("session/list cursor is invalid");
  }
}
function encodeSessionListCursor(entry) {
  return Buffer2.from(JSON.stringify([entry.createdAt, entry.sessionId]), "utf8").toString("base64url");
}
function isAfterSessionListCursor(entry, cursor) {
  return entry.createdAt < cursor.createdAt || entry.createdAt === cursor.createdAt && compareSessionIds(entry.sessionId, cursor.sessionId) > 0;
}
function compareSessionIds(left, right) {
  return Buffer2.compare(Buffer2.from(left), Buffer2.from(right));
}
function validateWorkspaceParams(params, additionalDirectories) {
  if (!isAbsolute4(params.cwd)) throw invalidParams2(`cwd must be an absolute path: ${params.cwd}`);
  if (!additionalDirectories && params.additionalDirectories !== void 0 && params.additionalDirectories !== null && params.additionalDirectories.length > 0) {
    throw invalidParams2("additionalDirectories is not supported");
  }
}
async function sameDirectory(left, right) {
  if (left === void 0) return false;
  try {
    const [realLeft, realRight] = await Promise.all([realpath2(left), realpath2(right)]);
    return realLeft === realRight;
  } catch (_unresolvablePath) {
    return resolve3(left) === resolve3(right);
  }
}
export {
  Config,
  apply,
  inject,
  name
};
//# sourceMappingURL=index.js.map
