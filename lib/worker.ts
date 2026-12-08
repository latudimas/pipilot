import {
  createAgentSession, createExtensionRuntime, defineTool, getAgentDir, SessionManager, SettingsManager,
  type ExtensionCommandContext, type ResourceLoader,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import { workerCall, WorkerFailed } from './errors.ts';
import { INSPECTION_CALL_LIMIT, type Inspection } from './inspection.ts';
import { StageWorker, type WorkerInput } from './run.ts';

const STAGE_TIMEOUT_SECONDS = 180;
const path = Type.String({ description: 'Workspace-relative path within the inspection scope' });
const output = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: {} });

type Model = NonNullable<ExtensionCommandContext['model']>;
const noModel = () => new WorkerFailed({ message: 'Select a model with /model first' });

function openSession(ctx: ExtensionCommandContext, model: Model, system: string, inspection: Inspection) {
  const customTools = [
    defineTool({
      name: 'read_file', label: 'Read file', description: 'Read a regular UTF-8 text file up to 64 KiB within the inspection scope.',
      parameters: Type.Object({ path }),
      async execute(_id, args, toolSignal) {
        toolSignal?.throwIfAborted();
        return output(inspection.readFile(args.path));
      },
    }),
    defineTool({
      name: 'list_dir', label: 'List directory', description: 'List visible regular files and subdirectories, one level deep, within the inspection scope.',
      parameters: Type.Object({ path }),
      async execute(_id, args, toolSignal) {
        toolSignal?.throwIfAborted();
        return output(inspection.listDir(args.path));
      },
    }),
    defineTool({
      name: 'search_text', label: 'Search text', description: 'Look for a case-sensitive literal in one text file within the inspection scope. Returns bounded excerpts and line numbers.',
      parameters: Type.Object({ path, query: Type.String() }),
      async execute(_id, args, toolSignal) {
        toolSignal?.throwIfAborted();
        return output(inspection.searchText(args.path, args.query));
      },
    }),
  ];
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

export const inspectWithPi = Effect.fn('inspectWithPi')(function* (
  ctx: ExtensionCommandContext,
  system: string,
  input: WorkerInput,
  inspection: Inspection,
) {
  const model = ctx.model;
  if (!model) return yield* noModel();
  const { session } = yield* Effect.acquireRelease(
    workerCall(() => openSession(ctx, model, system, inspection)),
    ({ session }) => Effect.sync(() => session.dispose()),
  );
  let calls = 0;
  yield* Effect.acquireRelease(
    Effect.sync(() => session.subscribe(event => {
      if (event.type === 'tool_execution_start' && ++calls > INSPECTION_CALL_LIMIT) void session.abort();
    })),
    unsubscribe => Effect.sync(unsubscribe),
  );
  yield* workerCall(() => session.prompt(JSON.stringify(input)));
  if (calls > INSPECTION_CALL_LIMIT) {
    return yield* new WorkerFailed({ message: 'Inspection call budget exhausted; narrow the question or scope' });
  }
  const response = session.messages.findLast(message => message.role === 'assistant');
  if (response?.stopReason !== 'stop') {
    return yield* new WorkerFailed({ message: response?.errorMessage || `Model call ended with ${response?.stopReason ?? 'no response'}` });
  }
  return response.content.filter(part => part.type === 'text').map(part => part.text).join('');
}, Effect.scoped);

export const completeWithPi = Effect.fn('completeWithPi')(function* (ctx: ExtensionCommandContext, system: string, input: WorkerInput) {
  const model = ctx.model;
  if (!model) return yield* noModel();
  const timestamp = yield* Clock.currentTimeMillis;
  const response = yield* workerCall(signal => ctx.modelRegistry.complete(model, {
    systemPrompt: system,
    messages: [{ role: 'user', content: JSON.stringify(input), timestamp }],
  }, { signal }));
  if (response.stopReason !== 'stop') return yield* new WorkerFailed({ message: `Model call ended with ${response.stopReason}` });
  return response.content.filter(part => part.type === 'text').map(part => part.text).join('');
});

export const piStageWorker = (ctx: ExtensionCommandContext) => StageWorker.of({
  run: ({ system, input, inspection }) => (inspection ? inspectWithPi(ctx, system, input, inspection) : completeWithPi(ctx, system, input)).pipe(
    Effect.timeoutOrElse({
      duration: `${STAGE_TIMEOUT_SECONDS} seconds`,
      orElse: () => Effect.fail(new WorkerFailed({ message: `Model call timed out after ${STAGE_TIMEOUT_SECONDS} seconds` })),
    }),
  ),
});
