import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { advance, start, status } from './lib/run.mjs';
import { inspectWithPi } from './lib/worker.ts';

type Inspection = Parameters<typeof inspectWithPi>[3];
const usage = '/pipilot start [--inspect <directory>] <brief> [evidence-file ...] | status <run-id> | resume <run-id> [new-evidence-file ...]';

function argumentsOf(line: string): string[] {
  const tokens: string[] = [];
  let token = '', quote = '', started = false;
  for (const ch of line.trim()) {
    if (quote) { if (ch === quote) quote = ''; else token += ch; }
    else if (ch === '"' || ch === "'") { quote = ch; started = true; }
    else if (/\s/.test(ch)) { if (started) tokens.push(token); token = ''; started = false; }
    else { token += ch; started = true; }
  }
  if (quote) throw new Error('Unclosed quote in path');
  if (started) tokens.push(token);
  return tokens;
}

function report(pi: ExtensionAPI, text: string) {
  pi.sendMessage({ customType: 'pipilot', content: text, display: true });
}

export default function pipilot(pi: ExtensionAPI) {
  pi.registerCommand('pipilot', {
    description: 'Turn a brief into a reviewed plan. Type /pipilot for usage.',
    handler: async (line: string, ctx: ExtensionCommandContext) => {
      try {
        const [verb, ...args] = argumentsOf(line);
        if (!verb || verb === 'help') { report(pi, usage); return; }
        const scoped = verb === 'start' && args[0] === '--inspect';
        const inspectPath = scoped ? args.splice(0, 2)[1] : undefined;
        const [target, ...sources] = args;
        if (!target || !['start','status','resume'].includes(verb) || (verb === 'status' && sources.length)) throw new Error(usage);
        if (verb !== 'status' && !ctx.model) throw new Error('Select a model with /model first');
        const id = verb === 'start' ? start(ctx.cwd, target, sources, { inspectPath }) : target;
        if (verb === 'start') report(pi, `PiPilot run ${id} created. Resume with /pipilot resume ${id}`);
        const run = verb === 'status' ? status(ctx.cwd, id) : await advance(ctx.cwd, id,
          async ({ system, input, inspection }: { system: string; input: unknown; inspection?: Inspection }) => {
            const timeout = AbortSignal.timeout(180_000);
            const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
            if (inspection) return inspectWithPi(ctx, system, input, inspection, signal);
            const response = await ctx.modelRegistry.complete(ctx.model!, {
              systemPrompt: system,
              messages: [{ role: 'user', content: JSON.stringify(input), timestamp: Date.now() }],
            }, { signal });
            if (response.stopReason !== 'stop') throw new Error(`Model call ended with ${response.stopReason}`);
            return response.content.filter(c => c.type === 'text').map(c => c.text).join('');
          }, (message: string) => ctx.ui.setStatus('pipilot', `PiPilot: ${message}`),
          { evidencePaths: verb === 'resume' ? sources : [] });
        const hint = run.stage === 'blocked' && run.recovery ? `\nAdd evidence or a decision note: /pipilot resume ${id} <file> [...]` : '';
        report(pi, `PiPilot ${id} · ${run.stage} · revision ${run.revision}\n${run.note}${hint}\nRun directory: ${run.dir}`);
      } catch (e) {
        report(pi, `PiPilot error: ${e instanceof Error ? e.message : String(e)}`);
      } finally { ctx.ui.setStatus('pipilot', undefined); }
    },
  });
}
