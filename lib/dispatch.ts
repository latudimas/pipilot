import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import type { WorkerStage } from './contract.ts';
import { InvalidInput } from './errors.ts';

export const DispatchStage = Schema.Literals(['intake', 'explore', 'cross_check', 'synthesize', 'review', 'implement', 'audit']);
export type DispatchStage = typeof DispatchStage.Type;
const isDispatchStage = Schema.is(DispatchStage);

export const ThinkingLevel = Schema.Literals(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export type ThinkingLevel = typeof ThinkingLevel.Type;
const isThinkingLevel = Schema.is(ThinkingLevel);

export const ModelRef = Schema.Struct({ provider: Schema.String, id: Schema.String });
export type ModelRef = typeof ModelRef.Type;

export const StageDispatch = Schema.Struct({ model: Schema.optionalKey(ModelRef), thinking: Schema.optionalKey(ThinkingLevel) });
export type StageDispatch = typeof StageDispatch.Type;

export const Dispatch = Schema.Struct({
  intake: Schema.optionalKey(StageDispatch),
  explore: Schema.optionalKey(StageDispatch),
  cross_check: Schema.optionalKey(StageDispatch),
  synthesize: Schema.optionalKey(StageDispatch),
  review: Schema.optionalKey(StageDispatch),
  implement: Schema.optionalKey(StageDispatch),
  audit: Schema.optionalKey(StageDispatch),
});
export type Dispatch = typeof Dispatch.Type;

export const WorkerModel = Schema.Struct({ provider: Schema.String, id: Schema.String, thinking: Schema.optionalKey(ThinkingLevel) });
export type WorkerModel = typeof WorkerModel.Type;

export interface ModelCatalog {
  readonly find: (provider: string, id: string) => ModelRef | undefined;
  readonly usable: (model: ModelRef) => boolean;
}

export type DispatchFlag = '--model' | '--thinking';
export interface DispatchSetting { readonly flag: DispatchFlag; readonly value: string }

export const dispatchStage = (stage: WorkerStage): DispatchStage => stage === 'draft' ? 'synthesize' : stage;

export const describeModel = (model: WorkerModel) => `${model.provider}/${model.id}${model.thinking ? ` · thinking ${model.thinking}` : ''}`;

const stageNames = 'intake, explore, cross-check, synthesize, review, implement, audit';
const thinkingNames = ThinkingLevel.literals.join(', ');

const parseStage = Effect.fnUntraced(function* (setting: DispatchSetting) {
  const separator = setting.value.indexOf('=');
  const name = separator < 0 ? '' : setting.value.slice(0, separator).replace('-', '_');
  if (!isDispatchStage(name)) {
    return yield* new InvalidInput({ message: `Expected ${setting.flag} <stage>=<value> with a stage of ${stageNames}: ${setting.value}` });
  }
  return { stage: name, value: setting.value.slice(separator + 1) };
});

const resolveModel = Effect.fnUntraced(function* (text: string, catalog: ModelCatalog) {
  const slash = text.indexOf('/');
  if (slash <= 0 || slash === text.length - 1) {
    return yield* new InvalidInput({ message: `Expected --model <stage>=<provider>/<model-id>[:<thinking>]: ${text}` });
  }
  const provider = text.slice(0, slash), id = text.slice(slash + 1);
  const colon = id.lastIndexOf(':');
  const suffix = colon < 0 ? '' : id.slice(colon + 1);
  const exact = catalog.find(provider, id);
  const trimmed = exact === undefined && isThinkingLevel(suffix) ? catalog.find(provider, id.slice(0, colon)) : undefined;
  const model = exact ?? trimmed;
  if (model === undefined) return yield* new InvalidInput({ message: `Unknown model ${text}; use the provider/id shown by /model` });
  if (!catalog.usable(model)) return yield* new InvalidInput({ message: `Model ${model.provider}/${model.id} has no configured credentials` });
  const resolved: StageDispatch = trimmed !== undefined && isThinkingLevel(suffix)
    ? { model: { provider: model.provider, id: model.id }, thinking: suffix }
    : { model: { provider: model.provider, id: model.id } };
  return resolved;
});

export const resolveDispatch = Effect.fn('resolveDispatch')(function* (
  settings: ReadonlyArray<DispatchSetting>,
  catalog: ModelCatalog,
): Effect.fn.Return<Dispatch | undefined, InvalidInput> {
  const dispatch: { -readonly [Stage in DispatchStage]?: StageDispatch } = {};
  const seen = new Set<string>();
  for (const setting of settings) {
    const { stage, value } = yield* parseStage(setting);
    if (seen.has(`${setting.flag}:${stage}`)) return yield* new InvalidInput({ message: `Duplicate ${setting.flag} for ${stage}` });
    seen.add(`${setting.flag}:${stage}`);
    const current = dispatch[stage] ?? {};
    if (setting.flag === '--model') {
      const resolved = yield* resolveModel(value, catalog);
      if (resolved.thinking !== undefined && current.thinking !== undefined) {
        return yield* new InvalidInput({ message: `Thinking level for ${stage} set twice` });
      }
      dispatch[stage] = { ...resolved, ...current };
    } else {
      if (!isThinkingLevel(value)) return yield* new InvalidInput({ message: `Expected a thinking level of ${thinkingNames}: ${value}` });
      if (current.thinking !== undefined) return yield* new InvalidInput({ message: `Thinking level for ${stage} set twice` });
      dispatch[stage] = { ...current, thinking: value };
    }
  }
  return Object.keys(dispatch).length ? dispatch : undefined;
});

export const checkDispatch = Effect.fn('checkDispatch')(function* (dispatch: Dispatch | undefined, catalog: ModelCatalog) {
  for (const setting of Object.values(dispatch ?? {})) {
    const model = setting?.model;
    if (model === undefined) continue;
    const found = catalog.find(model.provider, model.id);
    if (found === undefined || !catalog.usable(found)) {
      return yield* new InvalidInput({
        message: `This run dispatches ${model.provider}/${model.id}, which is no longer available. Restore its credentials or start a new run.`,
      });
    }
  }
});
