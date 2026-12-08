import {
  createAgentSession, createExtensionRuntime, defineTool, getAgentDir, SessionManager, SettingsManager,
  type ExtensionCommandContext, type ResourceLoader,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import type { StageDispatch, ThinkingLevel, WorkerModel } from './dispatch.ts';
import { workerCall, WorkerFailed, WorkerTruncated } from './errors.ts';
import { INSPECTION_CALL_LIMIT, type Inspection } from './inspection.ts';
import { StageWorker, type WorkerInput } from './run.ts';

const STAGE_TIMEOUT_SECONDS = 180;
const path = Type.String({ description: 'Workspace-relative path within the inspection scope' });
const output = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: {} });

type Model = NonNullable<ExtensionCommandContext['model']>;
interface StageModel { readonly model: Model; readonly thinking: ThinkingLevel | undefined }

function stageModel(ctx: ExtensionCommandContext, dispatch: StageDispatch | undefined): StageModel | undefined {
  const model = dispatch?.model ? ctx.modelRegistry.find(dispatch.model.provider, dispatch.model.id) : ctx.model;
  return model && { model, thinking: dispatch?.thinking ?? ctx.thinkingLevel };
}

const describeStageModel = ({ model, thinking }: StageModel): WorkerModel =>
  thinking ? { provider: model.provider, id: model.id, thinking } : { provider: model.provider, id: model.id };

const requireStageModel = (ctx: ExtensionCommandContext, dispatch: StageDispatch | undefined): Effect.Effect<StageModel, WorkerFailed> => {
  const resolved = stageModel(ctx, dispatch);
  if (resolved) return Effect.succeed(resolved);
  const message = dispatch?.model
    ? `Model ${dispatch.model.provider}/${dispatch.model.id} is no longer available`
    : 'Select a model with /model first';
  return Effect.fail(new WorkerFailed({ message }));
};

const unfinished = ({ model }: StageModel, stopReason: string | undefined, errorMessage: string | undefined) => stopReason === 'length'
  ? new WorkerTruncated({
    message: `${model.provider}/${model.id} reply was cut off at its ${model.maxTokens}-token output limit. `
      + 'Narrow the brief or questions, lower the thinking level, or use a model with a larger output limit',
  })
  : new WorkerFailed({ message: errorMessage || `Model call ended with ${stopReason ?? 'no response'}` });

function openSession(ctx: ExtensionCommandContext, { model, thinking }: StageModel, system: string, inspection: Inspection) {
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
    cwd: ctx.cwd, agentDir: getAgentDir(), model, thinkingLevel: thinking,
    tools: customTools.map(tool => tool.name), customTools, resourceLoader,
    sessionManager: SessionManager.inMemory(ctx.cwd),
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
  });
}

export const inspectWithPi = Effect.fn('inspectWithPi')(function* (
  ctx: ExtensionCommandContext,
  model: StageModel,
  system: string,
  input: WorkerInput,
  inspection: Inspection,
) {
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
    return yield* unfinished(model, response?.stopReason, response?.errorMessage);
  }
  return response.content.filter(part => part.type === 'text').map(part => part.text).join('');
}, Effect.scoped);

export const completeWithPi = Effect.fn('completeWithPi')(function* (
  ctx: ExtensionCommandContext,
  stageModel: StageModel,
  system: string,
  input: WorkerInput,
) {
  const { model, thinking } = stageModel;
  const timestamp = yield* Clock.currentTimeMillis;
  const reasoning = thinking === 'off' ? undefined : thinking;
  const response = yield* workerCall(signal => ctx.modelRegistry.streamSimple(model, {
    systemPrompt: system,
    messages: [{ role: 'user', content: JSON.stringify(input), timestamp }],
  }, { signal, ...(reasoning && { reasoning }) }).result());
  if (response.stopReason !== 'stop') {
    return yield* unfinished(stageModel, response.stopReason, response.errorMessage);
  }
  return response.content.filter(part => part.type === 'text').map(part => part.text).join('');
});

export const piStageWorker = (ctx: ExtensionCommandContext) => StageWorker.of({
  describe: dispatch => Effect.sync(() => {
    const resolved = stageModel(ctx, dispatch);
    return resolved && describeStageModel(resolved);
  }),
  run: ({ system, input, inspection, dispatch }) => requireStageModel(ctx, dispatch).pipe(
    Effect.flatMap(model => inspection ? inspectWithPi(ctx, model, system, input, inspection) : completeWithPi(ctx, model, system, input)),
    Effect.timeoutOrElse({
      duration: `${STAGE_TIMEOUT_SECONDS} seconds`,
      orElse: () => Effect.fail(new WorkerFailed({ message: `Model call timed out after ${STAGE_TIMEOUT_SECONDS} seconds` })),
    }),
  ),
});
