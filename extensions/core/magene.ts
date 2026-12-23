/**
 * magene —— 模型网关（LLM provider）鉴权与注册模块。
 *
 * 能力同步自公司内部 magene-provider 插件的「鉴权生成」部分，开源化：
 *   - 凭证管理：`~/.pi/agent/extensions/magene-provider/.env`（MAGENE_BASE_URL / MAGENE_API_KEY，0600）
 *   - 模型发现：`GET {baseUrl}/models`（Authorization: Bearer <key>）
 *   - provider 注册：`pi.registerProvider("magene", …)`（api: openai-completions, authHeader: true）
 *   - 模型元数据降级：用户 override > 内置已知表 > 正则推断 > 默认值
 *
 * 脱敏约束（本文件供开源）：
 *   - 不硬编码任何公司内网地址；默认 Base URL 为占位符，由部署方通过
 *     环境变量 / setup 输入覆盖。
 *   - KNOWN_MODELS 为公开模型规格表（上下文窗口 / 最大输出 / 思考能力），
 *     与内部 pi-agent-dispenser 插件的 lib/known-models.ts 保持同源；
 *     不含网关地址与凭证。新增模型请两处同步。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** 默认网关地址占位符：部署方替换为真实地址（环境变量 MAGENE_BASE_URL 或 setup 输入优先）。 */
export const DEFAULT_MAGENE_BASE_URL = "https://<your-magene-gateway>/api/v1";

/** 与 magene-provider 插件共用的凭证文件（两扩展共存不冲突）；配置目录跟随 PI_CODING_AGENT_DIR（app 隔离） */
export const MAGENE_PROVIDER_DIR = join(
  process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"),
  "extensions",
  "magene-provider",
);
export const MAGENE_ENV_PATH = join(MAGENE_PROVIDER_DIR, ".env");

/** 用户级模型元数据覆盖文件（最高优先级）；配置目录跟随 PI_CODING_AGENT_DIR */
export const MAGENE_OVERRIDES_PATH = join(
  process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"),
  "magene-model-overrides.json",
);

export type MageneInputType = "text" | "image";

export interface MageneModelMeta {
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  input?: MageneInputType[];
  name?: string;
  /** 官方已下架:列举场景排除,查找场景保留 */
  deprecated?: boolean;
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  compat?: Record<string, unknown>;
  thinkingLevelMap?: Record<string, string | null>;
}

export interface MageneConfig {
  baseUrl: string;
  apiKey: string;
  /** 配置来源：env（环境变量）/ file（.env 文件）/ default */
  baseUrlSource: "env" | "file" | "default";
  apiKeySource: "env" | "file" | "default" | "missing";
}

/** 简单 .env 解析（与 magene-provider 同构，支持 # 注释与引号） */
export function parseDotEnv(filePath: string): Record<string, string> {
  try {
    const raw = readFileSync(filePath, "utf8");
    const result: Record<string, string> = {};
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let value = trimmed.slice(eqIdx + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}

/** 解析当前生效的 magene 配置：环境变量 > .env 文件 > 默认占位符 */
export function resolveMageneConfig(env: NodeJS.ProcessEnv = process.env): MageneConfig {
  const envFile = parseDotEnv(MAGENE_ENV_PATH);
  const baseUrl = env.MAGENE_BASE_URL ?? envFile.MAGENE_BASE_URL ?? DEFAULT_MAGENE_BASE_URL;
  const apiKey = env.MAGENE_API_KEY ?? envFile.MAGENE_API_KEY ?? "";
  return {
    baseUrl,
    apiKey,
    baseUrlSource: env.MAGENE_BASE_URL ? "env" : envFile.MAGENE_BASE_URL ? "file" : "default",
    apiKeySource: env.MAGENE_API_KEY ? "env" : envFile.MAGENE_API_KEY ? "file" : "missing",
  };
}

/** 读取 .env 中已保存的凭证（用于 setup 预填） */
export function readMageneEnv(): { baseUrl: string; apiKey: string } | null {
  const envFile = parseDotEnv(MAGENE_ENV_PATH);
  const baseUrl = envFile.MAGENE_BASE_URL?.trim();
  const apiKey = envFile.MAGENE_API_KEY?.trim();
  if (baseUrl || apiKey) return { baseUrl: baseUrl || DEFAULT_MAGENE_BASE_URL, apiKey: apiKey || "" };
  return null;
}

/**
 * 默认 provider 名：显式 LLM_PROVIDER > magene（凭证与真实 Base URL 已就绪）> google。
 * GUI 后端与 Bot Agent 守护进程共用，避免两边默认值漂移
 * （守护进程曾固定 google：未配 GOOGLE_API_KEY 时 Bot 首答必然超时失败）。
 */
export function defaultProviderName(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.LLM_PROVIDER?.trim();
  if (explicit) return explicit;
  const cfg = resolveMageneConfig(env);
  return cfg.apiKey && !cfg.baseUrl.includes("<") ? "magene" : "google";
}

/** 写入凭证到 .env（文件 0600；保持与 magene-provider 插件同一格式） */
export function writeMageneEnv(baseUrl: string, apiKey: string): void {
  mkdirSync(MAGENE_PROVIDER_DIR, { recursive: true });
  const content = [
    "# Magene Provider Configuration",
    `MAGENE_BASE_URL=${baseUrl}`,
    `MAGENE_API_KEY=${apiKey}`,
    "",
  ].join("\n");
  writeFileSync(MAGENE_ENV_PATH, content, { mode: 0o600 });
}

/** 读取用户级模型元数据覆盖文件 */
export function loadMageneOverrides(): Record<string, MageneModelMeta> {
  try {
    const raw = readFileSync(MAGENE_OVERRIDES_PATH, "utf8");
    const parsed = JSON.parse(raw) as { models?: Record<string, MageneModelMeta> };
    return parsed.models ?? {};
  } catch {
    return {};
  }
}

/** 拉取网关模型列表（Bearer 鉴权；返回模型 ID 数组，失败抛错） */
export async function fetchMageneModels(baseUrl: string, apiKey: string, timeoutMs = 15_000): Promise<string[]> {
  const url = `${baseUrl.replace(/\/+$/, "")}/models`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
    }
    const payload = (await response.json()) as Array<{ id?: string }> | { data?: Array<{ id?: string }> };
    const rows = Array.isArray(payload) ? payload : payload.data ?? [];
    return [...new Set(rows.map((row) => row.id).filter((id): id is string => Boolean(id)))].sort((a, b) =>
      a.localeCompare(b),
    );
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// 模型元数据：内置已知表（通用开源模型）→ 正则推断 → 默认值
// ---------------------------------------------------------------------------

const DEEPSEEK_COMPAT: Record<string, unknown> = {
  thinkingFormat: "deepseek",
  requiresReasoningContentOnAssistantMessages: true,
  maxTokensField: "max_tokens",
};

const QWEN_COMPAT: Record<string, unknown> = {
  thinkingFormat: "qwen",
  supportsReasoningEffort: true,
};

// 模型规格表 —— 与 pi-agent-dispenser lib/known-models.ts 同源同步（127 条）。
// magene /models 端点不返回这些元数据，必须显式声明；新增模型两处都要加。
// 优先级：用户 override 文件 > 本表 > 正则推断 > DEFAULT_META。
// @model-meta:begin — 由 scripts/sync-model-meta.mjs 从 canonical gist 生成,勿手改
// canonical: gist b8931f4c @ b981f417 · 157 models
export const KNOWN_MODELS: Record<string, MageneModelMeta> = {
  "deepseek-chat": {
    contextWindow: 128000,
    maxTokens: 8192,
    reasoning: false,
    compat: { requiresReasoningContentOnAssistantMessages: true },
    deprecated: true,
  },
  "deepseek-coder": {
    contextWindow: 128000,
    maxTokens: 8192,
    reasoning: false,
    compat: { requiresReasoningContentOnAssistantMessages: true },
    deprecated: true,
  },
  "deepseek-v3": {
    contextWindow: 128000,
    maxTokens: 8192,
    reasoning: false,
    compat: { requiresReasoningContentOnAssistantMessages: true },
    deprecated: true,
  },
  "deepseek-v3-0324": {
    contextWindow: 128000,
    maxTokens: 8192,
    reasoning: false,
    compat: { requiresReasoningContentOnAssistantMessages: true },
    deprecated: true,
  },
  "deepseek-v3.2": {
    contextWindow: 128000,
    maxTokens: 8192,
    reasoning: false,
    compat: { requiresReasoningContentOnAssistantMessages: true },
    deprecated: true,
  },
  "deepseek-r1": {
    contextWindow: 131072,
    maxTokens: 32768,
    reasoning: true,
    compat: {
      supportsReasoningEffort: true,
      thinkingFormat: "deepseek",
      requiresReasoningContentOnAssistantMessages: true,
      reasoningEffortMap: {
        minimal: "high",
        low: "high",
        medium: "high",
        high: "high",
        xhigh: "max",
      },
    },
    deprecated: true,
  },
  "deepseek-r1-0528": {
    contextWindow: 131072,
    maxTokens: 32768,
    reasoning: true,
    compat: {
      supportsReasoningEffort: true,
      thinkingFormat: "deepseek",
      requiresReasoningContentOnAssistantMessages: true,
      reasoningEffortMap: {
        minimal: "high",
        low: "high",
        medium: "high",
        high: "high",
        xhigh: "max",
      },
    },
    deprecated: true,
  },
  "deepseek-reasoner": {
    contextWindow: 131072,
    maxTokens: 32768,
    reasoning: true,
    compat: {
      supportsReasoningEffort: true,
      thinkingFormat: "deepseek",
      requiresReasoningContentOnAssistantMessages: true,
      reasoningEffortMap: {
        minimal: "high",
        low: "high",
        medium: "high",
        high: "high",
        xhigh: "max",
      },
    },
    deprecated: true,
  },
  "deepseek-v4-pro": {
    name: "DeepSeek V4 Pro",
    contextWindow: 1000000,
    maxTokens: 384000,
    reasoning: true,
    cost: { input: 1.74, output: 3.48, cacheRead: 0.145, cacheWrite: 0 },
    compat: {
      supportsReasoningEffort: true,
      thinkingFormat: "deepseek",
      requiresReasoningContentOnAssistantMessages: true,
      reasoningEffortMap: {
        minimal: "high",
        low: "high",
        medium: "high",
        high: "high",
        xhigh: "max",
      },
    },
    thinkingLevelMap: { minimal: null, low: null, medium: null, high: "high", xhigh: "max" },
  },
  "deepseek-v4-flash": {
    name: "DeepSeek V4 Flash",
    contextWindow: 1000000,
    maxTokens: 384000,
    reasoning: true,
    cost: { input: 0.14, output: 0.28, cacheRead: 0.028, cacheWrite: 0 },
    compat: {
      supportsReasoningEffort: true,
      thinkingFormat: "deepseek",
      requiresReasoningContentOnAssistantMessages: true,
      reasoningEffortMap: {
        minimal: "high",
        low: "high",
        medium: "high",
        high: "high",
        xhigh: "max",
      },
    },
    thinkingLevelMap: { minimal: null, low: null, medium: null, high: "high", xhigh: "max" },
  },
  "deepseek-v4-flash-vision-exp": {
    name: "DeepSeek V4 Flash Vision (Exp)",
    contextWindow: 1000000,
    maxTokens: 384000,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.14, output: 0.28, cacheRead: 0.028, cacheWrite: 0 },
    compat: {
      supportsReasoningEffort: true,
      thinkingFormat: "deepseek",
      requiresReasoningContentOnAssistantMessages: true,
      reasoningEffortMap: {
        minimal: "high",
        low: "high",
        medium: "high",
        high: "high",
        xhigh: "max",
      },
    },
    thinkingLevelMap: { minimal: null, low: null, medium: null, high: "high", xhigh: "max" },
  },
  "deepseek-v4-pro-0813": {
    name: "DeepSeek V4 Pro (0813)",
    contextWindow: 1000000,
    maxTokens: 384000,
    reasoning: true,
    compat: {
      supportsReasoningEffort: true,
      thinkingFormat: "deepseek",
      requiresReasoningContentOnAssistantMessages: true,
      reasoningEffortMap: { low: "low", high: "high", xhigh: "max" },
    },
    thinkingLevelMap: { minimal: null, low: "low", medium: "high", high: "high", xhigh: "max" },
    cost: { input: 1.74, output: 3.48, cacheRead: 0.145, cacheWrite: 0 },
  },
  "deepseek-v4.1-flash": {
    name: "DeepSeek V4.1 Flash",
    contextWindow: 1000000,
    maxTokens: 384000,
    reasoning: true,
    input: ["text", "image"],
    compat: {
      supportsReasoningEffort: true,
      thinkingFormat: "deepseek",
      requiresReasoningContentOnAssistantMessages: true,
      reasoningEffortMap: { low: "low", high: "high", xhigh: "max" },
    },
    thinkingLevelMap: { minimal: null, low: "low", medium: "high", high: "high", xhigh: "max" },
    cost: { input: 0.14, output: 0.56, cacheRead: 0.003, cacheWrite: 0 },
  },
  "qwen-max": {
    contextWindow: 131072,
    maxTokens: 8192,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen-plus": {
    contextWindow: 131072,
    maxTokens: 8192,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen-turbo": {
    contextWindow: 131072,
    maxTokens: 8192,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen-long": {
    contextWindow: 10000000,
    maxTokens: 8192,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen-coder-plus": {
    contextWindow: 131072,
    maxTokens: 8192,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen-coder-turbo": {
    contextWindow: 131072,
    maxTokens: 8192,
    reasoning: false,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen2.5-72b": {
    contextWindow: 131072,
    maxTokens: 8192,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen2.5-32b": {
    contextWindow: 131072,
    maxTokens: 8192,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen2.5-14b": {
    contextWindow: 131072,
    maxTokens: 8192,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen2.5-7b": {
    contextWindow: 131072,
    maxTokens: 8192,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen3-235b-a22b": {
    contextWindow: 131072,
    maxTokens: 16384,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen3-32b": {
    contextWindow: 32768,
    maxTokens: 16384,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen3-14b": {
    contextWindow: 32768,
    maxTokens: 8192,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen3-8b": {
    contextWindow: 32768,
    maxTokens: 8192,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen3-coder-plus": {
    contextWindow: 1000000,
    maxTokens: 65536,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen3-coder-flash": {
    contextWindow: 1000000,
    maxTokens: 65536,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen3-max": {
    contextWindow: 262144,
    maxTokens: 65536,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen3.6-flash": {
    contextWindow: 1000000,
    maxTokens: 65536,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen3.7-max": {
    contextWindow: 1000000,
    maxTokens: 65536,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen3.7-plus": {
    contextWindow: 1000000,
    maxTokens: 65536,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen3.7-flash": {
    contextWindow: 1000000,
    maxTokens: 131072,
    reasoning: true,
    input: ["text", "image"],
    compat: { thinkingFormat: "qwen" },
  },
  "qwen3.8-max": {
    name: "Qwen 3.8 Max Preview",
    contextWindow: 1000000,
    maxTokens: 131072,
    reasoning: true,
    input: ["text", "image"],
    compat: { thinkingFormat: "qwen" },
    thinkingLevelMap: { off: null },
  },
  "qwen4-max": {
    contextWindow: 1000000,
    maxTokens: 131072,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 10, output: 30, cacheRead: 0.5, cacheWrite: 12.5 },
    compat: { thinkingFormat: "qwen" },
    thinkingLevelMap: {
      off: "none",
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "xhigh",
    },
  },
  "qwen3.8-flash": {
    name: "Qwen3.8 Flash",
    contextWindow: 1000000,
    maxTokens: 131072,
    reasoning: true,
    input: ["text"],
    cost: { input: 1, output: 3, cacheRead: 0, cacheWrite: 0 },
    compat: { thinkingFormat: "qwen" },
  },
  "qwen3-30b-a3b": {
    name: "Qwen3-30B-A3B (MoE)",
    contextWindow: 131072,
    maxTokens: 16384,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwq-32b": {
    contextWindow: 131072,
    maxTokens: 8192,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen3.5-flash": {
    contextWindow: 1000000,
    maxTokens: 65536,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen3.5-plus": {
    contextWindow: 1000000,
    maxTokens: 65536,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen3.6-plus": {
    contextWindow: 1000000,
    maxTokens: 65536,
    reasoning: true,
    compat: { thinkingFormat: "qwen" },
  },
  "qwen-lastest": {
    name: "Qwen 3.8 Max Preview",
    contextWindow: 1000000,
    maxTokens: 131072,
    reasoning: true,
    input: ["text", "image"],
    compat: { thinkingFormat: "qwen" },
    thinkingLevelMap: { off: null },
  },
  "qvq-max": {
    contextWindow: 32768,
    maxTokens: 8192,
    reasoning: true,
    input: ["text", "image"],
    compat: { thinkingFormat: "qwen" },
  },
  "qwen-vl-max": {
    contextWindow: 32768,
    maxTokens: 8192,
    reasoning: true,
    input: ["text", "image"],
    compat: { thinkingFormat: "qwen" },
  },
  "qwen-vl-plus": {
    contextWindow: 32768,
    maxTokens: 8192,
    reasoning: true,
    input: ["text", "image"],
    compat: { thinkingFormat: "qwen" },
  },
  "glm-4": {
    contextWindow: 131072,
    maxTokens: 8192,
    reasoning: false,
    deprecated: true,
  },
  "glm-4-plus": {
    contextWindow: 200000,
    maxTokens: 8192,
    reasoning: false,
    deprecated: true,
  },
  "glm-4-air": {
    contextWindow: 200000,
    maxTokens: 8192,
    reasoning: false,
    deprecated: true,
  },
  "glm-4-flash": { contextWindow: 200000, maxTokens: 8192, reasoning: false },
  "glm-4-long": { contextWindow: 1000000, maxTokens: 4096, reasoning: false },
  "glm-4-airx": {
    contextWindow: 200000,
    maxTokens: 8192,
    reasoning: false,
    deprecated: true,
  },
  "glm-4-flashx": { contextWindow: 200000, maxTokens: 8192, reasoning: false },
  "glm-4v-plus": {
    contextWindow: 32768,
    maxTokens: 8192,
    reasoning: false,
    input: ["text", "image"],
    deprecated: true,
  },
  "glm-4v-flash": {
    contextWindow: 32768,
    maxTokens: 8192,
    reasoning: false,
    input: ["text", "image"],
  },
  "glm-4.6v": {
    contextWindow: 131072,
    maxTokens: 8192,
    reasoning: false,
    input: ["text", "image"],
  },
  "glm-4.7": { contextWindow: 200000, maxTokens: 131072, reasoning: true },
  "glm-5": { contextWindow: 200000, maxTokens: 131072, reasoning: true },
  "glm-5.1": { contextWindow: 200000, maxTokens: 131072, reasoning: true },
  "glm-5.2": {
    contextWindow: 1048576,
    maxTokens: 131072,
    reasoning: true,
    compat: { supportsReasoningEffort: true },
    thinkingLevelMap: {
      off: "none",
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
  },
  "glm-5.3": {
    contextWindow: 1048576,
    maxTokens: 131072,
    reasoning: true,
    compat: { supportsReasoningEffort: true },
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "max",
    },
  },
  "glm-5.3-flash": {
    name: "GLM-5.3 Flash",
    contextWindow: 1048576,
    maxTokens: 131072,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.8, output: 2.8, cacheRead: 0, cacheWrite: 0 },
    compat: { supportsReasoningEffort: true },
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "max",
    },
  },
  "glm-5.4": {
    contextWindow: 1048576,
    maxTokens: 131072,
    reasoning: true,
    input: ["text", "image"],
    compat: { supportsReasoningEffort: true },
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "max",
    },
  },
  "glm-lastest": {
    contextWindow: 1048576,
    maxTokens: 131072,
    reasoning: true,
    compat: { supportsReasoningEffort: true },
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "max",
    },
  },
  "doubao-pro": { contextWindow: 128000, maxTokens: 16384, reasoning: true },
  "doubao-lite": { contextWindow: 128000, maxTokens: 16384, reasoning: false },
  "doubao-pro-256k": { contextWindow: 256000, maxTokens: 16384, reasoning: false },
  "doubao-pro-128k": { contextWindow: 128000, maxTokens: 16384, reasoning: false },
  "doubao-pro-32k": { contextWindow: 32768, maxTokens: 16384, reasoning: false },
  "doubao-lite-128k": { contextWindow: 128000, maxTokens: 16384, reasoning: false },
  "doubao-lite-32k": { contextWindow: 32768, maxTokens: 16384, reasoning: false },
  "doubao-1.5-pro-256k": { contextWindow: 256000, maxTokens: 16384, reasoning: true },
  "doubao-1.5-pro-32k": { contextWindow: 32768, maxTokens: 16384, reasoning: true },
  "doubao-1.5-lite-32k": { contextWindow: 32768, maxTokens: 16384, reasoning: true },
  "doubao-1.5-vision-pro-32k": {
    contextWindow: 32768,
    maxTokens: 16384,
    reasoning: true,
    input: ["text", "image"],
  },
  "Doubao-Seed-2.0-Code": { contextWindow: 256000, maxTokens: 16384, reasoning: false },
  "Doubao-Seed-2.0-lite": { contextWindow: 256000, maxTokens: 16384, reasoning: false },
  "Doubao-Seed-2.0-pro": { contextWindow: 256000, maxTokens: 16384, reasoning: false },
  "moonshot-v1-8k": { contextWindow: 8192, maxTokens: 8192, reasoning: false, deprecated: true },
  "moonshot-v1-32k": { contextWindow: 32768, maxTokens: 8192, reasoning: false, deprecated: true },
  "moonshot-v1-128k": {
    contextWindow: 128000,
    maxTokens: 8192,
    reasoning: false,
    deprecated: true,
  },
  "kimi-k2": {
    contextWindow: 262144,
    maxTokens: 8192,
    reasoning: false,
    deprecated: true,
  },
  "kimi-k2.5": { contextWindow: 262144, maxTokens: 8192, reasoning: true, deprecated: true },
  "kimi-k2.6": { contextWindow: 262144, maxTokens: 8192, reasoning: true },
  "kimi-k2.7-code": {
    contextWindow: 262144,
    maxTokens: 96000,
    reasoning: true,
    name: "Kimi K2.7 Code",
  },
  "kimi-k2.8": {
    name: "Kimi K2.8 Preview",
    contextWindow: 1048576,
    maxTokens: 32768,
    reasoning: true,
    input: ["text", "image"],
    compat: { supportsReasoningEffort: true },
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "max",
    },
  },
  "kimi-lastest": {
    name: "Kimi K3 (Moonshot 旗舰)",
    contextWindow: 1048576,
    maxTokens: 128000,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 21, output: 108, cacheRead: 2.1, cacheWrite: 0 },
    compat: { supportsReasoningEffort: true },
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "max",
    },
  },
  "kimi-k3": {
    name: "Kimi K3 (Moonshot 旗舰)",
    contextWindow: 1048576,
    maxTokens: 128000,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 21, output: 108, cacheRead: 2.1, cacheWrite: 0 },
    compat: { supportsReasoningEffort: true },
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "max",
    },
  },
  "kimi-k3.1-pro": {
    name: "Kimi K3.1 Pro (Moonshot 旗舰)",
    contextWindow: 1048576,
    maxTokens: 131072,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 13, output: 68, cacheRead: 1.3, cacheWrite: 0 },
    compat: { supportsReasoningEffort: true },
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "max",
    },
  },
  "abab6.5s-chat": { contextWindow: 245760, maxTokens: 16384, reasoning: false },
  "abab7-chat-preview": { contextWindow: 245760, maxTokens: 16384, reasoning: false },
  "minimax-m1": { contextWindow: 245760, maxTokens: 16384, reasoning: false },
  "MiMo-V2.5": { contextWindow: 204800, maxTokens: 32768, reasoning: true },
  "MiMo-V2.5-Pro": {
    name: "MiMo V2.5 Pro (Xiaomi 旗舰)",
    contextWindow: 1000000,
    maxTokens: 32768,
    reasoning: true,
    input: ["text", "image"],
  },
  "mimo-v2.6-pro": {
    name: "MiMo V2.6 Pro (Xiaomi 旗舰)",
    contextWindow: 1000000,
    maxTokens: 131072,
    reasoning: true,
    input: ["text", "image"],
  },
  "mimo-v2.6-flash": {
    contextWindow: 1000000,
    maxTokens: 131072,
    reasoning: true,
    input: ["text", "image"],
  },
  "MiniMax-M2.5": { contextWindow: 204800, maxTokens: 32768, reasoning: true },
  "MiniMax-M2.7": { contextWindow: 204800, maxTokens: 32768, reasoning: true },
  "MiniMax-M2.7-highspeed": { contextWindow: 204800, maxTokens: 32768, reasoning: true },
  "MiniMax-M3": {
    name: "MiniMax M3",
    contextWindow: 1000000,
    maxTokens: 32768,
    reasoning: true,
    input: ["text", "image"],
  },
  "MiniMax-M3.1-Flash": {
    name: "MiniMax M3.1 Flash",
    contextWindow: 1000000,
    maxTokens: 524288,
    reasoning: true,
    input: ["text", "image"],
    compat: { supportsReasoningEffort: true },
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "max",
    },
  },
  "MiniMax-lastest": {
    name: "MiniMax M3",
    contextWindow: 1000000,
    maxTokens: 32768,
    reasoning: true,
    input: ["text", "image"],
  },
  "claude-3-opus-20240229": {
    contextWindow: 200000,
    maxTokens: 4096,
    reasoning: false,
    input: ["text", "image"],
    deprecated: true,
  },
  "claude-3.5-sonnet-20241022": {
    contextWindow: 200000,
    maxTokens: 8192,
    reasoning: false,
    input: ["text", "image"],
    deprecated: true,
  },
  "claude-3.5-haiku-20241022": {
    contextWindow: 200000,
    maxTokens: 8192,
    reasoning: false,
    input: ["text", "image"],
    deprecated: true,
  },
  "claude-3.7-sonnet-20250219": {
    contextWindow: 200000,
    maxTokens: 8192,
    reasoning: true,
    input: ["text", "image"],
    deprecated: true,
  },
  "claude-4-sonnet-20250514": {
    contextWindow: 200000,
    maxTokens: 16384,
    reasoning: true,
    input: ["text", "image"],
    deprecated: true,
  },
  "claude-haiku-4.5": {
    contextWindow: 200000,
    maxTokens: 64000,
    reasoning: true,
    input: ["text", "image"],
  },
  "claude-sonnet-4-6": {
    contextWindow: 1000000,
    maxTokens: 64000,
    reasoning: true,
    input: ["text", "image"],
  },
  "claude-opus-4-6": {
    contextWindow: 1000000,
    maxTokens: 64000,
    reasoning: true,
    input: ["text", "image"],
  },
  "claude-4.8-opus": {
    contextWindow: 1000000,
    maxTokens: 64000,
    reasoning: true,
    input: ["text", "image"],
  },
  "claude-sonnet-5": {
    contextWindow: 1000000,
    maxTokens: 128000,
    reasoning: true,
    input: ["text", "image"],
    name: "Claude Sonnet 5",
  },
  "claude-opus-5": {
    contextWindow: 1000000,
    maxTokens: 128000,
    reasoning: true,
    input: ["text", "image"],
  },
  "claude-haiku-5.5": {
    contextWindow: 1000000,
    maxTokens: 128000,
    reasoning: true,
    input: ["text", "image"],
  },
  "claude-sonnet-5.5": {
    contextWindow: 1000000,
    maxTokens: 128000,
    reasoning: true,
    input: ["text", "image"],
  },
  "claude-opus-5.5": {
    contextWindow: 1000000,
    maxTokens: 128000,
    reasoning: true,
    input: ["text", "image"],
  },
  "claude-sonnet-5.6": {
    contextWindow: 1000000,
    maxTokens: 128000,
    reasoning: true,
    input: ["text", "image"],
  },
  "claude-opus-5.6": {
    contextWindow: 1000000,
    maxTokens: 128000,
    reasoning: true,
    input: ["text", "image"],
  },
  "gpt-4o": {
    contextWindow: 128000,
    maxTokens: 16384,
    reasoning: false,
    input: ["text", "image"],
  },
  "gpt-4o-mini": {
    contextWindow: 128000,
    maxTokens: 16384,
    reasoning: false,
    input: ["text", "image"],
  },
  "gpt-4.1": {
    contextWindow: 1000000,
    maxTokens: 32768,
    reasoning: false,
    input: ["text", "image"],
  },
  "gpt-4.1-mini": {
    contextWindow: 1000000,
    maxTokens: 32768,
    reasoning: false,
    input: ["text", "image"],
  },
  "o4-mini": {
    contextWindow: 200000,
    maxTokens: 100000,
    reasoning: true,
    input: ["text", "image"],
    deprecated: true,
  },
  "o3": {
    contextWindow: 200000,
    maxTokens: 100000,
    reasoning: true,
    input: ["text", "image"],
    deprecated: true,
  },
  "gpt-5.6-luna": {
    contextWindow: 400000,
    maxTokens: 100000,
    reasoning: true,
    input: ["text", "image"],
  },
  "gpt-5.6-terra": {
    contextWindow: 400000,
    maxTokens: 100000,
    reasoning: true,
    input: ["text", "image"],
  },
  "gpt-5.6-sol": {
    contextWindow: 1050000,
    maxTokens: 128000,
    reasoning: true,
    input: ["text", "image"],
  },
  "gpt-6-luna": {
    contextWindow: 1050000,
    maxTokens: 128000,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    compat: { maxTokensField: "max_completion_tokens" },
  },
  "gpt-6-sol": {
    contextWindow: 1050000,
    maxTokens: 128000,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
    compat: { maxTokensField: "max_completion_tokens" },
  },
  "gpt-6.1-sol": {
    contextWindow: 1050000,
    maxTokens: 128000,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    compat: { maxTokensField: "max_completion_tokens" },
  },
  "gpt-6.1-terra": {
    contextWindow: 1050000,
    maxTokens: 128000,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 2.5 },
    compat: { supportsReasoningEffort: true, maxTokensField: "max_completion_tokens" },
    thinkingLevelMap: {
      off: "none",
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
  },
  "gpt-6.2-sol": {
    contextWindow: 1050000,
    maxTokens: 128000,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    compat: { supportsReasoningEffort: true, maxTokensField: "max_completion_tokens" },
    thinkingLevelMap: {
      off: "low",
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
  },
  "gpt-6.3-astra": {
    contextWindow: 1050000,
    maxTokens: 128000,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
    compat: { supportsReasoningEffort: true, maxTokensField: "max_completion_tokens" },
    thinkingLevelMap: {
      off: "low",
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
  },
  "gemini-2.5-pro-preview": {
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoning: true,
    input: ["text", "image"],
  },
  "gemini-2.5-flash": {
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoning: true,
    input: ["text", "image"],
  },
  "gemini-3.1-pro-preview": {
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoning: true,
    input: ["text", "image"],
  },
  "gemini-3.5-flash": {
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoning: true,
    input: ["text", "image"],
  },
  "gemini-3.6-flash": {
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoning: true,
    input: ["text", "image"],
    thinkingLevelMap: {
      off: null,
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "high",
    },
  },
  "gemini-3.7-flash": {
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoning: true,
    input: ["text", "image"],
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "high",
    },
  },
  "gemini-3.8-flash": {
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoning: true,
    input: ["text", "image"],
    thinkingLevelMap: {
      off: null,
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "high",
    },
  },
  "gemini-4-argon": {
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoning: true,
    input: ["text", "image"],
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "high",
    },
  },
  "gemini-4-carbon": {
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoning: true,
    input: ["text", "image"],
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "high",
    },
  },
  "gemini-4-hydrogen": {
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoning: true,
    input: ["text", "image"],
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
  },
  "gemini-helium": {
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoning: true,
    input: ["text", "image"],
    thinkingLevelMap: {
      off: null,
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
  },
  "grok-4.6": {
    name: "Grok 4.6 (xAI)",
    contextWindow: 500000,
    maxTokens: 500000,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
    compat: { supportsReasoningEffort: true },
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
  },
  "grok-4.7": {
    name: "Grok 4.7 (xAI)",
    contextWindow: 500000,
    maxTokens: 500000,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
    compat: { supportsReasoningEffort: true },
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
  },
  "hy3-preview": { contextWindow: 262144, maxTokens: 16384, reasoning: false },
  "hy3": { contextWindow: 262144, maxTokens: 16384, reasoning: false },
  "hy4": {
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 6, output: 18, cacheRead: 0.3, cacheWrite: 0 },
    compat: { supportsReasoningEffort: true },
    thinkingLevelMap: {
      off: "no_think",
      minimal: "high",
      low: "high",
      medium: "high",
      high: "high",
      xhigh: "high",
    },
  },
  "hy4-flash": {
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.5, output: 2, cacheRead: 0.02, cacheWrite: 0 },
    compat: { supportsReasoningEffort: true },
    thinkingLevelMap: {
      off: "no_think",
      minimal: "high",
      low: "high",
      medium: "high",
      high: "high",
      xhigh: "high",
    },
  },
  "step-3.7-flash": {
    name: "Step 3.7 Flash (StepFun)",
    contextWindow: 262144,
    maxTokens: 262144,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 1.44, output: 8.28, cacheRead: 0.29, cacheWrite: 0 },
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "high",
    },
  },
  "step-5": {
    name: "Step 5 (StepFun)",
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 7, output: 20, cacheRead: 0.7, cacheWrite: 0 },
    compat: { supportsReasoningEffort: true },
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
  },
  "step-5-preview": {
    name: "Step 5 Preview (StepFun)",
    contextWindow: 1048576,
    maxTokens: 65536,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 7, output: 20, cacheRead: 0.7, cacheWrite: 0 },
    thinkingLevelMap: {
      off: null,
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "high",
    },
  },
  "deepseek-v3.1-terminus": {
    contextWindow: 128000,
    maxTokens: 32768,
    reasoning: true,
    compat: {
      supportsReasoningEffort: true,
      thinkingFormat: "deepseek",
      requiresReasoningContentOnAssistantMessages: true,
      reasoningEffortMap: {
        minimal: "high",
        low: "high",
        medium: "high",
        high: "high",
        xhigh: "max",
      },
    },
    deprecated: true,
  },
  "gitee-ai-deepseek-v3": {
    contextWindow: 128000,
    maxTokens: 8192,
    reasoning: false,
    compat: { requiresReasoningContentOnAssistantMessages: true },
  },
  "gitee-ai-deepseek-r1": {
    contextWindow: 131072,
    maxTokens: 32768,
    reasoning: true,
    compat: {
      supportsReasoningEffort: true,
      thinkingFormat: "deepseek",
      requiresReasoningContentOnAssistantMessages: true,
      reasoningEffortMap: {
        minimal: "high",
        low: "high",
        medium: "high",
        high: "high",
        xhigh: "max",
      },
    },
  },
  "Recommend": { contextWindow: 128000, maxTokens: 16384, reasoning: false },
};
// @model-meta:end

const DEFAULT_META: MageneModelMeta = { contextWindow: 128000, maxTokens: 16384, reasoning: false };

// ---------------------------------------------------------------------------
// 网关兼容层：@model-meta 表段只记模型官方规格，这里放「某模型经某网关渠道实测后的
// 请求形状修正」。不入 canonical、不受 sync:models 覆盖；网关修好后删对应条目即回到原形状。
// 同一份修正还要存在于：axon-llm-dispenser/src/core/models.ts、pi-agent-dispenser、
// 本仓 dispenser/lib/model-resolution.ts、magene-ai-dispenser/internal/modelmeta/meta.go
// —— 改一处必须改四处。
// ---------------------------------------------------------------------------

/** 修正补丁（不是完整模型规格：只有被点名的键会被改写）。 */
export type GatewayOverlay = {
  /** 修正理由 + 实测证据 + 失效条件。改这条必须连证据一起更新，否则后人无法判断能否删。 */
  reason: string;
  compat?: Record<string, unknown>;
  thinkingLevelMap?: Record<string, string | null>;
};

/** 只按精确 id 匹配：正则误伤一个模型的思考档位，比漏配一条更难排查。 */
const GATEWAY_OVERLAYS: Record<string, GatewayOverlay> = {
  "gpt-6-luna": {
    reason:
      "迈金网关 gpt-6-luna（owned_by 七牛）的 /chat/completions 路由上 function tools 与 reasoning_effort 互斥，" +
      "且请求**省略**该参数时按非 none 默认处理 → 任何带工具的 agent 客户端必 400（实测 2026-09-24：省略/low/medium/high" +
      " 均 400，流式还被降级成 200 + 无信息量的「Provider returned 400」；显式 none 正常出 finish_reason=tool_calls）。" +
      "报错建议的 /v1/responses 在同一网关也被卡：它把 Responses 请求转成 chat 并注入 thinking 参数 → 400" +
      "「Unknown parameter: 'thinking'」，无法改走 Responses 保思考。故 off 也必须显式发 none。" +
      "上游网关 2026-09-29 另给 gpt-6 兼容说明，把这条从「网关转换缺陷」改判为**模型族自身的 API 变更**，共四条：" +
      "① max_tokens 废弃（只收 max_completion_tokens）；② temperature/top_p 不支持；③ function tools 与 reasoning_effort 互斥；" +
      "④ Responses 的 text.format 不支持 json_schema。①②③④ 当日无法复测（网关 400 api_key_monthly_quota_exceeded）；" +
      "① 由 canonical 表的 compat.maxTokensField 带上，②④ 只影响 Codex（axon 的转换代理负责剥离），本仓库不写 temperature、" +
      "不发 response_format，所以本条 overlay 就是 ③ 的落点（所有档位写 none）。" +
      "失效条件：网关/上游修好 ③ 后（带 tools 允许非 none，或省略即按 none 处理）删本条即回到 canonical 形状；" +
      "同时回头复核 ①②④ 三条，别只删一半。",
    compat: { supportsReasoningEffort: true },
    thinkingLevelMap: { off: "none", minimal: "none", low: "none", medium: "none", high: "none", xhigh: "none", max: "none" },
  },
};

/** 某模型是否命中网关兼容层（供日志/摘要说明「思考档被强制改写」及其原因）。 */
export function gatewayOverlayFor(id: string): GatewayOverlay | undefined {
  return GATEWAY_OVERLAYS[id];
}

/** 兼容层覆盖的模型 id（自检用：这些 id 必须在 KNOWN_MODELS 内，否则修正不会生效）。 */
export function gatewayOverlayIds(): string[] {
  return Object.keys(GATEWAY_OVERLAYS);
}

/** 逐键覆盖式合并（canonical 的 maxTokensField 等键保留）。 */
function applyGatewayOverlay(id: string, base: MageneModelMeta): MageneModelMeta {
  const gw = GATEWAY_OVERLAYS[id];
  if (!gw) return base;
  const out: MageneModelMeta = { ...base };
  if (gw.compat) out.compat = { ...base.compat, ...gw.compat };
  if (gw.thinkingLevelMap) out.thinkingLevelMap = { ...base.thinkingLevelMap, ...gw.thinkingLevelMap };
  return out;
}

/** 按模型 ID 推断元数据：override > 网关兼容层 > 已知表 > 正则 > 默认 */
export function resolveModelMeta(id: string, overrides: Record<string, MageneModelMeta> = loadMageneOverrides()): MageneModelMeta {
  const fromOverride = overrides[id];
  // 用户显式覆盖优先，兼容层不介入（网关修好后想用 overrides 反向覆盖仍然可行）。
  if (fromOverride) return { ...DEFAULT_META, ...fromOverride };
  const known = KNOWN_MODELS[id];
  if (known) return applyGatewayOverlay(id, known);

  const low = id.toLowerCase();
  if (/r1|reasoner/.test(low))
    return { contextWindow: 131072, maxTokens: 32768, reasoning: true, compat: DEEPSEEK_COMPAT };
  if (low.startsWith("deepseek"))
    return { contextWindow: 128000, maxTokens: 8192, reasoning: false, compat: DEEPSEEK_COMPAT };
  if (low.startsWith("qwen")) return { contextWindow: 32768, maxTokens: 8192, reasoning: true, compat: QWEN_COMPAT };
  // GLM 兑底仅在表未覆盖新型号（如 glm-5.4）时生效：取 GLM-5 系现行规格，
  // 不再用 GLM-4 时代的 131k 猜测（曾导致 glm-5.3 状态栏误显示 131k 与提前压缩）。
  if (low.startsWith("glm")) return { contextWindow: 200000, maxTokens: 131072, reasoning: true };
  if (low.startsWith("doubao")) return { contextWindow: 128000, maxTokens: 16384, reasoning: low.includes("1.5") };
  if (/^(claude|gpt|gemini)/.test(low)) return { contextWindow: 200000, maxTokens: 16384, reasoning: true };
  return DEFAULT_META;
}

export type ModelSource = "override" | "known" | "inferred" | "default";

export interface ResolvedModel {
  id: string;
  name: string;
  source: ModelSource;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  input: MageneInputType[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  thinkingLevelMap?: Record<string, string | null>;
  compat?: Record<string, unknown>;
}

/** 未声明 input / cost 时的默认值（与历史行为一致：仅文本、不计费） */
const DEFAULT_INPUT: MageneInputType[] = ["text"];
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** 把模型 ID 列表解析为注册用的模型定义 */
export function buildResolvedModels(ids: string[]): ResolvedModel[] {
  const overrides = loadMageneOverrides();
  return ids.map((id) => {
    const meta = resolveModelMeta(id, overrides);
    const source: ModelSource = overrides[id] ? "override" : KNOWN_MODELS[id] ? "known" : meta === DEFAULT_META ? "default" : "inferred";
    return {
      id,
      name: meta.name ?? id,
      source,
      contextWindow: meta.contextWindow,
      maxTokens: meta.maxTokens,
      reasoning: meta.reasoning,
      input: meta.input ?? DEFAULT_INPUT,
      cost: meta.cost ?? ZERO_COST,
      thinkingLevelMap: meta.thinkingLevelMap,
      compat: meta.compat,
    };
  });
}

// ---------------------------------------------------------------------------
// provider 注册
// ---------------------------------------------------------------------------

let activePi: ExtensionAPI | null = null;

/** 记住扩展实例（onboarding 集群注册工具时调用） */
export function bindPi(pi: ExtensionAPI): void {
  activePi = pi;
}

/** 当前是否已注册 magene provider */
export function mageneProviderRegistered(): boolean {
  return activePi !== null;
}

/** 注册/更新 magene provider（models 为空则注销） */
export function registerMageneProvider(baseUrl: string, apiKey: string, modelIds: string[]): void {
  if (!activePi) return;
  activePi.unregisterProvider("magene");
  if (modelIds.length === 0) return;
  const resolved = buildResolvedModels(modelIds);
  activePi.registerProvider("magene", {
    name: "Magene",
    baseUrl,
    apiKey,
    authHeader: true,
    api: "openai-completions",
    models: resolved.map((m) => ({
      id: m.id,
      name: m.name,
      reasoning: m.reasoning,
      input: m.input,
      cost: m.cost,
      contextWindow: m.contextWindow,
      maxTokens: m.maxTokens,
      ...(m.thinkingLevelMap ? { thinkingLevelMap: m.thinkingLevelMap } : {}),
      // 网关后端是异构上游（qwen 系拒收 developer 角色消息 → SSE error 400，deepseek 系则接受），
      // system 角色全兼容；显式声明 false（用户 override compat 里写 true 可覆盖）。
      compat: { supportsDeveloperRole: false, ...(m.compat ?? {}) },
    })),
  });
}

/** 注销 magene provider */
export function unregisterMageneProvider(): void {
  if (!activePi) return;
  activePi.unregisterProvider("magene");
}

// ---------------------------------------------------------------------------
// 状态诊断
// ---------------------------------------------------------------------------

export interface MageneStatus {
  baseUrl: string;
  baseUrlSource: MageneConfig["baseUrlSource"];
  apiKeyConfigured: boolean;
  apiKeySource: MageneConfig["apiKeySource"];
  envFileExists: boolean;
  providerRegistered: boolean;
  lastError?: string;
}

/** 诊断状态（不含密钥明文） */
export async function mageneStatus(timeoutMs = 15_000): Promise<MageneStatus> {
  const cfg = resolveMageneConfig();
  const status: MageneStatus = {
    baseUrl: cfg.baseUrl,
    baseUrlSource: cfg.baseUrlSource,
    apiKeyConfigured: Boolean(cfg.apiKey),
    apiKeySource: cfg.apiKeySource,
    envFileExists: existsSync(MAGENE_ENV_PATH),
    // 注意：activePi 仅在 pi 子进程内设置；本函数常被 GUI 后端（另一进程）调用，
    // 故跨进程查不到真实注册状态。改为“配置就绪”语义：凭证+URL 已落盘，pi 子进程加载扩展时会自动注册。
    providerRegistered: Boolean(cfg.apiKey) && cfg.baseUrlSource !== "default",
  };
  if (cfg.apiKey && cfg.baseUrlSource !== "default") {
    try {
      await fetchMageneModels(cfg.baseUrl, cfg.apiKey, timeoutMs);
    } catch (e: any) {
      status.lastError = e?.message ?? String(e);
    }
  }
  return status;
}
