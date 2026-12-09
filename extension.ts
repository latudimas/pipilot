import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { checkDispatch, describeModel, resolveDispatch, type DispatchSetting, type ModelCatalog } from './lib/dispatch.ts';
import { InvalidInput, messageOf } from './lib/errors.ts';
import { isWorkerStage } from './lib/contract.ts';
import { advanceEffect, listEffect, RunObserver, StageWorker, startEffect, statusEffect, type RunListing, type RunStatus } from './lib/run.ts';
import { applyEffect, MAX_PARALLEL_UNITS, UnitWorker, type ApplyOptions } from './lib/apply.ts';
import { piStageWorker, piUnitWorker } from './lib/worker.ts';

const usage = [
  '/pipilot start [--inspect <directory>] [--model <stage>=<provider>/<model-id>[:<thinking>]] [--thinking <stage>=<level>] <brief> [evidence-file ...]',
  '/pipilot status [<run-id>]',
  '/pipilot list',
  '/pipilot resume <run-id> [new-evidence-file ...]',
  '/pipilot apply <run-id> [--verify "<command>" ...] [--verify-timeout <seconds>] [--parallel <units>] [--model implement|audit=<provider>/<model-id>[:<thinking>]] [--thinking implement|audit=<level>]',
  'Stages: intake, explore, cross-check, synthesize, review, implement, audit. Unset stages use the current /model and thinking level.',
  'apply writes and commits each unit of a ready run on the current branch, starting from a clean working tree. Each --verify command and a read-only audit must pass before a unit is committed, and a final check covers the whole change; the settings are fixed when apply first starts.',
].join('\n');
const isVerb = Schema.is(Schema.Literals(['start', 'status', 'resume']));
const NOTE_PREVIEW = 80;

const parseArguments = Effect.fnUntraced(function* (line: string) {
  const tokens: string[] = [];
  let token = '', quote = '', started = false;
  for (const ch of line.trim()) {
    if (quote) { if (ch === quote) quote = ''; else token += ch; }
    else if (ch === '"' || ch === "'") { quote = ch; started = true; }
    else if (/\s/.test(ch)) { if (started) tokens.push(token); token = ''; started = false; }
    else { token += ch; started = true; }
  }
  if (quote) return yield* new InvalidInput({ message: 'Unclosed quote' });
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

const preview = (text: string) => {
  const line = text.split('\n')[0] ?? '';
  return line.length > NOTE_PREVIEW ? `${line.slice(0, NOTE_PREVIEW - 1)}…` : line;
};

const listing = (runs: ReadonlyArray<RunListing>) => runs.length
  ? ['PiPilot runs, newest first:', ...runs.map(run => 'error' in run
    ? `${run.id} · unreadable · ${preview(run.error)}`
    : `${run.id} · ${run.stage} · r${run.revision} · ${run.startedAt} · ${preview(run.note)}`)].join('\n')
  : 'No PiPilot runs in this workspace. Start one with /pipilot start <brief>';

const applySummary = (run: RunStatus) => {
  const progress = run.apply;
  if (!progress) return '';
  const done = progress.units.filter(unit => unit.status === 'committed' || unit.status === 'skipped').length;
  const retry = progress.status === 'applied' ? '' : `\nContinue with /pipilot apply ${run.id}`;
  const checks = progress.verify?.length ? `verify: ${progress.verify.join(' ; ')}` : 'no verify commands, so no tests ran';
  const final = progress.final ? ` · final check ${progress.final.status}` : '';
  const parallel = progress.parallel ? ` · up to ${progress.parallel} units at once` : '';
  return `\nApply: ${progress.status} · ${done} of ${progress.units.length} units done${final}${parallel} · ${checks} · ${progress.note}${retry}`;
};

const applyOptions = Effect.fnUntraced(function* (args: Array<string>, ctx: ExtensionCommandContext) {
  const settings: Array<DispatchSetting> = [];
  const verify: Array<string> = [];
  let verifyTimeout: number | undefined, parallel: number | undefined;
  for (let index = 0; index < args.length;) {
    const flag = args[index];
    if (flag !== '--model' && flag !== '--thinking' && flag !== '--verify' && flag !== '--verify-timeout' && flag !== '--parallel') { index++; continue; }
    const value = args[index + 1];
    if (value === undefined) return yield* new InvalidInput({ message: `${flag} needs a value\n${usage}` });
    args.splice(index, 2);
    if (flag === '--verify') verify.push(value);
    else if (flag === '--parallel') {
      if (parallel !== undefined) return yield* new InvalidInput({ message: 'Duplicate --parallel' });
      if (!/^\d+$/.test(value)) return yield* new InvalidInput({ message: `Expected --parallel from 1 to ${MAX_PARALLEL_UNITS}` });
      parallel = Number(value);
    }
    else if (flag === '--verify-timeout') {
      if (verifyTimeout !== undefined) return yield* new InvalidInput({ message: 'Duplicate --verify-timeout' });
      if (!/^\d+$/.test(value)) return yield* new InvalidInput({ message: 'Expected --verify-timeout in whole seconds from 1 to 3600' });
      verifyTimeout = Number(value);
    } else settings.push({ flag, value });
  }
  const dispatch = yield* resolveDispatch(settings, modelCatalog(ctx));
  if (Object.keys(dispatch ?? {}).some(stage => stage !== 'implement' && stage !== 'audit')) {
    return yield* new InvalidInput({ message: `apply takes --model and --thinking only for implement and audit\n${usage}` });
  }
  const options: ApplyOptions = {
    ...(dispatch?.implement && { dispatch: dispatch.implement }),
    ...(dispatch?.audit && { auditDispatch: dispatch.audit }),
    ...(verify.length && { verify }),
    ...(verifyTimeout !== undefined && { verifyTimeout }),
    ...(parallel !== undefined && { parallel }),
  };
  return options;
});

const nextStep = (run: RunStatus) => {
  if (run.stage === 'blocked' && run.recovery) return `\nAdd evidence or a decision note: /pipilot resume ${run.id} <file> [...]`;
  if (isWorkerStage(run.stage)) return `\nResume with /pipilot resume ${run.id}`;
  if (run.stage === 'ready' && !run.apply) return `\nApply it with /pipilot apply ${run.id}`;
  return '';
};

const command = Effect.fn('pipilot')(function* (pi: ExtensionAPI, line: string, ctx: ExtensionCommandContext) {
  const report = (text: string) => Effect.sync(() => pi.sendMessage({ customType: 'pipilot', content: text, display: true }));
  const [verb, ...args] = yield* parseArguments(line);
  if (!verb || verb === 'help') return yield* report(usage);
  if (verb === 'list' || (verb === 'status' && !args.length)) {
    if (args.length) return yield* new InvalidInput({ message: usage });
    return yield* report(listing(yield* listEffect(ctx.cwd)));
  }
  if (verb === 'apply') {
    const options = yield* applyOptions(args, ctx);
    const [id, ...extra] = args;
    if (!id || extra.length) return yield* new InvalidInput({ message: usage });
    if (!ctx.model && (!options.dispatch?.model || !options.auditDispatch?.model)) {
      return yield* new InvalidInput({ message: 'Select a model with /model first' });
    }
    const current = yield* statusEffect(ctx.cwd, id);
    yield* checkDispatch({
      implement: current.apply?.dispatch ?? current.dispatch?.implement,
      audit: current.apply?.auditDispatch ?? current.dispatch?.audit,
    }, modelCatalog(ctx));
    yield* report(`Applying PiPilot run ${id}…`);
    const run = yield* applyEffect(ctx.cwd, id, options).pipe(
      Effect.provideService(UnitWorker, piUnitWorker(ctx)),
      Effect.provideService(RunObserver, message => ctx.ui.setStatus('pipilot', `PiPilot: ${message}`)),
    );
    return yield* report(`PiPilot ${id} · ${run.stage} · revision ${run.revision}${applySummary(run)}\nRun directory: ${run.dir}`);
  }
  const { inspectPath, settings } = verb === 'start' ? yield* startOptions(args) : { inspectPath: undefined, settings: [] };
  const [target, ...sources] = args;
  if (!target || !isVerb(verb) || (verb === 'status' && sources.length)) return yield* new InvalidInput({ message: usage });
  if (verb !== 'status' && !ctx.model) return yield* new InvalidInput({ message: 'Select a model with /model first' });
  const catalog = modelCatalog(ctx);
  const dispatch = yield* resolveDispatch(settings, catalog);
  if (verb === 'resume') yield* checkDispatch((yield* statusEffect(ctx.cwd, target)).dispatch, catalog);
  const id = verb === 'start' ? yield* startEffect(ctx.cwd, target, sources, { inspectPath, dispatch }) : target;
  if (verb === 'start') yield* report(`Starting PiPilot run ${id}…`);
  const run = verb === 'status'
    ? yield* statusEffect(ctx.cwd, id)
    : yield* advanceEffect(ctx.cwd, id, { evidencePaths: verb === 'resume' ? sources : [] }).pipe(
      Effect.provideService(StageWorker, piStageWorker(ctx)),
      Effect.provideService(RunObserver, message => ctx.ui.setStatus('pipilot', `PiPilot: ${message}`)),
    );
  yield* report(`PiPilot ${id} · ${run.stage} · revision ${run.revision}\n${run.note}${nextStep(run)}${modelSummary(run)}${applySummary(run)}\nRun directory: ${run.dir}`);
}, (effect, pi) => effect.pipe(
  Effect.catch(error => Effect.sync(() => pi.sendMessage({ customType: 'pipilot', content: `PiPilot error: ${error.message}`, display: true }))),
));

export default function pipilot(pi: ExtensionAPI) {
  pi.registerCommand('pipilot', {
    description: 'Turn a brief into a reviewed plan, then apply it. Type /pipilot for usage.',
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
