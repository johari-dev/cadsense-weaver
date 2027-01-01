// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- writes files for a person to read
/** What the run did and saw, as one page with a picture for every step. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

interface Step {
  readonly title: string;
  readonly image: string | null;
  /** What the local Onshape was asked during the step, and what others did in it. */
  readonly onshape: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<string>;
  readonly seconds: number;
  readonly error: string | null;
  /** The error is a check that saw something else. Any other one only says that the scenario got stuck. */
  readonly isFinding: boolean;
}
interface Chapter {
  readonly title: string;
  readonly steps: Array<Step>;
}

const slug = (text: string) =>
  text
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, "");
const escape = (text: string) =>
  text.replace(/[&<>"]/g, (character) => `&#${character.charCodeAt(0)};`);

/** `folder` must be new or empty, so that no report is mixed with another and nothing is lost. */
export const make = (folder: string) => {
  NodeFS.mkdirSync(folder, { recursive: true });
  if (NodeFS.readdirSync(folder).length > 0) throw new Error(`${folder} is not empty.`);
  const chapters: Array<Chapter> = [];
  const failures = () =>
    chapters.flatMap(({ title, steps }) =>
      steps.flatMap((step) => (step.error === null ? [] : [`${title}: ${step.title}`])),
    );

  return {
    folder,
    failures,
    startChapter: (title: string) => void chapters.push({ title, steps: [] }),
    /** Named after the step, so that `prove-scenario.ts` finds the same one of another run. */
    nextImage: (title: string) => {
      const steps = chapters.reduce((count, chapter) => count + chapter.steps.length, 0);
      const number = String(steps + 1).padStart(2, "0");
      return `${number}-${slug(`${chapters.at(-1)!.title} ${title}`)}.png`;
    },
    add: (step: Step) => {
      chapters.at(-1)!.steps.push(step);
      console.log(
        `${step.error === null ? "ok  " : "FAIL"} ${chapters.at(-1)!.title}: ${step.title}`,
      );
      if (step.error !== null) console.log(`     ${step.error.split("\n")[0]}`);
    },
    save: (subtitle: string) => {
      const list = (items: ReadonlyArray<string>) =>
        items.length === 0
          ? ""
          : `<ul>${items.map((item) => `<li>${escape(item)}</li>`).join("")}</ul>`;
      const stepHtml = (step: Step) => `
<section class="${step.error === null ? "" : "failed"}">
<h3>${escape(step.title)} <small>${step.seconds.toFixed(1)} s</small></h3>
${step.error === null ? "" : `<pre>${escape(step.error)}</pre>`}
${list(step.notes)}
${step.image === null ? "" : `<a href="${step.image}"><img loading="lazy" src="${step.image}" alt="${escape(step.title)}"></a>`}
${step.onshape.length === 0 ? "" : `<details><summary>Onshape, ${step.onshape.length} events</summary>${list(step.onshape)}</details>`}
</section>`;
      const failed = failures();
      NodeFS.writeFileSync(NodePath.join(folder, "report.json"), JSON.stringify({ chapters }));
      NodeFS.writeFileSync(
        NodePath.join(folder, "index.html"),
        `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>CAD panel run</title>
<style>:root{color-scheme:dark}body{margin:0 auto;max-width:1000px;padding:24px 16px;background:#000;color:#fff;font:15px/1.5 system-ui}
small,summary,li{color:#aaa}img{max-width:100%;border:1px solid #333;border-radius:8px}section{margin:0 0 32px}.failed h3{color:#ff7b72}pre{white-space:pre-wrap;color:#ffb4ae}h2{border-top:1px solid #333;padding-top:24px}</style>
<h1>CAD panel run</h1><p>${escape(subtitle)}</p>
<p>${failed.length === 0 ? "Every step passed." : `Failed: ${escape(failed.join("; "))}.`}</p>
${chapters.map((chapter) => `<h2>${escape(chapter.title)}</h2>${chapter.steps.map(stepHtml).join("")}`).join("")}
</html>`,
      );
      return NodePath.join(folder, "index.html");
    },
  };
};
