import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { checkDispatch, describeModel, resolveDispatch, type DispatchSetting, type ModelCatalog } from './lib/dispatch.ts';
import { InvalidInput, messageOf } from './lib/errors.ts';
import { advanceEffect, RunObserver, StageWorker, startEffect, statusEffect, type RunStatus } from './lib/run.ts';
import { piStageWorker } from './lib/worker.ts';

const usage = [
  '/pipilot start [--inspect <directory>] [--model <stage>=<provider>/<model-id>[:<thinking>]] [--thinking <stage>=<level>] <brief> [evidence-file ...]',
  '/pipilot status <run-id>',
  '/pipilot resume <run-id> [new-evidence-file ...]',
  'Stages: intake, explore, cross-check, synthesize, review. Unset stages use the current /model and thinking level.',
].join('\n');
const isVerb = Schema.is(Schema.Literals(['start', 'status', 'resume']));

const parseArguments = Effect.fnUntraced(function* (line: string) {
  const tokens: string[] = [];
  let token = '', quote = '', started = false;
  for (const ch of line.trim()) {
    if (quote) { if (ch === quote) quote = ''; else token += ch; }
    else if (ch === '"' || ch === "'") { quote = ch; started = true; }
    else if (/\s/.test(ch)) { if (started) tokens.push(token); token = ''; started = false; }
    else { token += ch; started = true; }
  }
  if (quote) return yield* new InvalidInput({ message: 'Unclosed quote in path' });
  if (started) tokens.push(token);
  return tokens;
});

const startOptions = Effect.fnUntraced(function* (args: Array<string>) {
  let inspectPath: string | undefined;
  const settings: Array<DispatchSetting> = [];
  for (let flag = args[0]; flag === '--inspect' || flag === '--model' || flag === '--thinking'; flag = args[0]) {
    const value = args[1];
    if (value === undefined) return yield* new InvalidInput({ message: `${flag} needs a value\n${usage}` });
    args.splice(0, 2);
    if (flag === '--inspect') {
      if (inspectPath !== undefined) return yield* new InvalidInput({ message: 'Duplicate --inspect' });
      inspectPath = value;
    } else {
      settings.push({ flag, value });
    }
  }
  return { inspectPath, settings };
});

const modelCatalog = (ctx: ExtensionCommandContext): ModelCatalog => {
  const find = (provider: string, id: string) => ctx.modelRegistry.find(provider, id);
  return {
    find: (provider, id) => {
      const model = find(provider, id);
      return model && { provider: model.provider, id: model.id };
    },
    usable: ({ provider, id }) => {
      const model = find(provider, id);
      return model !== undefined && ctx.modelRegistry.hasConfiguredAuth(model);
    },
  };
};

const modelSummary = (run: RunStatus) => {
  const design = run.producedBy?.[`r${run.revision}/plan.json`], review = run.producedBy?.[`r${run.revision}/REVIEW.md`];
  const parts = [design && `design ${describeModel(design)}`, review && `review ${describeModel(review)}`].filter(Boolean);
  return parts.length ? `\nModels: ${parts.join(' · ')}` : '';
};

const command = Effect.fn('pipilot')(function* (pi: ExtensionAPI, line: string, ctx: ExtensionCommandContext) {
  const report = (text: string) => Effect.sync(() => pi.sendMessage({ customType: 'pipilot', content: text, display: true }));
  const [verb, ...args] = yield* parseArguments(line);
  if (!verb || verb === 'help') return yield* report(usage);
  const { inspectPath, settings } = verb === 'start' ? yield* startOptions(args) : { inspectPath: undefined, settings: [] };
  const [target, ...sources] = args;
  if (!target || !isVerb(verb) || (verb === 'status' && sources.length)) return yield* new InvalidInput({ message: usage });
  if (verb !== 'status' && !ctx.model) return yield* new InvalidInput({ message: 'Select a model with /model first' });
  const catalog = modelCatalog(ctx);
  const dispatch = yield* resolveDispatch(settings, catalog);
  if (verb === 'resume') yield* checkDispatch((yield* statusEffect(ctx.cwd, target)).dispatch, catalog);
  const id = verb === 'start' ? yield* startEffect(ctx.cwd, target, sources, { inspectPath, dispatch }) : target;
  if (verb === 'start') yield* report(`PiPilot run ${id} created. Resume with /pipilot resume ${id}`);
  const run = verb === 'status'
    ? yield* statusEffect(ctx.cwd, id)
    : yield* advanceEffect(ctx.cwd, id, { evidencePaths: verb === 'resume' ? sources : [] }).pipe(
      Effect.provideService(StageWorker, piStageWorker(ctx)),
      Effect.provideService(RunObserver, message => ctx.ui.setStatus('pipilot', `PiPilot: ${message}`)),
    );
  const hint = run.stage === 'blocked' && run.recovery ? `\nAdd evidence or a decision note: /pipilot resume ${id} <file> [...]` : '';
  yield* report(`PiPilot ${id} · ${run.stage} · revision ${run.revision}\n${run.note}${hint}${modelSummary(run)}\nRun directory: ${run.dir}`);
}, (effect, pi) => effect.pipe(
  Effect.catch(error => Effect.sync(() => pi.sendMessage({ customType: 'pipilot', content: `PiPilot error: ${error.message}`, display: true }))),
));

export default function pipilot(pi: ExtensionAPI) {
  pi.registerCommand('pipilot', {
    description: 'Turn a brief into a reviewed plan. Type /pipilot for usage.',
    handler: async (line: string, ctx: ExtensionCommandContext) => {
      try {
        await Effect.runPromise(command(pi, line, ctx), { signal: ctx.signal });
      } catch (error) {
        const content = ctx.signal?.aborted ? 'PiPilot interrupted. Resume from the last committed stage.' : `PiPilot error: ${messageOf(error)}`;
        pi.sendMessage({ customType: 'pipilot', content, display: true });
      } finally {
        ctx.ui.setStatus('pipilot', undefined);
      }
    },
  });
}
