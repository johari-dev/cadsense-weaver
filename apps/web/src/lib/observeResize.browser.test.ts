import { expect, it, vi } from "vite-plus/test";

import { observeResize } from "./observeResize";

// Failures these guard against: a popped-out thread keeps the layout of its old size until the main
// window happens to draw; a reloaded frame is never heard again; a listener that hears nothing, or keeps hearing, after others came and went.

/** How an observer behaves whose window has nothing to draw. */
class IdleObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

/** On CI, where other tests keep the machine busy, a page can go over a second without drawing. */
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });

function box(page: Document) {
  const element = page.createElement("div");
  element.style.width = "100px";
  page.body.append(element);
  return element;
}

it("reports sizes in a popped-out window while the main window draws nothing", async () => {
  using stack = new DisposableStack();
  vi.stubGlobal("ResizeObserver", IdleObserver);
  stack.defer(() => vi.unstubAllGlobals());
  const child = window.open("about:blank", "", "popup")!;
  stack.defer(() => child.close());
  const element = box(child.document);
  const widths: Array<number> = [];
  stack.defer(observeResize(element, ([entry]) => widths.push(entry!.contentRect.width)));
  await until(() => expect(widths).toEqual([100]));
  element.style.width = "60px";
  await until(() => expect(widths).toEqual([100, 60]));
});

it("tells each listener about its own elements, in either window, until it stops", async () => {
  using stack = new DisposableStack();
  const child = window.open("about:blank", "", "popup")!;
  stack.defer(() => child.close());
  const [here, there] = [box(document), box(child.document)];
  stack.defer(() => here.remove());
  const heard: Array<string> = [];
  const listen = (name: string, elements: ReadonlyArray<Element>) =>
    observeResize(elements, (entries) => {
      for (const { target, contentRect } of entries)
        heard.push(`${name} ${target === here ? "here" : "there"} ${contentRect.width}`);
    });
  const stopBoth = listen("both", [here, there]);
  await until(() => expect(heard.toSorted()).toEqual(["both here 100", "both there 100"]));
  // A second listener hears the size at once, and the first is not told again.
  heard.length = 0;
  stack.defer(listen("late", [there]));
  await until(() => expect(heard).toEqual(["late there 100"]));
  stopBoth();
  heard.length = 0;
  there.style.width = "70px";
  await until(() => expect(heard).toEqual(["late there 70"]));
});

it("reports sizes in a frame that has reloaded", async () => {
  const frame = document.createElement("iframe");
  using stack = new DisposableStack();
  stack.defer(() => frame.remove());
  for (const load of ["first", "second"]) {
    const loaded = new Promise((resolve) =>
      frame.addEventListener("load", resolve, { once: true }),
    );
    frame.srcdoc = `<title>${load}</title><div style="width:100px"></div>`;
    // Only once, because putting it in the page again would give it a new window instead.
    if (!frame.isConnected) document.body.append(frame);
    await loaded;
    const element = frame.contentDocument!.querySelector("div")!;
    const widths: Array<number> = [];
    using _listening = {
      [Symbol.dispose]: observeResize(element, ([entry]) => widths.push(entry!.contentRect.width)),
    };
    await until(() => expect(widths, load).toEqual([100]));
    element.style.width = "60px";
    await until(() => expect(widths, load).toEqual([100, 60]));
  }
});
