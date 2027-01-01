import { esc } from './html.js';

export interface ServicePreset {
  id: string;
  name: string;
  label: string;
  group: 'cloud' | 'local';
  baseUrl: string;
  defaultProviderId: string;
  port?: number;
}

export const SERVICE_PRESETS: readonly ServicePreset[] = [
  {
    id: 'openai',
    name: 'OpenAI',
    label: 'OpenAI — https://api.openai.com/v1',
    group: 'cloud',
    baseUrl: 'https://api.openai.com/v1',
    defaultProviderId: 'openai',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    label: 'OpenRouter — https://openrouter.ai/api/v1',
    group: 'cloud',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultProviderId: 'openrouter',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    label: 'DeepSeek — https://api.deepseek.com/v1',
    group: 'cloud',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultProviderId: 'deepseek',
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    label:
      'Google Gemini — https://generativelanguage.googleapis.com/v1beta/openai',
    group: 'cloud',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultProviderId: 'gemini',
  },
  {
    id: 'groq',
    name: 'Groq',
    label: 'Groq — https://api.groq.com/openai/v1',
    group: 'cloud',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultProviderId: 'groq',
  },
  {
    id: 'siliconflow',
    name: 'SiliconFlow',
    label: 'SiliconFlow — https://api.siliconflow.cn/v1',
    group: 'cloud',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultProviderId: 'siliconflow',
  },
  {
    id: 'dashscope',
    name: 'DashScope (Qwen)',
    label:
      'DashScope (Qwen) — https://dashscope.aliyuncs.com/compatible-mode/v1',
    group: 'cloud',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultProviderId: 'dashscope',
  },
  {
    id: 'ollama',
    name: 'Ollama',
    label: 'Ollama (:11434) — http://localhost:11434/v1',
    group: 'local',
    baseUrl: 'http://localhost:11434/v1',
    defaultProviderId: 'ollama',
    port: 11434,
  },
  {
    id: 'lmstudio',
    name: 'LM Studio',
    label: 'LM Studio (:1234) — http://localhost:1234/v1',
    group: 'local',
    baseUrl: 'http://localhost:1234/v1',
    defaultProviderId: 'lmstudio',
    port: 1234,
  },
  {
    id: 'vllm',
    name: 'vLLM',
    label: 'vLLM (:8000) — http://localhost:8000/v1',
    group: 'local',
    baseUrl: 'http://localhost:8000/v1',
    defaultProviderId: 'vllm',
    port: 8000,
  },
  {
    id: 'litellm',
    name: 'LiteLLM',
    label: 'LiteLLM (:4000) — http://localhost:4000/v1',
    group: 'local',
    baseUrl: 'http://localhost:4000/v1',
    defaultProviderId: 'litellm',
    port: 4000,
  },
  {
    id: 'oneapi',
    name: 'One API / New API',
    label: 'One API / New API (:3000) — http://localhost:3000/v1',
    group: 'local',
    baseUrl: 'http://localhost:3000/v1',
    defaultProviderId: 'oneapi',
    port: 3000,
  },
  {
    id: 'llamacpp',
    name: 'llama.cpp',
    label: 'llama.cpp (:8080) — http://localhost:8080/v1',
    group: 'local',
    baseUrl: 'http://localhost:8080/v1',
    defaultProviderId: 'llamacpp',
    port: 8080,
  },
  {
    id: 'sglang',
    name: 'SGLang',
    label: 'SGLang (:30000) — http://localhost:30000/v1',
    group: 'local',
    baseUrl: 'http://localhost:30000/v1',
    defaultProviderId: 'sglang',
    port: 30000,
  },
];

export const LOCAL_SERVICE_PRESETS = SERVICE_PRESETS.filter(
  (preset) => preset.group === 'local',
);

function normalizePresetUrl(value: string): string {
  return value.trim().replace(/\/+$/, '').toLowerCase();
}

export function findPresetById(id: string): ServicePreset | undefined {
  return SERVICE_PRESETS.find((preset) => preset.id === id);
}

export function matchPresetByUrl(url: string): ServicePreset | undefined {
  const normalized = normalizePresetUrl(url);
  if (!normalized) return undefined;
  return SERVICE_PRESETS.find(
    (preset) => normalizePresetUrl(preset.baseUrl) === normalized,
  );
}

export function presetOptionsHtml(currentUrl = ''): string {
  const matched = matchPresetByUrl(currentUrl)?.id ?? '';
  const renderGroup = (group: 'cloud' | 'local') =>
    SERVICE_PRESETS.filter((preset) => preset.group === group)
      .map(
        (preset) =>
          `<option value="${preset.id}" ${preset.id === matched ? 'selected' : ''}>${esc(preset.label)}</option>`,
      )
      .join('');
  return `<option value="" ${matched ? '' : 'selected'}>Custom endpoint</option><optgroup label="Cloud APIs">${renderGroup('cloud')}</optgroup><optgroup label="Local & self-hosted (default ports)">${renderGroup('local')}</optgroup>`;
}
