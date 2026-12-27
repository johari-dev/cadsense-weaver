import * as Schema from "effect/Schema";

import { OnshapeUserId } from "./cadDocument.ts";

/** Both routes must speak this version. */
export const OnshapeApiVersion = Schema.Literal("v17");
export type OnshapeApiVersion = typeof OnshapeApiVersion.Type;

const callFields = {
  /** Below `/api/<version>`, with ids already percent-encoded and no `.` or `..` segments. */
  path: Schema.String.check(Schema.isPattern(/^(?:\/(?!(?:\.|%2e){1,2}(?:\/|$))[^/?#\\\s]+)+$/i)),
  query: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
};

/**
 * A call to Onshape, failing with `OnshapeWrongAccountError` unless `accountId` is signed in. Only a
 * read may omit it, before the account is known. The caller names the route because the same GET belongs to either one:
 * `apply` covers everything from Apply to Merge or Discard except reading the checked branch's
 * model. `read` covers that and the rest, and cannot write.
 */
export const OnshapeCall = Schema.Union([
  Schema.Struct({
    ...callFields,
    route: Schema.Literal("read"),
    accountId: Schema.optionalKey(OnshapeUserId),
    method: Schema.Literal("GET"),
    /** Asks for the body as `bytes`, in this format. Absent, it arrives parsed, as `body`. */
    accept: Schema.optionalKey(
      Schema.Literals(["application/json", "model/gltf-binary", "image/*"]),
    ),
  }),
  /** The one read that Onshape takes as a POST: evaluating FeatureScript, which cannot change the model. */
  Schema.Struct({
    ...callFields,
    route: Schema.Literal("read"),
    accountId: Schema.optionalKey(OnshapeUserId),
    method: Schema.Literal("POST"),
    path: Schema.String.check(
      Schema.isPattern(
        /^\/partstudios\/d\/[0-9a-f]{24}\/[wvm]\/[0-9a-f]{24}\/e\/[0-9a-f]{24}\/featurescript$/,
      ),
    ),
    body: Schema.Json,
  }),
  Schema.Struct({
    ...callFields,
    route: Schema.Literal("apply"),
    accountId: OnshapeUserId,
    method: Schema.Literals(["GET", "POST", "DELETE"]),
    body: Schema.optionalKey(Schema.Json),
  }),
]);
export type OnshapeCall = typeof OnshapeCall.Type;

/** Any answer Onshape gave, including 4xx, unless it means one of the errors below. */
export const OnshapeResponse = Schema.Struct({
  status: Schema.Int,
  headers: Schema.Struct({
    "x-api-version": Schema.optionalKey(Schema.String),
    "x-rate-limit-remaining": Schema.optionalKey(Schema.String),
  }),
  /** Parsed JSON, absent when empty. Not validated here: tessellation bodies are too large to walk twice. */
  body: Schema.optionalKey(Schema.Unknown),
  /** Set instead of `body` for a 2xx answer to a call with `accept`. */
  bytes: Schema.optionalKey(Schema.Uint8Array),
});
export type OnshapeResponse = typeof OnshapeResponse.Type;

/** Signed out is an ordinary state to show, not an error. */
export const OnshapeSession = Schema.Union([
  Schema.TaggedStruct("signed-out", {
    /** Onshape ended a sign-in that was in use or saved. Absent when the user signed out or never signed in. */
    ended: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.TaggedStruct("signed-in", { accountId: OnshapeUserId, name: Schema.String }),
]);
export type OnshapeSession = typeof OnshapeSession.Type;

export class OnshapeSignedOutError extends Schema.TaggedError<OnshapeSignedOutError>()(
  "OnshapeSignedOutError",
  {},
) {
  override get message() {
    return "Sign in to Onshape to continue.";
  }
}

export class OnshapeWrongAccountError extends Schema.TaggedError<OnshapeWrongAccountError>()(
  "OnshapeWrongAccountError",
  { expected: OnshapeUserId, actual: OnshapeUserId },
) {
  override get message() {
    return "This model was imported with a different Onshape account. Sign in with that account to continue.";
  }
}

/**
 * Onshape refused to serve us; `limited` is a 402 or 429. Stop calling it until the user acts:
 * `retryAfterSeconds` is there to show them, not to retry on. With it, only this endpoint is limited.
 * Without it, the desktop app sends nothing more until the user opens Onshape.
 */
export class OnshapeBlockedError extends Schema.TaggedError<OnshapeBlockedError>()(
  "OnshapeBlockedError",
  {
    reason: Schema.Literals(["blocked", "limited"]),
    retryAfterSeconds: Schema.optionalKey(Schema.Number),
  },
) {
  override get message() {
    return this.reason === "limited"
      ? "Onshape is limiting requests. Try again later."
      : "Onshape blocked this request.";
  }
}

export class OnshapeVersionMismatchError extends Schema.TaggedError<OnshapeVersionMismatchError>()(
  "OnshapeVersionMismatchError",
  { expected: Schema.String, actual: Schema.String },
) {
  override get message() {
    return `Onshape now uses API ${this.actual}, but this app supports ${this.expected}. Update the app to apply changes.`;
  }
}

/** Carries no cause: a transport error can hold session headers, and this reaches clients and saved batches. */
export class OnshapeUnavailableError extends Schema.TaggedError<OnshapeUnavailableError>()(
  "OnshapeUnavailableError",
  {
    /** False only when Onshape cannot have received the call. Otherwise a write may have landed: check before retrying it. */
    maybeSent: Schema.Boolean,
    /**
     * What was wrong with Onshape's answer: an error of its own, or something this app cannot read. Absent
     * when none came, which is the only time that the connection can be to blame.
     */
    answer: Schema.optionalKey(Schema.Literals(["failed", "unreadable"])),
  },
) {
  override get message() {
    if (this.answer === undefined) return "Onshape could not be reached.";
    switch (this.answer) {
      case "failed":
        return "Onshape answered with an error. It is not the connection. Trying again in a few minutes can help.";
      case "unreadable":
        return "Onshape sent something that Weaver cannot read yet. It is not the connection, and trying again will not help.";
    }
  }
}

/** The answer is over the size this app can handle. Asking again will not help; asking for less might. */
export class OnshapeTooLargeError extends Schema.TaggedError<OnshapeTooLargeError>()(
  "OnshapeTooLargeError",
  { limitBytes: Schema.Int },
) {
  override get message() {
    return `Onshape sent more than ${Math.floor(this.limitBytes / 1024 ** 2)} MB for this model, which is too large to load.`;
  }
}

export const OnshapeError = Schema.Union([
  OnshapeSignedOutError,
  OnshapeWrongAccountError,
  OnshapeBlockedError,
  OnshapeVersionMismatchError,
  OnshapeUnavailableError,
  OnshapeTooLargeError,
]);
export type OnshapeError = typeof OnshapeError.Type;
