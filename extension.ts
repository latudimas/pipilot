import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { InvalidInput, messageOf } from './lib/errors.ts';
import { advanceEffect, RunObserver, StageWorker, startEffect, statusEffect } from './lib/run.ts';
import { piStageWorker } from './lib/worker.ts';

const usage = '/pipilot start [--inspect <directory>] <brief> [evidence-file ...] | status <run-id> | resume <run-id> [new-evidence-file ...]';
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

const command = Effect.fn('pipilot')(function* (pi: ExtensionAPI, line: string, ctx: ExtensionCommandContext) {
  const report = (text: string) => Effect.sync(() => pi.sendMessage({ customType: 'pipilot', content: text, display: true }));
  const [verb, ...args] = yield* parseArguments(line);
  if (!verb || verb === 'help') return yield* report(usage);
  const inspectPath = verb === 'start' && args[0] === '--inspect' ? args.splice(0, 2)[1] : undefined;
  const [target, ...sources] = args;
  if (!target || !isVerb(verb) || (verb === 'status' && sources.length)) return yield* new InvalidInput({ message: usage });
  if (verb !== 'status' && !ctx.model) return yield* new InvalidInput({ message: 'Select a model with /model first' });
  const id = verb === 'start' ? yield* startEffect(ctx.cwd, target, sources, { inspectPath }) : target;
  if (verb === 'start') yield* report(`PiPilot run ${id} created. Resume with /pipilot resume ${id}`);
  const run = verb === 'status'
    ? yield* statusEffect(ctx.cwd, id)
    : yield* advanceEffect(ctx.cwd, id, { evidencePaths: verb === 'resume' ? sources : [] }).pipe(
      Effect.provideService(StageWorker, piStageWorker(ctx)),
      Effect.provideService(RunObserver, message => ctx.ui.setStatus('pipilot', `PiPilot: ${message}`)),
    );
  const hint = run.stage === 'blocked' && run.recovery ? `\nAdd evidence or a decision note: /pipilot resume ${id} <file> [...]` : '';
  yield* report(`PiPilot ${id} · ${run.stage} · revision ${run.revision}\n${run.note}${hint}\nRun directory: ${run.dir}`);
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
