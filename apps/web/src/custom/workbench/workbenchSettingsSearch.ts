export const WORKBENCH_MODEL_SERVICE_LABEL = "模型服务";
export const WORKBENCH_JARVIS_LABEL = "Jarvis";
const WORKBENCH_PROMPT_AUTOCOMPLETE_LABEL = "提示词补全";

export const WORKBENCH_SETTINGS_SECTION_LABELS = {
  "/settings/model-service": WORKBENCH_MODEL_SERVICE_LABEL,
  "/settings/jarvis": WORKBENCH_JARVIS_LABEL,
} as const;

export const WORKBENCH_SETTINGS_SEARCH_ITEMS = [
  {
    id: "workbench-model-service",
    title: WORKBENCH_MODEL_SERVICE_LABEL,
    to: "/settings/model-service",
    localWorkbenchOnly: true,
    searchTerms: [
      "workbench model service gemini openai api key base url 模型服务 工作台 密钥 调度 提示词预测 冷却 接口地址",
    ],
  },
  {
    id: "workbench-jarvis",
    title: WORKBENCH_JARVIS_LABEL,
    to: "/settings/jarvis",
    localWorkbenchOnly: true,
    searchTerms: ["workbench jarvis cli bug issue 缺陷 工作台 登录 状态"],
  },
  {
    id: "prompt-autocomplete",
    title: WORKBENCH_PROMPT_AUTOCOMPLETE_LABEL,
    to: "/settings/chat",
    searchTerms: [
      "prompt autocomplete ghost text prediction tab 提示词补全 灰字 续写 纠偏 智能补全 聊天",
    ],
  },
] as const;
