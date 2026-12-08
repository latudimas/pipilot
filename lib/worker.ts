import {
  createAgentSession, createExtensionRuntime, defineTool, getAgentDir, SessionManager, SettingsManager,
  type ExtensionCommandContext, type ResourceLoader,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Effect } from '../vendor/effect.mjs';
import { attempt, attemptPromise } from './effect.ts';
import { INSPECTION_CALL_LIMIT, type Inspection } from './inspection.ts';

const path = Type.String({ description: 'Workspace-relative path within the inspection scope' });
const output = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: {} });

function openSession(ctx: ExtensionCommandContext, system: string, inspection: Inspection, signal: AbortSignal) {
  const model = ctx.model;
  if (!model) throw new Error('Select a model with /model first');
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
  return createAgentSession({
    cwd: ctx.cwd, agentDir: getAgentDir(), model, thinkingLevel: ctx.thinkingLevel,
    tools: customTools.map(tool => tool.name), customTools, resourceLoader,
    sessionManager: SessionManager.inMemory(ctx.cwd),
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
  });
}

export function inspectWithPi(ctx: ExtensionCommandContext, system: string, input: unknown, inspection: Inspection, signal: AbortSignal) {
  const program = Effect.acquireUseRelease(
    attemptPromise(() => openSession(ctx, system, inspection, signal)),
    ({ session }) => Effect.suspend(() => {
      let calls = 0;
      return Effect.acquireUseRelease(
        attempt(() => session.subscribe(event => {
          if (event.type === 'tool_execution_start' && ++calls > INSPECTION_CALL_LIMIT) void session.abort();
        })),
        () => attemptPromise(async () => {
          signal.throwIfAborted();
          await session.prompt(JSON.stringify(input));
          if (calls > INSPECTION_CALL_LIMIT) throw new Error('Inspection call budget exhausted; narrow the question or scope');
          const response = session.messages.findLast(message => message.role === 'assistant');
          if (response?.stopReason !== 'stop') throw new Error(response?.errorMessage || `Model call ended with ${response?.stopReason ?? 'no response'}`);
          return response.content.filter(part => part.type === 'text').map(part => part.text).join('');
        }),
        unsubscribe => attempt(unsubscribe),
      );
    }),
    ({ session }) => attempt(() => session.dispose()),
  );
  return Effect.runPromise(program, { signal });
}
