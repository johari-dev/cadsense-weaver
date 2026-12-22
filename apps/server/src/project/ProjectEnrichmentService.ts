import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";

import { withoutParentSpan } from "../serverActivation.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";

const DEFAULT_CACHE_CAPACITY = 512;
const DEFAULT_MAX_PENDING = 512;
const DEFAULT_CONCURRENCY = 4;
// Frequent shell reads scan ~20 files per project; icons change rarely.
const DEFAULT_FAVICON_TTL = Duration.minutes(15);
const DEFAULT_FAILURE_TTL = Duration.seconds(5);

export interface ProjectEnrichment {
  readonly faviconPath: string | null;
}

export interface ProjectEnrichmentServiceOptions {
  readonly cacheCapacity?: number;
  readonly maxPending?: number;
  readonly concurrency?: number;
}

/** Icons found in project folders, read in the background so no project read waits for them. */
export class ProjectEnrichmentService extends Context.Service<
  ProjectEnrichmentService,
  {
    readonly peek: (workspaceRoot: string) => Effect.Effect<ProjectEnrichment>;
    readonly request: (workspaceRoot: string) => Effect.Effect<void>;
    readonly getAvailable: (workspaceRoot: string) => Effect.Effect<ProjectEnrichment>;
    readonly invalidate: (workspaceRoots: Iterable<string>) => Effect.Effect<void>;
  }
>()("t3/project/ProjectEnrichmentService") {}

export const make = Effect.fn("ProjectEnrichmentService.make")(function* (
  options: ProjectEnrichmentServiceOptions = {},
) {
  const faviconResolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
  const cacheCapacity = Math.max(1, options.cacheCapacity ?? DEFAULT_CACHE_CAPACITY);
  const maxPending = Math.max(1, options.maxPending ?? DEFAULT_MAX_PENDING);
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);

  const faviconCache = yield* Cache.makeWith(
    (workspaceRoot: string) => Effect.exit(faviconResolver.resolvePath(workspaceRoot)),
    {
      capacity: cacheCapacity,
      timeToLive: Exit.match({
        onFailure: () => DEFAULT_FAILURE_TTL,
        onSuccess: (result) => (Exit.isSuccess(result) ? DEFAULT_FAVICON_TTL : DEFAULT_FAILURE_TTL),
      }),
    },
  );
  const pendingRoots = yield* Ref.make<ReadonlySet<string>>(new Set());
  const queue = yield* Effect.acquireRelease(Queue.dropping<string>(maxPending), Queue.shutdown);

  const removePending = (workspaceRoot: string) =>
    Ref.update(pendingRoots, (current) => {
      if (!current.has(workspaceRoot)) return current;
      const next = new Set(current);
      next.delete(workspaceRoot);
      return next;
    });

  const reservePending = (workspaceRoot: string) =>
    Ref.modify(pendingRoots, (current) =>
      current.has(workspaceRoot) || current.size >= maxPending
        ? ([false, current] as const)
        : ([true, new Set(current).add(workspaceRoot)] as const),
    );

  const resolveFavicon = Effect.fn("ProjectEnrichmentService.resolveFavicon")(function* (
    workspaceRoot: string,
  ) {
    const faviconPath = yield* Cache.get(faviconCache, workspaceRoot);
    if (
      Exit.isSuccess(faviconPath) ||
      Option.exists(
        Exit.findErrorOption(faviconPath),
        ProjectFaviconResolver.isMissingWorkspaceRoot,
      )
    ) {
      return;
    }
    yield* Effect.logWarning("Failed to enrich optional project metadata", {
      workspaceRoot,
      field: "faviconPath",
      cause: Cause.pretty(faviconPath.cause),
    });
  });

  const worker = Queue.take(queue).pipe(
    Effect.flatMap((workspaceRoot) =>
      resolveFavicon(workspaceRoot).pipe(Effect.ensuring(removePending(workspaceRoot))),
    ),
    Effect.forever,
    withoutParentSpan,
  );
  yield* Effect.forEach(Array.from({ length: concurrency }), () => Effect.forkScoped(worker), {
    discard: true,
  });

  // peek/request/getAvailable run per project on every shell read, inside the caller's span; own spans were ~0ms noise.
  const peek: ProjectEnrichmentService["Service"]["peek"] = Effect.fnUntraced(
    function* (workspaceRoot) {
      const cached = yield* Cache.getSuccess(faviconCache, workspaceRoot);
      return {
        faviconPath:
          Option.isSome(cached) && Exit.isSuccess(cached.value) ? cached.value.value : null,
      };
    },
  );

  const request: ProjectEnrichmentService["Service"]["request"] = Effect.fnUntraced(
    function* (workspaceRoot) {
      if (yield* Cache.has(faviconCache, workspaceRoot)) return;
      if (!(yield* reservePending(workspaceRoot))) return;
      if (yield* Queue.offer(queue, workspaceRoot)) return;
      yield* removePending(workspaceRoot);
      yield* Effect.logWarning("Project metadata enrichment queue is full", { workspaceRoot });
    },
  );

  const getAvailable: ProjectEnrichmentService["Service"]["getAvailable"] = Effect.fnUntraced(
    function* (workspaceRoot) {
      const available = yield* peek(workspaceRoot);
      yield* request(workspaceRoot);
      return available;
    },
  );

  const invalidate: ProjectEnrichmentService["Service"]["invalidate"] = Effect.fn(
    "ProjectEnrichmentService.invalidate",
  )(function* (workspaceRoots) {
    yield* Effect.forEach(
      new Set(workspaceRoots),
      (workspaceRoot) =>
        Effect.all(
          [
            Cache.invalidate(faviconCache, workspaceRoot),
            faviconResolver.invalidate(workspaceRoot),
          ],
          { concurrency: "unbounded", discard: true },
        ),
      { discard: true },
    );
  });

  return ProjectEnrichmentService.of({ peek, request, getAvailable, invalidate });
});

export const layer = Layer.effect(ProjectEnrichmentService, make());
