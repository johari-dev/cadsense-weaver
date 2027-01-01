import { LRUCache } from "../../lib/lruCache";
import type { CadCamera, CadCapture } from "../viewer/cadViewerTypes";
import type { EncodedStill, EncodeRequest } from "./encodeStill.worker";

/** `key` tells the part, its version and the history of the draft apart. A thread can have had many. */
export interface DraftOfStill {
  readonly key: string;
  /** The part and its version alone, for as long as nobody knows the history. */
  readonly part: string;
  readonly revision: number;
}

/** The last view of a thread's model, at full quality, with what it takes to show it live again. */
export interface CadStill {
  readonly modelId: string;
  readonly camera: CadCamera;
  /** Whether it was taken in the clay view, and not in the parts' own colors. */
  readonly isClay: boolean;
  /** Whether all of the model was in it. */
  readonly isWhole: boolean;
  /** Which edit of which draft it shows. Only for a drawing that this computer made of one. */
  readonly draft?: DraftOfStill | undefined;
  /** Already painted, so putting it in the page shows it in that same frame. */
  readonly picture: HTMLCanvasElement;
}

/** A small picture of just the model in its own colors, for the row of shapes. */
export interface CadTile {
  readonly modelId: string;
  readonly tile: Blob;
}

interface StoredStill {
  readonly key: string;
  readonly modelId: string;
  readonly camera: CadCamera;
  readonly image: Blob;
  /** Missing in stills from before the row of shapes. */
  readonly tile?: Blob;
  /** Missing in stills from before the clay view, which are all in color. */
  readonly isClay?: boolean;
  /** Missing in stills from before a part that grew was fitted. */
  readonly isWhole?: boolean;
  /** Missing in stills of Main, and in those from before a draft was reopened on its own. */
  readonly draft?: DraftOfStill | undefined;
  readonly savedAt: number;
}

const DATABASE = "cadsense-weaver:cad-stills";
const STORE = "stills";
const BY_AGE = "savedAt";
const DISK_LIMIT_BYTES = 256 * 1024 * 1024;
const MEMORY_LIMIT_BYTES = 128 * 1024 * 1024;
const MAX_AGE_MS = 30 * 24 * 60 * 60_000;

const settled = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });

function openDatabase() {
  const request = indexedDB.open(DATABASE, 2);
  request.addEventListener("upgradeneeded", () => {
    // Version 1 kept pictures with a black background.
    if (request.result.objectStoreNames.contains(STORE)) request.result.deleteObjectStore(STORE);
    request.result.createObjectStore(STORE, { keyPath: "key" }).createIndex(BY_AGE, BY_AGE);
  });
  return settled(request);
}

function paint(image: ImageBitmap) {
  const picture = document.createElement("canvas");
  picture.width = image.width;
  picture.height = image.height;
  picture.getContext("bitmaprenderer")?.transferFromImageBitmap(image);
  return picture;
}

let encoder: { readonly worker: Worker; readonly waiting: Set<() => void> } | undefined;

function getEncoder() {
  if (encoder) return encoder;
  const worker = new Worker(new URL("./encodeStill.worker.ts", import.meta.url), {
    type: "module",
    name: "cad-stills",
  });
  const created = { worker, waiting: new Set<() => void>() };
  // For as long as the worker lives, so no still waits on a dead one.
  worker.addEventListener("error", () => {
    if (encoder === created) encoder = undefined;
    worker.terminate();
    for (const giveUp of created.waiting) giveUp();
  });
  encoder = created;
  return created;
}

/** In a worker, because reading a picture back from a busy graphics card can take a tenth of a second. */
async function encode(picture: HTMLCanvasElement, inColor: ImageBitmap | null) {
  const image = await createImageBitmap(picture);
  const { worker, waiting } = getEncoder();
  const { port1, port2 } = new MessageChannel();
  return new Promise<EncodedStill | null>((resolve) => {
    const finish = (encoded: EncodedStill | null) => {
      waiting.delete(giveUp);
      port1.close();
      resolve(encoded);
    };
    const giveUp = () => finish(null);
    waiting.add(giveUp);
    port1.addEventListener("message", ({ data }: MessageEvent<EncodedStill | null>) =>
      finish(data),
    );
    port1.start();
    const transfer = [image, port2, ...(inColor ? [inColor] : [])];
    worker.postMessage({ image, inColor, answer: port2 } satisfies EncodeRequest, transfer);
  });
}

const decodedBytes = ({ picture }: CadStill) => picture.width * picture.height * 4;

/**
 * Stills by thread, in memory for the recent ones and in this browser's database for the rest.
 * They only make a thread appear sooner, so a database that fails costs speed and nothing else.
 */
export function createCadStills() {
  const memory = new LRUCache<CadStill>(Number.POSITIVE_INFINITY, MEMORY_LIMIT_BYTES);
  /** All of them, because one is a few kilobytes. */
  const tiles = new Map<string, CadTile>();
  const watchers = new Map<string, Set<() => void>>();
  let database: Promise<IDBDatabase> | undefined;
  const connect = async () => {
    const connection = await openDatabase();
    // Another window is deleting or upgrading the database, and waits until everyone lets go.
    connection.addEventListener("versionchange", () => {
      connection.close();
      database = undefined;
    });
    return connection;
  };
  const store = async (mode: IDBTransactionMode) =>
    (await (database ??= connect())).transaction(STORE, mode).objectStore(STORE);
  const attempt = <T>(work: Promise<T>) =>
    work.catch((error: unknown) => {
      console.warn("CAD stills are unavailable.", error);
      return undefined;
    });

  const read = (key: string) =>
    attempt(store("readonly").then((stills) => settled<StoredStill | undefined>(stills.get(key))));

  const restore = async (stored: StoredStill) => {
    const still: CadStill = {
      modelId: stored.modelId,
      camera: stored.camera,
      isClay: stored.isClay ?? false,
      isWhole: stored.isWhole ?? false,
      draft: stored.draft,
      picture: paint(await createImageBitmap(stored.image)),
    };
    // A newer view may have been captured while this one was decoding.
    const newer = memory.get(stored.key);
    if (newer) return newer;
    memory.set(stored.key, still, decodedBytes(still));
    return still;
  };

  const write = async (stored: StoredStill) => {
    const stills = await store("readwrite");
    await settled(stills.put(stored));
    let bytes = 0;
    const newestFirst = stills.index(BY_AGE).openCursor(null, "prev");
    newestFirst.addEventListener("success", () => {
      const cursor = newestFirst.result;
      if (!cursor) return;
      const { image, savedAt } = cursor.value as StoredStill;
      bytes += image.size;
      if (bytes > DISK_LIMIT_BYTES || savedAt < Date.now() - MAX_AGE_MS) cursor.delete();
      cursor.continue();
    });
  };

  return {
    /** Only what is in memory, for the frame that cannot wait. */
    peek: (key: string) => memory.get(key),

    get: async (key: string): Promise<CadStill | null> => {
      const recent = memory.get(key);
      if (recent) return recent;
      const stored = await read(key);
      return stored ? ((await attempt(restore(stored))) ?? null) : null;
    },

    getTile: async (key: string): Promise<CadTile | null> => {
      const recent = tiles.get(key);
      if (recent) return recent;
      const stored = await read(key);
      // A newer one may have been made while this one was read.
      return (
        tiles.get(key) ?? (stored?.tile ? { modelId: stored.modelId, tile: stored.tile } : null)
      );
    },

    put: async (
      key: string,
      modelId: string,
      { camera, isWhole, image, inColor }: CadCapture,
      draft?: DraftOfStill,
    ) => {
      const isClay = inColor !== null;
      const about = { modelId, camera, isClay, isWhole, draft };
      const still: CadStill = { ...about, picture: paint(image) };
      memory.set(key, still, decodedBytes(still));
      const encoded = await attempt(encode(still.picture, inColor));
      // Newer views make this one pointless to keep.
      if (!encoded || memory.get(key) !== still) return;
      tiles.set(key, { modelId, tile: encoded.tile });
      for (const report of watchers.get(key) ?? []) report();
      const savedAt = Date.now();
      await attempt(write({ key, ...about, ...encoded, savedAt }));
    },

    /** Calls `report` after each new tile for this key, until the returned function is called. */
    watch: (key: string, report: () => void) => {
      const reports = watchers.get(key) ?? new Set();
      watchers.set(key, reports.add(report));
      return () => {
        reports.delete(report);
        if (reports.size === 0 && watchers.get(key) === reports) watchers.delete(key);
      };
    },

    /** Brings the newest stills into memory, so even a first visit shows one in its first frame. */
    warmUp: async () => {
      const stills = await attempt(store("readonly"));
      if (!stills) return;
      const newest = await attempt(
        new Promise<ReadonlyArray<StoredStill>>((resolve, reject) => {
          const found: Array<StoredStill> = [];
          const cursors = stills.index(BY_AGE).openCursor(null, "prev");
          cursors.addEventListener("error", () => reject(cursors.error));
          cursors.addEventListener("success", () => {
            const cursor = cursors.result;
            if (!cursor || found.length === WARM_STILLS) return resolve(found);
            found.push(cursor.value as StoredStill);
            cursor.continue();
          });
        }),
      );
      // Oldest first, so the newest are the last to be dropped from memory.
      for (const stored of newest?.toReversed() ?? []) {
        if (!memory.get(stored.key)) await attempt(restore(stored));
      }
    },
  };
}

const WARM_STILLS = 12;

export type CadStills = ReturnType<typeof createCadStills>;
