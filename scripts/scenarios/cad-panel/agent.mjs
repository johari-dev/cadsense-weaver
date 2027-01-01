// A Codex app-server that needs no model. It speaks the real protocol to the app and calls the app's
// own MCP server over HTTP, with the address and token the app gave it. writeFakeCli installs it.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.156.1");
  process.exit(0);
}

const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const servers = new Map();
const folders = new Map();
const thread = (id, cwd) => ({
  thread: {
    id,
    sessionId: id,
    projectId: null,
    preview: "",
    ephemeral: false,
    modelProvider: "openai",
    createdAt: 1,
    updatedAt: 1,
    status: { type: "idle" },
    cwd,
    cliVersion: "0.156.1",
    source: "appServer",
    turns: [],
  },
  model: "scripted",
  modelProvider: "openai",
  cwd,
  approvalPolicy: "never",
  approvalsReviewer: "user",
  sandbox: { type: "dangerFullAccess" },
});

/** One request to the app's MCP server, which answers in JSON or as a stream of events. */
const mcpClient = ({ url, http_headers }) => {
  let session;
  const post = async (message) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...http_headers,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    });
    session = response.headers.get("mcp-session-id") ?? session;
    const text = await response.text();
    if (!response.ok) throw new Error(`MCP answered ${response.status}: ${text}`);
    const lines = text.startsWith("{")
      ? [text]
      : text.split("\n").flatMap((line) => (line.startsWith("data:") ? [line.slice(5)] : []));
    return lines.map((line) => JSON.parse(line)).find((answer) => answer.id === message.id);
  };
  const ready = (async () => {
    await post({
      id: NodeCrypto.randomUUID(),
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "scripted", version: "1" },
      },
    });
    await post({ method: "notifications/initialized" });
  })();
  return async (name, input) => {
    await ready;
    const answer = await post({
      id: NodeCrypto.randomUUID(),
      method: "tools/call",
      params: { name, arguments: input },
    });
    if (answer?.error) throw new Error(answer.error.message);
    return answer.result;
  };
};

const answerOf = (result) => {
  if (result.isError) throw new Error(JSON.stringify(result.content));
  return result.structuredContent ?? JSON.parse(result.content[0].text);
};

/** Changes a size of the part, by its feature or in the table that it is from. */
const setSize = async (use, [, name, value]) => {
  const { revision, features, variables = [] } = await use("cad_read", { search: `#${name}` });
  const featureId = /F\w+_\d|own-[\w-]+/.exec(features.join("\n"))?.[0];
  const table = /\(in "([^"]+)"/.exec(variables.join("\n"))?.[1];
  if (!featureId && !table) throw new Error(`No feature for #${name} in: ${features.join(" | ")}`);
  const { changes } = await use("cad_edit", {
    revision,
    edits: [
      featureId
        ? {
            action: "update",
            featureId,
            changes: { parameters: [{ parameterId: "lengthValue", expression: value }] },
          }
        : { action: "set_variable", table, name, expression: value },
    ],
  });
  return { changes, table };
};

const runTurn = async (threadId, turnId, input) => {
  // What the app tells it can repeat what the user wrote earlier, which is nothing to do now.
  const prompt = input.split("\n\nUser message:\n").at(-1);
  const turn = { id: turnId, items: [], itemsView: "notLoaded", error: null, startedAt: 1 };
  const notify = (method, params) => write({ jsonrpc: "2.0", method, params });
  const item = (phase, value) =>
    notify(`item/${phase}`, { threadId, turnId, item: value, [`${phase}AtMs`]: Date.now() });
  const say = async (text, delay = 0) => {
    const id = NodeCrypto.randomUUID();
    item("started", { type: "agentMessage", id, text: "" });
    for (const delta of text.match(/\S+\s*/g) ?? []) {
      notify("item/agentMessage/delta", { threadId, turnId, itemId: id, delta });
      if (delay > 0) await sleep(delay);
    }
    item("completed", { type: "agentMessage", id, text });
  };
  notify("turn/started", { threadId, turn: { ...turn, status: "inProgress", completedAt: null } });

  const call = mcpClient(servers.get(threadId));
  /** The last picture that a tool gave, which a model would look at. */
  let picture;
  const use = async (tool, input) => {
    const base = {
      type: "mcpToolCall",
      id: NodeCrypto.randomUUID(),
      server: "t3-code",
      tool,
      arguments: input,
    };
    item("started", { ...base, status: "inProgress", result: null, error: null, durationMs: null });
    const result = await call(tool, input);
    item("completed", {
      ...base,
      status: result.isError ? "failed" : "completed",
      result: { content: result.content, structuredContent: result.structuredContent ?? null },
      error: null,
      durationMs: 1,
    });
    picture = result.content?.find(({ type }) => type === "image") ?? picture;
    return answerOf(result);
  };

  /** What the subagent does once this turn is over. */
  let afterwards;
  try {
    // "Set #width to 100 mm": what a model does with the CAD tools for such a request.
    const size = /set #(\w+) to ([\d.]+ mm)/i.exec(prompt);
    // "Let a helper set #width to 94 mm": a subagent does it, after this agent is done.
    const isForHelper = size && /let a helper/i.test(prompt);
    // "Build bracket.json as a new part": features that are in the project's folder, all in one edit.
    const part = /build (\S+\.json)( as a new part)?/i.exec(prompt);
    // "Name the part Tower gusset, color #6b7075".
    const naming = /name the part (.+), color (#[0-9a-f]{6})/i.exec(prompt);
    // "What is the part called?"
    const isAsked = /what is the part called/i.test(prompt);
    // What the app put ahead of the user's words, if anything.
    const told = /what were you told/i.test(prompt) && input.split("\n\nUser message:\n");
    // "Shorten your context, then look at the part": as a long chat makes a provider do in the middle of a turn.
    const isShortened = /shorten your context/i.test(prompt);
    // "Save the milestone Wider".
    const milestone = /save the milestone (.+)/i.exec(prompt);
    // "Look at the milestone Plate". The picture goes into the project's folder.
    const kept = /look at the milestone (.+)/i.exec(prompt);
    // "Look at Arm plate on the robot". The picture goes into the project's folder.
    const look = /look at (.+) on the robot/i.exec(prompt);
    // "Place the part on the robot at 140, 80, 350 and -140, 80, 350": the open one, or one by its name.
    const place = /place (.+) on the robot at (.+)/i.exec(prompt);
    // "Place 341 of Bolt on the robot", in rows above it, as many at once as the tool takes.
    const many = /place (\d+) of (.+) on the robot/i.exec(prompt);
    // "Look at this spot", with an area that the user circled.
    const spot = /look at this spot/i.test(prompt)
      ? /^on (?:a )?(?:face|cut) .*: middle ([-\d., ]+); reaches .*$/m.exec(prompt)
      : null;
    const long = /write for (\d+) seconds/i.exec(prompt);
    if (prompt === "Raise the lift to 1500 mm") {
      const revision = /Assembly revision ([\w.-]+)/.exec(input)?.[1];
      if (!revision) throw new Error("Missing assembly revision");
      const note = (event) =>
        NodeFSP.appendFile(
          NodePath.join(folders.get(threadId), "edit.jsonl"),
          JSON.stringify({ event, at: Date.now() }) + "\n",
        );
      await note("cad_edit start");
      const { changes } = await use("cad_edit", {
        revision,
        edits: [{ action: "set_variable", name: "liftHeight", expression: "1500 mm" }],
      });
      await note("cad_edit reply");
      await say(changes.join("\n"));
    } else if (prompt === "What lift height did I send?") {
      const { sent = [] } = await use("cad_read", {
        variable: "liftHeight",
      });
      const height = /#liftHeight.*?900 mm -> (\d+ mm)/.exec(sent.join("\n"))?.[1];
      if (!height) throw new Error("Missing sent lift height: " + JSON.stringify(sent));
      await say(`The lift height is ${height}.`);
    } else if (prompt === "What plate width did I just send?") {
      for (const tool of ["cad_check", "cad_read"]) {
        const { sent = [] } = await use(tool, {});
        if (!/running/i.test(sent[0]) || !/#plate_width.*80 mm -> 60 mm/.test(sent.join("\n")))
          throw new Error(tool + " missed the running send: " + JSON.stringify(sent));
      }
      await say("The send from 80 mm to 60 mm is still running.");
    } else if (prompt === "What width do we have now?") {
      const note = input.split("\n\nUser message:\n")[0];
      const width = /^#plate_width = (\d+ mm)/m.exec(note)?.[1];
      const changed = /Since your last turn: ([^.]+)/.exec(note)?.[1];
      if (!width || !changed)
        throw new Error("Missing current width or changes in turn context: " + note);
      await say(`Width now ${width} after ${changed}.`);
    } else if (
      prompt === "Widen the base plate by 10 mm" ||
      prompt === "Add another 5 mm to that width"
    ) {
      const revision = /Assembly revision ([\w.-]+)/.exec(input)?.[1];
      if (
        !revision ||
        !input.includes("Width across the base plate") ||
        !input.includes("#plate_width")
      ) {
        throw new Error("Missing shared sizes ahead of the first message");
      }
      const { changes } = await use("cad_edit", {
        revision,
        edits: [
          {
            action: "set_variable",
            name: "plate_width",
            expression: prompt.startsWith("Add") ? "95 mm" : "90 mm",
          },
        ],
      });
      await say(changes.join("\n"));
    } else if (prompt === "Make just the arm plate on the left thicker") {
      const { parts } = await use("cad_read_robot", { search: "Arm plate" });
      if (!parts[0]?.includes('2 x "Arm plate"')) throw new Error("Expected two copies");
      const ids = parts[0].split("; id ").at(-1).split(", ");
      const { where } = await use("cad_read_robot", { ids });
      const left = where.find((line) => line.includes("box X -"));
      if (!left || where.length !== 2) throw new Error("Missing plate positions");
      await say("Both plates share one design. Should I change both?");
    } else if (prompt === "What width is the bracket now?") {
      const { features } = await use("cad_read", { part: "Bracket", search: "#width" });
      await say(`Bracket width: ${features.join(" ")}`);
    } else if (prompt === "Make the bracket 16 mm thick") {
      const { revision, features } = await use("cad_read", { part: "Bracket", search: "#thk" });
      const featureId = /F\w+_\d/.exec(features.join("\n"))?.[0];
      const { changes } = await use("cad_edit", {
        revision,
        part: "Bracket",
        edits: [
          {
            action: "update",
            featureId,
            changes: { parameters: [{ parameterId: "lengthValue", expression: "16 mm" }] },
          },
        ],
      });
      await say(changes.join("\n"));
    } else if (prompt === "Make the lost flange wider") {
      const result = await call("cad_read", { part: "Lost flange" });
      if (!result.isError) throw new Error("A missing part matched");
      await say(JSON.parse(result.content[0].text).message);
    } else if (prompt === "Turn the cart back") {
      // Takes the mirror out, and with it the deletion of the originals.
      const { revision } = await use("cad_read", {});
      const edits = ["turnAround", "removeOriginals"].map((featureId) => ({
        action: "delete",
        featureId,
      }));
      const { changes } = await use("cad_edit", { revision, edits });
      await say(changes.join("\n"));
    } else if (prompt.startsWith("Delete the caster ")) {
      const { revision } = await use("cad_read", {});
      const edits = [{ action: "deletePart", part: prompt.split(" ").at(-1) }];
      const { changes, warning } = await use("cad_edit", { revision, edits });
      await say([...changes, warning].filter(Boolean).join("\n"));
    } else if (isForHelper) {
      const helper = NodeCrypto.randomUUID();
      const tell = (tool, status) =>
        item("completed", {
          type: "collabAgentToolCall",
          id: `${tool} ${helper}`,
          tool,
          status: "completed",
          senderThreadId: threadId,
          receiverThreadIds: [helper],
          agentsStates: { [helper]: { status, message: null } },
        });
      tell("spawnAgent", "running");
      afterwards = async () => {
        await sleep(3_000);
        // Nothing of what it uses is in this thread's messages.
        await setSize(async (tool, input) => answerOf(await call(tool, input)), size);
        await sleep(2_000);
        tell("listAgents", "completed");
      };
      await say("A helper does that.");
    } else if (size) {
      const [, name, value] = size;
      const { changes, table } = await setSize(use, size);
      const { problems } = await use("cad_check", {});
      await say(
        problems.length === 0
          ? `I set #${name} to ${value} in the draft. ${table ? `${changes[0]}. ` : ""}Main stays unchanged until you click Send.`
          : `The check found: ${JSON.stringify(problems)}`,
      );
    } else if (part) {
      const [, file, isNew] = part;
      const features = JSON.parse(
        await NodeFSP.readFile(NodePath.join(folders.get(threadId), file), "utf8"),
      );
      if (isNew) await use("cad_start", {});
      const { revision } = await use("cad_read", {});
      const edits = features.map((feature) => ({ action: "add", feature }));
      await use("cad_edit", { revision, edits });
      const { problems, rebuilt } = await use("cad_check", {});
      await say(
        problems.length === 0
          ? `The bracket is built on this computer. ${rebuilt[0]}`
          : `The check found: ${JSON.stringify(problems)}`,
      );
    } else if (isShortened) {
      const shortened = { type: "contextCompaction", id: NodeCrypto.randomUUID() };
      item("started", shortened);
      item("completed", shortened);
      // The app may still be storing that.
      let userSaid;
      for (let tries = 0; tries < 20 && !userSaid; tries++) {
        if (tries > 0) await sleep(250);
        ({ userSaid } = await use("cad_read", {}));
      }
      await say(userSaid ? `Weaver reminded me: ${userSaid}` : "Weaver reminded me of nothing.");
    } else if (told) {
      await say(told.length === 2 ? `The app told me: ${told[0]}` : "The app told me nothing.");
    } else if (naming || isAsked) {
      const { revision, parts } = await use("cad_check", {});
      const featureId = /; part 1 of feature ([^;]+)/.exec(parts[0])[1];
      if (naming) {
        const [, name, color] = naming;
        const edits = [{ action: "set_part", featureId, name, color }];
        await use("cad_edit", { revision, edits });
      }
      const { parts: now } = await use("cad_check", {});
      await say(`The part is ${now[0]}.`);
    } else if (milestone) {
      const name = milestone[1].trim();
      const { revision } = await use("cad_read", {});
      await use("cad_milestone", { revision, name });
      await say(`I saved the milestone ${name}.`);
    } else if (kept) {
      const { shape, notes } = await use("cad_view", { milestone: kept[1].trim() });
      const file = NodePath.join(folders.get(threadId), "milestone.jpg");
      await NodeFSP.writeFile(file, Buffer.from(picture.data, "base64"));
      await say(["I looked at the milestone.", shape, ...notes].join("\n\n"));
    } else if (spot) {
      const [line, middle] = spot;
      const { notes } = await use("cad_view", {
        views: ["isometric", "top"],
        mark: middle.split(",").map(Number),
      });
      const file = NodePath.join(folders.get(threadId), "spot.jpg");
      await NodeFSP.writeFile(file, Buffer.from(picture.data, "base64"));
      await say(["I looked at the spot.", line, ...notes].join("\n\n"));
    } else if (look) {
      const [, name] = look;
      const { parts } = await use("cad_read_robot", { search: name });
      const { notes } = await use("cad_view_robot", { highlight: [name] });
      const file = NodePath.join(folders.get(threadId), "robot.jpg");
      await NodeFSP.writeFile(file, Buffer.from(picture.data, "base64"));
      await say(["I looked at the robot.", ...parts, ...notes].join("\n\n"));
    } else if (many) {
      const [, count, name] = many;
      const { placed, parts } = await use("cad_read_robot", { search: name });
      const part = /; id ([^,;]+)/.exec(parts[0])[1];
      const edits = Array.from({ length: Number(count) }, (_, nth) => ({
        action: "place",
        part,
        name: `Row ${Math.floor(nth / 20) + 1}`,
        at: [((nth % 20) - 10) * 20, Math.floor(nth / 20) * 20 - 200, 700],
      }));
      let { revision } = placed;
      for (let from = 0; from < edits.length; from += 50)
        ({ revision } = await use("cad_place", { revision, edits: edits.slice(from, from + 50) }));
      await say(`I placed all ${count}.`);
    } else if (place) {
      const [, name, places] = place;
      const { placed, canPlace } = await use("cad_read_robot", {});
      const called = name === "the part" ? "Tower brace" : name;
      // As a real one would: by the full name in the list, if it is there.
      const offered = (canPlace ?? []).map((line) => JSON.parse(line));
      const listed = offered.find((one) => one.startsWith(`${name} (`)) ?? name;
      const edits = places.split(" and ").map((at) => ({
        action: "place",
        part: name === "the part" ? offered[0] : listed,
        name: called,
        at: at.split(",").map(Number),
        turn: [{ axis: "X", degrees: 90 }],
      }));
      const { notes } = await use("cad_place", { revision: placed.revision, edits });
      const seen = await use("cad_view_robot", { highlight: [called] });
      const file = NodePath.join(folders.get(threadId), "placed.jpg");
      await NodeFSP.writeFile(file, Buffer.from(picture.data, "base64"));
      await say(["I placed them.", `By the name ${listed}.`, ...notes, seen.robot].join("\n\n"));
    } else if (long) {
      const line = "The bracket carries the load through its base, so the thickness matters most. ";
      const words = Number(long[1]) * 40;
      const text = Array.from({ length: Math.ceil(words / 13) }, (_, index) =>
        index % 6 === 5 ? `${line}\n\n- \`#thk\` and **#width** set most sizes.\n\n` : line,
      ).join("");
      await say(text, 25);
    } else {
      await say("Ready.");
    }
  } catch (error) {
    await say(`The scripted agent stopped: ${error.message}`);
  }
  notify("turn/completed", {
    threadId,
    turn: { ...turn, status: "completed", completedAt: 2, durationMs: 1000 },
  });
  await afterwards?.();
};

const answers = {
  initialize: () => ({
    userAgent: "codex/0.156.1",
    codexHome: process.env.CODEX_HOME ?? process.cwd(),
    platformFamily: "unix",
    platformOs: "linux",
  }),
  "account/read": () => ({ account: { type: "apiKey" }, requiresOpenaiAuth: true }),
  "config/read": () => ({ config: {}, origins: {} }),
  "skills/list": () => ({ data: [] }),
  "model/list": () => ({
    data: [
      {
        id: "scripted",
        model: "scripted",
        displayName: "Scripted",
        description: "Follows a script, for tests.",
        hidden: false,
        isDefault: true,
        supportedReasoningEfforts: [],
        defaultReasoningEffort: "medium",
      },
    ],
  }),
  "thread/start": ({ cwd, config }) => {
    const id = NodeCrypto.randomUUID();
    servers.set(id, config?.["mcp_servers.t3-code"]);
    folders.set(id, cwd ?? process.cwd());
    return thread(id, cwd ?? process.cwd());
  },
  "thread/resume": ({ threadId, cwd, config }) => {
    if (config?.["mcp_servers.t3-code"]) servers.set(threadId, config["mcp_servers.t3-code"]);
    folders.set(threadId, cwd ?? process.cwd());
    return thread(threadId, cwd ?? process.cwd());
  },
  "thread/name/set": () => ({}),
  "thread/unsubscribe": () => ({ status: "unsubscribed" }),
  "thread/inject_items": () => ({}),
};

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || method === undefined) continue;
  if (method === "turn/start") {
    const turnId = NodeCrypto.randomUUID();
    const turn = {
      id: turnId,
      items: [],
      itemsView: "notLoaded",
      status: "inProgress",
      error: null,
    };
    write({ id, result: { turn } });
    const prompt = params.input.map((part) => part.text ?? "").join("\n");
    void runTurn(params.threadId, turnId, prompt);
    continue;
  }
  const answer = answers[method];
  write(
    answer
      ? { id, result: answer(params ?? {}) }
      : { id, error: { code: -32601, message: `Method ${method} not found` } },
  );
}
