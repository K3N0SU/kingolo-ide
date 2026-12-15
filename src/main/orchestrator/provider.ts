
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  id: string;
  name: string;
  output: unknown;
}

export type ChatMessage =
  | { role: 'user'; text: string }
  | { role: 'model'; text?: string; toolCalls: ToolCall[]; raw?: unknown }
  | { role: 'tool'; results: ToolResult[] };

export interface GenerateRequest {
  agent: 'planner' | 'worker' | 'chat' | 'complete' | 'inline-edit' | 'rename';
  taskId?: string;
  system: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface ModelTurn {
  text?: string;
  toolCalls: ToolCall[];
  raw?: unknown;
  usage?: { inputTokens: number; outputTokens: number };
}

export interface ModelProvider {
  readonly name: string;
  readonly model: string;
  generate(req: GenerateRequest): Promise<ModelTurn>;
}
