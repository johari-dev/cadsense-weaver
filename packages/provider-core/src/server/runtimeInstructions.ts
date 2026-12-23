/** Omit model and effort when the harness manages them dynamically. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}): string {
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelLabel = modelName && modelName !== model ? `${modelName} (${model})` : model;
  const modelInfo = model && model !== "auto" && model !== "default" ? `, model ${modelLabel}` : "";
  const effortInfo = effort ? `, ${effort} reasoning effort` : "";
  return `<runtime_info>You are running in Cadsense Weaver, a local desktop app (${harness}${modelInfo}${effortInfo}). Show images, video and audio with Markdown image syntax and absolute paths. Link other files you cite or make by absolute path, like [notes.md:12](/abs/path/notes.md:12).</runtime_info>`;
}

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}
