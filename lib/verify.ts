import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

export const MAX_VERIFY_COMMANDS = 8, DEFAULT_VERIFY_TIMEOUT_SECONDS = 600;
const OUTPUT_TAIL = 8 * 1024, KILL_GRACE_MS = 5000, COMMAND_LIMIT = 1000;

export const VerifyCommand = Schema.String.check(
  Schema.makeFilter(command => (command.trim().length > 0 && command.length <= COMMAND_LIMIT && !/[\0\r\n]/.test(command))
    || `expected a one-line command of at most ${COMMAND_LIMIT} characters`),
);
export const VerifyTimeout = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3600 }));

export const VerifyRun = Schema.Struct({
  command: Schema.String,
  exitCode: Schema.NullOr(Schema.Int),
  signal: Schema.optionalKey(Schema.String),
  timedOut: Schema.Boolean,
  durationMs: Schema.Int,
  outputBytes: Schema.Int,
  outputDigest: Schema.String,
  outputTail: Schema.String,
  error: Schema.optionalKey(Schema.String),
});
export type VerifyRun = typeof VerifyRun.Type;

export const passed = (run: VerifyRun) => run.exitCode === 0 && !run.timedOut && run.error === undefined;

interface Outcome {
  readonly exitCode: number | null;
  readonly signal?: string;
  readonly timedOut: boolean;
  readonly outputBytes: number;
  readonly outputDigest: string;
  readonly outputTail: string;
  readonly error?: string;
}

function execute(root: string, command: string, timeoutSeconds: number, signal: AbortSignal) {
  return new Promise<Outcome>(resolve => {
    const digest = createHash('sha256');
    let tail = Buffer.alloc(0), bytes = 0, timedOut = false, settled = false, failure: string | undefined;
    const child = spawn(command, {
      cwd: root,
      shell: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
    });
    const kill = (sig: NodeJS.Signals) => {
      if (child.pid === undefined || child.exitCode !== null) return;
      try {
        if (process.platform === 'win32') child.kill(sig);
        else process.kill(-child.pid, sig);
      } catch {
        child.kill(sig);
      }
    };
    const stop = () => {
      kill('SIGTERM');
      setTimeout(() => kill('SIGKILL'), KILL_GRACE_MS).unref();
    };
    const collect = (chunk: Buffer) => {
      bytes += chunk.length;
      digest.update(chunk);
      tail = Buffer.concat([tail, chunk]);
      if (tail.length > OUTPUT_TAIL * 2) tail = tail.subarray(tail.length - OUTPUT_TAIL);
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutSeconds * 1000);
    const abort = () => stop();
    signal.addEventListener('abort', abort, { once: true });
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('error', error => { failure = error.message; });
    child.on('close', (code, closeSignal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      const text = tail.subarray(Math.max(0, tail.length - OUTPUT_TAIL)).toString('utf8');
      resolve({
        exitCode: code,
        ...(closeSignal && { signal: closeSignal }),
        timedOut,
        outputBytes: bytes,
        outputDigest: digest.digest('hex'),
        outputTail: text,
        ...(failure && { error: failure }),
      });
    });
  });
}

export const runCommand = Effect.fnUntraced(function* (root: string, command: string, timeoutSeconds: number) {
  const started = yield* Clock.currentTimeMillis;
  const outcome = yield* Effect.promise(signal => execute(root, command, timeoutSeconds, signal));
  const finished = yield* Clock.currentTimeMillis;
  const run: VerifyRun = { command, ...outcome, durationMs: finished - started };
  return run;
});

export const runVerify = Effect.fn('runVerify')(function* (root: string, commands: ReadonlyArray<string>, timeoutSeconds: number) {
  const runs: VerifyRun[] = [];
  for (const command of commands) {
    const run = yield* runCommand(root, command, timeoutSeconds);
    runs.push(run);
    if (!passed(run)) break;
  }
  return runs;
});

export const describeRun = (run: VerifyRun) => run.timedOut
  ? `timed out: ${run.command}`
  : run.error !== undefined ? `could not start: ${run.command} (${run.error})`
  : `exit ${run.exitCode ?? run.signal ?? 'unknown'}: ${run.command}`;
