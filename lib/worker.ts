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
import { UnitWorker, type AuditInput, type Checks, type UnitInput } from './apply.ts';
import { EDITING_CALL_LIMIT, type Editing, type Reading } from './editing.ts';

const STAGE_TIMEOUT_SECONDS = 180, UNIT_TIMEOUT_SECONDS = 1800, AUDIT_TIMEOUT_SECONDS = 900, AUDIT_CALL_LIMIT = 80;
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

type SessionTools = NonNullable<NonNullable<Parameters<typeof createAgentSession>[0]>['customTools']>;

function inspectionTools(inspection: Inspection): SessionTools {
  return [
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
}

function readingTools(reading: Reading): SessionTools {
  const file = Type.String({ description: 'Workspace-relative file path' });
  return [
    defineTool({
      name: 'read_file', label: 'Read file', description: 'Read a regular UTF-8 text file up to 256 KiB anywhere in the workspace, except hidden paths.',
      parameters: Type.Object({ path: file }),
      async execute(_id, args, toolSignal) {
        toolSignal?.throwIfAborted();
        return output(reading.readFile(args.path));
      },
    }),
    defineTool({
      name: 'list_dir', label: 'List directory', description: 'List visible files and subdirectories of a workspace directory, one level deep. Use "." for the workspace root.',
      parameters: Type.Object({ path: file }),
      async execute(_id, args, toolSignal) {
        toolSignal?.throwIfAborted();
        return output(reading.listDir(args.path));
      },
    }),
    defineTool({
      name: 'search_text', label: 'Search text', description: 'Look for a case-sensitive literal in one text file. Returns bounded excerpts and line numbers.',
      parameters: Type.Object({ path: file, query: Type.String() }),
      async execute(_id, args, toolSignal) {
        toolSignal?.throwIfAborted();
        return output(reading.searchText(args.path, args.query));
      },
    }),
  ];
}

function editingTools(editing: Editing, checks: Checks | undefined): SessionTools {
  const file = Type.String({ description: 'Workspace-relative file path' });
  const verify = checks ? [
    defineTool({
      name: 'run_checks', label: 'Run checks',
      description: `Run the project's verify commands in order, stopping at the first failure: ${checks.commands.join(' ; ')}. Returns exit codes and the end of each output.`,
      parameters: Type.Object({}),
      async execute(_id, _args, toolSignal) {
        toolSignal?.throwIfAborted();
        return output(await checks.run(toolSignal));
      },
    }),
  ] : [];
  return [
    ...verify,
    ...readingTools(editing),
    defineTool({
      name: 'write_file', label: 'Write file', description: "Create or replace a UTF-8 text file (up to 256 KiB) inside this unit's write scope. Parent directories are created.",
      parameters: Type.Object({ path: file, content: Type.String() }),
      async execute(_id, args, toolSignal) {
        toolSignal?.throwIfAborted();
        return output(editing.writeFile(args.path, args.content));
      },
    }),
    defineTool({
      name: 'edit_file', label: 'Edit file', description: "Replace one exact, unique occurrence of oldText with newText in a file inside this unit's write scope.",
      parameters: Type.Object({ path: file, oldText: Type.String(), newText: Type.String() }),
      async execute(_id, args, toolSignal) {
        toolSignal?.throwIfAborted();
        return output(editing.editFile(args.path, args.oldText, args.newText));
      },
    }),
    defineTool({
      name: 'delete_file', label: 'Delete file', description: "Delete a regular file inside this unit's write scope.",
      parameters: Type.Object({ path: file }),
      async execute(_id, args, toolSignal) {
        toolSignal?.throwIfAborted();
        return output(editing.deleteFile(args.path));
      },
    }),
  ];
}

function openSession(ctx: ExtensionCommandContext, { model, thinking }: StageModel, system: string, customTools: SessionTools) {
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

const runSession = Effect.fn('runSession')(function* (
  ctx: ExtensionCommandContext,
  model: StageModel,
  system: string,
  input: unknown,
  tools: SessionTools,
  callLimit: number,
  budgetMessage: string,
) {
  const { session } = yield* Effect.acquireRelease(
    workerCall(() => openSession(ctx, model, system, tools)),
    ({ session }) => Effect.sync(() => session.dispose()),
  );
  let calls = 0;
  yield* Effect.acquireRelease(
    Effect.sync(() => session.subscribe(event => {
      if (event.type === 'tool_execution_start' && ++calls > callLimit) void session.abort();
    })),
    unsubscribe => Effect.sync(unsubscribe),
  );
  yield* workerCall(() => session.prompt(JSON.stringify(input)));
  if (calls > callLimit) return yield* new WorkerFailed({ message: budgetMessage });
  const response = session.messages.findLast(message => message.role === 'assistant');
  if (response?.stopReason !== 'stop') {
    return yield* unfinished(model, response?.stopReason, response?.errorMessage);
  }
  return response.content.filter(part => part.type === 'text').map(part => part.text).join('');
}, Effect.scoped);

export const inspectWithPi = (ctx: ExtensionCommandContext, model: StageModel, system: string, input: WorkerInput, inspection: Inspection) =>
  runSession(ctx, model, system, input, inspectionTools(inspection), INSPECTION_CALL_LIMIT, 'Inspection call budget exhausted; narrow the question or scope');

export const implementWithPi = (
  ctx: ExtensionCommandContext, model: StageModel, system: string, input: UnitInput, editing: Editing, checks: Checks | undefined,
) =>
  runSession(ctx, model, system, input, editingTools(editing, checks), EDITING_CALL_LIMIT, 'Tool call budget exhausted; split the unit or narrow its scope');

export const auditWithPi = (ctx: ExtensionCommandContext, model: StageModel, system: string, input: AuditInput, reading: Reading) =>
  runSession(ctx, model, system, input, readingTools(reading), AUDIT_CALL_LIMIT, 'Audit tool call budget exhausted; the change may be too large to audit');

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

export const piUnitWorker = (ctx: ExtensionCommandContext) => UnitWorker.of({
  describe: dispatch => Effect.sync(() => {
    const resolved = stageModel(ctx, dispatch);
    return resolved && describeStageModel(resolved);
  }),
  run: ({ system, input, editing, checks, dispatch }) => requireStageModel(ctx, dispatch).pipe(
    Effect.flatMap(model => implementWithPi(ctx, model, system, input, editing, checks)),
    Effect.timeoutOrElse({
      duration: `${UNIT_TIMEOUT_SECONDS} seconds`,
      orElse: () => Effect.fail(new WorkerFailed({ message: `Implementation timed out after ${UNIT_TIMEOUT_SECONDS} seconds` })),
    }),
  ),
  audit: ({ system, input, reading, dispatch }) => requireStageModel(ctx, dispatch).pipe(
    Effect.flatMap(model => auditWithPi(ctx, model, system, input, reading)),
    Effect.timeoutOrElse({
      duration: `${AUDIT_TIMEOUT_SECONDS} seconds`,
      orElse: () => Effect.fail(new WorkerFailed({ message: `Audit timed out after ${AUDIT_TIMEOUT_SECONDS} seconds` })),
    }),
  ),
});
