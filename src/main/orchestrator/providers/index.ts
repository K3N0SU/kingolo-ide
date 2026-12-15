import type { ProviderName, Settings } from '../../../shared/types';
import type { Workspace } from '../../services/workspace';
import type { ModelProvider } from '../provider';
import { AnthropicProvider } from './anthropic';
import { ClaudeCodeProvider, CodexProvider } from './cli';
import { GeminiProvider } from './gemini';
import type { FetchLike } from './http';
import { RoutingMockProvider } from './mockAssist';
import { OllamaProvider } from './ollama';
import { OpenAiCompatibleProvider } from './openai';

export interface ProviderDeps {
  workspace: Workspace;
  getKey: (provider: ProviderName) => string | undefined;
  fetch?: FetchLike;
}

export function createProvider(s: Settings, deps: ProviderDeps, purpose: 'agent' | 'completion' = 'agent'): ModelProvider {
  const model = purpose === 'completion' && s.completionModel ? s.completionModel : s.model;
  switch (s.provider) {
    case 'gemini':
      return new GeminiProvider(deps.getKey('gemini') ?? '', model);
    case 'anthropic':
      return new AnthropicProvider(deps.getKey('anthropic') ?? '', model, { fetch: deps.fetch });
    case 'openai':
      return new OpenAiCompatibleProvider(deps.getKey('openai') ?? '', model, { baseUrl: s.openaiBaseUrl, fetch: deps.fetch });
    case 'ollama':
      return new OllamaProvider(model, { baseUrl: s.ollamaBaseUrl, fetch: deps.fetch });
    case 'claude-code':
      return new ClaudeCodeProvider(model);
    case 'codex':
      return new CodexProvider(model);
    default:
      return new RoutingMockProvider(deps.workspace);
  }
}
