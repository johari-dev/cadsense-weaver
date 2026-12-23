import { mSource, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";
import type { AppMcpToolSummaryAction } from "@t3tools/shared/appMcpToolPresentation";

export interface AppToolSummaryCall {
  readonly input: unknown;
  readonly output: unknown;
  readonly outcome: "completed" | "failed" | "unfinished";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function id(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

interface ToolResult {
  readonly data?: Record<string, unknown>;
  readonly failed: boolean;
}

function readResult(value: unknown, depth = 0): ToolResult {
  if (depth > 4) return { failed: false };
  if (typeof value === "string") {
    try {
      return readResult(JSON.parse(value), depth + 1);
    } catch {
      return { failed: false };
    }
  }
  if (Array.isArray(value)) {
    let data: ToolResult["data"];
    let failed = false;
    for (const block of value) {
      const record = asRecord(block);
      const text = record?.text ?? asRecord(record?.content)?.text;
      const result = readResult(asRecord(text)?.text ?? text, depth + 1);
      data ??= result.data;
      failed ||= result.failed;
    }
    return { ...(data ? { data } : {}), failed };
  }
  const record = asRecord(value);
  if (!record) return { failed: false };
  const failed =
    record.isError === true ||
    record.is_error === true ||
    (typeof record._tag === "string" && /(?:Error|Failure)$/.test(record._tag)) ||
    record.error != null;
  const content = record.structuredContent ?? record.content;
  if (content !== undefined) {
    const result = readResult(content, depth + 1);
    return { ...(result.data ? { data: result.data } : {}), failed: failed || result.failed };
  }
  return { data: record, failed };
}

function readInput(value: unknown): Record<string, unknown> | undefined {
  const input = readResult(value).data;
  // Historical Cursor items retain the MCP args envelope.
  return input && typeof input.toolName === "string" ? asRecord(input.args) : input;
}

/** MCP errors can be returned as data even when the provider completed the tool call. */
export function appToolResultIndicatesFailure(output: unknown): boolean {
  return readResult(output).failed;
}

function countEntities(ids: ReadonlyArray<string | undefined>): number {
  return (
    new Set(ids.filter((value) => value !== undefined)).size +
    ids.filter((value) => value === undefined).length
  );
}

export function summarizeT3ToolCalls(
  action: AppMcpToolSummaryAction,
  calls: ReadonlyArray<AppToolSummaryCall>,
  resolve: M = mSource,
): { label: string; failedCount: number } {
  const results = calls.map((call) => {
    const result = readResult(call.output);
    return {
      input: readInput(call.input),
      output: result.data,
      outcome: result.failed ? ("failed" as const) : call.outcome,
    };
  });
  const completed = results.filter((call) => call.outcome === "completed");
  const failedCount = results.filter((call) => call.outcome === "failed").length;
  const done = completed.length > 0;
  const selected = done ? completed : results;
  const threadIds = selected.map(
    (call) =>
      id(call.output?.threadId) ??
      id(asRecord(call.output?.thread)?.threadId) ??
      id(call.input?.threadId),
  );
  // A name means one server per environment and project: the same name elsewhere is another.
  const mcpServerIds = selected.map((call) => {
    const name = id(call.input?.name);
    return name === undefined
      ? undefined
      : `${id(call.input?.environmentId) ?? ""}\n${id(call.input?.projectId) ?? ""}\n${name}`;
  });
  let label: string;
  switch (action) {
    case "secret-request": {
      const count = selected.length;
      label = done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Asked for ${{ count }} secret`,
                other: part`Asked for ${{ count }} secrets`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to ask for ${{ count }} secret`,
                other: part`Tried to ask for ${{ count }} secrets`,
              },
            )}`,
          );
      break;
    }
    case "html-preview": {
      const count = selected.length;
      label = done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Previewed ${{ count }} HTML page`,
                other: part`Previewed ${{ count }} HTML pages`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to preview ${{ count }} HTML page`,
                other: part`Tried to preview ${{ count }} HTML pages`,
              },
            )}`,
          );
      break;
    }
    case "html-render": {
      const count = selected.length;
      label = done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Rendered ${{ count }} HTML page`,
                other: part`Rendered ${{ count }} HTML pages`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to render ${{ count }} HTML page`,
                other: part`Tried to render ${{ count }} HTML pages`,
              },
            )}`,
          );
      break;
    }
    case "cad": {
      const count = selected.length;
      label = done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Worked on the CAD draft ${{ count }} time`,
                other: part`Worked on the CAD draft ${{ count }} times`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to work on the CAD draft ${{ count }} time`,
                other: part`Tried to work on the CAD draft ${{ count }} times`,
              },
            )}`,
          );
      break;
    }
    case "send-to-user": {
      const count = selected.length;
      label = done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Sent ${{ count }} message`,
                other: part`Sent ${{ count }} messages`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to send ${{ count }} message`,
                other: part`Tried to send ${{ count }} messages`,
              },
            )}`,
          );
      break;
    }
    case "tool-search": {
      const count = selected.length;
      label = done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Searched tools ${{ count }} time`,
                other: part`Searched tools ${{ count }} times`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to search tools ${{ count }} time`,
                other: part`Tried to search tools ${{ count }} times`,
              },
            )}`,
          );
      break;
    }
    case "thread-list": {
      const count = selected.length;
      label = done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Listed threads ${{ count }} time`,
                other: part`Listed threads ${{ count }} times`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to list threads ${{ count }} time`,
                other: part`Tried to list threads ${{ count }} times`,
              },
            )}`,
          );
      break;
    }
    case "background-wait": {
      const count = selected.length;
      label = done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Updated background waits ${{ count }} time`,
                other: part`Updated background waits ${{ count }} times`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to update background waits ${{ count }} time`,
                other: part`Tried to update background waits ${{ count }} times`,
              },
            )}`,
          );
      break;
    }
    case "thread-search": {
      const count = selected.length;
      label = done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Searched threads ${{ count }} time`,
                other: part`Searched threads ${{ count }} times`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to search threads ${{ count }} time`,
                other: part`Tried to search threads ${{ count }} times`,
              },
            )}`,
          );
      break;
    }
    case "project-list": {
      const count = selected.length;
      label = done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Listed projects ${{ count }} time`,
                other: part`Listed projects ${{ count }} times`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to list projects ${{ count }} time`,
                other: part`Tried to list projects ${{ count }} times`,
              },
            )}`,
          );
      break;
    }
    case "mcp-server-list": {
      const count = selected.length;
      label = done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Checked MCP servers ${{ count }} time`,
                other: part`Checked MCP servers ${{ count }} times`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to check MCP servers ${{ count }} time`,
                other: part`Tried to check MCP servers ${{ count }} times`,
              },
            )}`,
          );
      break;
    }
    case "mcp-server-update": {
      const count = countEntities(mcpServerIds);
      label = done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Set up ${{ count }} MCP server`,
                other: part`Set up ${{ count }} MCP servers`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to set up ${{ count }} MCP server`,
                other: part`Tried to set up ${{ count }} MCP servers`,
              },
            )}`,
          );
      break;
    }
    case "mcp-server-remove": {
      const count = countEntities(mcpServerIds);
      label = done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Removed ${{ count }} MCP server`,
                other: part`Removed ${{ count }} MCP servers`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to remove ${{ count }} MCP server`,
                other: part`Tried to remove ${{ count }} MCP servers`,
              },
            )}`,
          );
      break;
    }
    case "browser": {
      const count = selected.length;
      label = done
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`Used browser ${{ count }} time`,
                other: part`Used browser ${{ count }} times`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count },
              {
                one: part`Tried to use browser ${{ count }} time`,
                other: part`Tried to use browser ${{ count }} times`,
              },
            )}`,
          );
      break;
    }
    case "thread-read": {
      if (threadIds.every((value) => value !== undefined)) {
        const count = new Set(threadIds).size;
        label = done
          ? resolve(
              msg`${plural(
                { count },
                {
                  one: part`Read ${{ count }} thread`,
                  other: part`Read ${{ count }} threads`,
                },
              )}`,
            )
          : resolve(
              msg`${plural(
                { count },
                {
                  one: part`Tried to read ${{ count }} thread`,
                  other: part`Tried to read ${{ count }} threads`,
                },
              )}`,
            );
      } else {
        const count = selected.length;
        label = done
          ? resolve(
              msg`${plural(
                { count },
                {
                  one: part`Read threads ${{ count }} time`,
                  other: part`Read threads ${{ count }} times`,
                },
              )}`,
            )
          : resolve(
              msg`${plural(
                { count },
                {
                  one: part`Tried to read threads ${{ count }} time`,
                  other: part`Tried to read threads ${{ count }} times`,
                },
              )}`,
            );
      }
      break;
    }
  }
  return { label, failedCount };
}
