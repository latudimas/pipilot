import {
  createAgentSession, createExtensionRuntime, defineTool, getAgentDir, SessionManager, SettingsManager,
  type ExtensionCommandContext, type ResourceLoader,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { INSPECTION_CALL_LIMIT } from './inspection.mjs';

type Inspection = {
  readFile(path: string): unknown;
  listDir(path: string): unknown;
  searchText(path: string, query: string): unknown;
};

const path = Type.String({ description: 'Workspace-relative path within the inspection scope' });
const output = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: {} });

export async function inspectWithPi(ctx: ExtensionCommandContext, system: string, input: unknown, inspection: Inspection, signal: AbortSignal) {
  if (!ctx.model) throw new Error('Select a model with /model first');
  signal.throwIfAborted();
  const customTools = [
    defineTool({
      name: 'read_file', label: 'Read file', description: 'Read a regular UTF-8 text file up to 64 KiB within the inspection scope.',
      parameters: Type.Object({ path }),
      async execute(_id, args, toolSignal) {
        signal.throwIfAborted(); toolSignal?.throwIfAborted();
        return output(inspection.readFile(args.path));
      },
    }),
    defineTool({
      name: 'list_dir', label: 'List directory', description: 'List visible regular files and subdirectories, one level deep, within the inspection scope.',
      parameters: Type.Object({ path }),
      async execute(_id, args, toolSignal) {
        signal.throwIfAborted(); toolSignal?.throwIfAborted();
        return output(inspection.listDir(args.path));
      },
    }),
    defineTool({
      name: 'search_text', label: 'Search text', description: 'Look for a case-sensitive literal in one text file within the inspection scope. Returns bounded excerpts and line numbers.',
      parameters: Type.Object({ path, query: Type.String() }),
      async execute(_id, args, toolSignal) {
        signal.throwIfAborted(); toolSignal?.throwIfAborted();
        return output(inspection.searchText(args.path, args.query));
      },
    }),
  ];
  // No discovery of extensions, MCP servers, skills, prompt templates, or unpinned context files.
  const extensions = { extensions: [], errors: [], runtime: createExtensionRuntime() };
  const resourceLoader: ResourceLoader = {
    getExtensions: () => extensions,
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => system,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
  const { session } = await createAgentSession({
    cwd: ctx.cwd, agentDir: getAgentDir(), model: ctx.model, thinkingLevel: ctx.thinkingLevel,
    tools: customTools.map(tool => tool.name), customTools, resourceLoader,
    sessionManager: SessionManager.inMemory(ctx.cwd),
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
  });
  let calls = 0;
  const abort = () => { void session.abort(); };
  const unsubscribe = session.subscribe(event => {
    if (event.type === 'tool_execution_start' && ++calls > INSPECTION_CALL_LIMIT) abort();
  });
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    await session.prompt(JSON.stringify(input));
    signal.throwIfAborted();
    if (calls > INSPECTION_CALL_LIMIT) throw new Error('Inspection call budget exhausted; narrow the question or scope');
    const response = session.messages.findLast(message => message.role === 'assistant');
    if (response?.stopReason !== 'stop') throw new Error(response?.errorMessage || `Model call ended with ${response?.stopReason ?? 'no response'}`);
    return response.content.filter(part => part.type === 'text').map(part => part.text).join('');
  } finally {
    signal.removeEventListener('abort', abort);
    unsubscribe();
    session.dispose();
  }
}
