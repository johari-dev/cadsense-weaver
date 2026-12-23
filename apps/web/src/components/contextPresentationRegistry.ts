import type { KnownComposerContextKind } from "@t3tools/contracts";

export interface ContextPresentationHandler<TRecord, TRenderContext, TResult> {
  kind: KnownComposerContextKind;
  canRender?: (record: TRecord, context: TRenderContext) => boolean;
  render: (record: TRecord, context: TRenderContext) => TResult;
}

export interface ContextPresentationRegistry<TRecord, TRenderContext, TResult> {
  render(kind: string, record: TRecord | undefined, context: TRenderContext): TResult;
}

export function createContextPresentationRegistry<TRecord, TRenderContext, TResult>(options: {
  handlers: ReadonlyArray<ContextPresentationHandler<TRecord, TRenderContext, TResult>>;
  requiredKinds?: ReadonlyArray<KnownComposerContextKind>;
  fallback: (kind: string, record: TRecord | undefined, context: TRenderContext) => TResult;
}): ContextPresentationRegistry<TRecord, TRenderContext, TResult> {
  const handlers = new Map<
    KnownComposerContextKind,
    ContextPresentationHandler<TRecord, TRenderContext, TResult>
  >();
  for (const handler of options.handlers) {
    if (handlers.has(handler.kind)) {
      throw new Error(`Duplicate context presentation handler: ${handler.kind}`);
    }
    handlers.set(handler.kind, handler);
  }
  for (const kind of options.requiredKinds ?? []) {
    if (!handlers.has(kind)) {
      throw new Error(`Missing context presentation handler: ${kind}`);
    }
  }

  return {
    render(kind, record, context) {
      const handler = handlers.get(kind as KnownComposerContextKind);
      if (!handler || record === undefined || handler.canRender?.(record, context) === false) {
        return options.fallback(kind, record, context);
      }
      return handler.render(record, context);
    },
  };
}
