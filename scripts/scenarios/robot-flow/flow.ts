// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/global-timers -- drive the desktop and time the pictures against a recording
import * as fs from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { ThreadId } from "@t3tools/contracts";
import { ask } from "../cad-panel/app.ts";

interface Input {
  readonly page: Page;
  readonly link: string;
  readonly prompt: string;
  readonly part: string;
  readonly before: number;
  readonly after: number;
  readonly read: () => {value:number; merges:number; previews:number; refreshes:number};
  readonly out: string;
  readonly startedAt: number;
}

/** Starts in a signed-in, empty thread. All changes come from chat and the panel's Send button. */
export async function playRobot(input: Input) {
  const {page,link,prompt,part,before,after,read,out,startedAt}=input;
  const panel=page.locator('section[aria-label^="CAD"]');
  const linkBox=panel.getByLabel("Onshape link");
  const send=panel.getByRole("button",{name:"Send to Onshape and merge",exact:true});
  const main=panel.getByRole("img",{name:"Onshape Main. Mates are not checked",exact:true});
  const result=panel.getByRole("region",{name:/^In Onshape(’s main|'s main)?$/});
  const time=()=>Date.now()-startedAt;
  const trace=(event:string,details:object={})=>{
    const entry={ms:time(),event,...details};
    fs.appendFileSync(join(out,"events.jsonl"),JSON.stringify(entry)+"\n");
    if (event!=="screen") console.log(entry);
  };
  const shot=async (name:string)=>{
    await page.screenshot({path:join(out,`${name}.png`)});
    trace(name,read());
  };
  const wait=async (what:string, ready:()=>boolean|Promise<boolean>, seconds=180)=>{
    for(const limit=Date.now()+seconds*1000;!(await ready());){
      if(Date.now()>limit)throw new Error(`Timed out waiting for ${what}`);
      await new Promise(resolve=>setTimeout(resolve,100));
    }
  };
  const threadId=ThreadId.make(await page.evaluate(()=>decodeURIComponent(location.hash.split("/").at(-1)!)));
  const problems=new Set<string>();
  let watching=false;
  let exact=false;
  let changed=false;
  let last="";
  let seen="";
  await page.exposeFunction("robotFrame",(screen:{at:number;live:boolean;assembly:boolean;status:string;bounds:number[];picked:string})=>{
    const {at,...state}=screen;
    fs.appendFileSync(join(out,"events.jsonl"), JSON.stringify({ms:at-startedAt,event:"screen",...state})+"\n");
    last=screen.status;
    if(!watching)return;
    if(!screen.live)problems.add("The live model disappeared");
    if(!screen.assembly)problems.add("The assembly was replaced by a part");
    if(/Loading the (model|newest model)|no model to show/i.test(screen.status))problems.add("The panel went back to loading");
    if(changed && !exact && /Local only|Exact shape/.test(last) && seen!==last){trace("preview",{status:last}); seen=last;}
    if(exact && screen.picked==="")problems.add("The selected part was lost");
  });
  await page.evaluate(()=>{
    const root=document.querySelector('section[aria-label^="CAD"]')!;
    let previous="";
    const observe=()=>{
      const canvas=Array.from(root.querySelectorAll("canvas")).find((one)=>!one.closest('[role="group"]') && one.style.position!=="absolute" && one.checkVisibility());
      const box=canvas?.getBoundingClientRect();
      const status=Array.from(root.querySelectorAll<HTMLElement>('[role="status"],[role="alert"]')).map(one=>one.innerText).join(" ");
      const picked=root.querySelector('[data-cad-in-use="picked"]')?.getAttribute('data-cad-in-use')??"";
      const state={live:!!box?.width,assembly:!!root.querySelector('[data-parts-list], [aria-label*=" parts"], [data-part-sizes], [data-cad-in-use]'),picked,status,bounds:box?[box.x,box.y,box.width,box.height]:[]};
      const line=JSON.stringify(state);
      if(line!==previous){
        previous=line;
        void (window as unknown as {robotFrame:(state:object)=>Promise<void>}).robotFrame({...state,at:Date.now()});
      }
      requestAnimationFrame(observe);
    };
    observe();
  });
  try {
    await linkBox.fill(link);
    trace("open");
    await panel.getByRole("button",{name:"Open",exact:true}).click();
    await main.waitFor({timeout:240_000});
    const {assembly}=await ask(page,client=>client["cad.readAssembly"]({threadId}));
    trace("assembly",{parts:assembly.pieces.length,sources:assembly.sources.length});
    if(assembly.pieces.length < 350 || assembly.sources.length < 18)throw new Error("Expected a robot-sized assembly");
    if(read().value!==before)throw new Error("Unexpected initial dimension");
    await shot("base");
    watching=true;
    const composer=page.getByTestId("composer-editor");
    await composer.fill(prompt);
    trace("Enter");
    changed=true;
    await composer.press("Enter");
    await send.waitFor({timeout:180_000});
    const draft=await ask(page,client=>client["cad.readDraft"]({threadId}));
    trace("edit",{revision:draft.revision,features:draft.workingFeatures.length,changes:draft.variableChanges.length});
    if(draft.workingFeatures.length<180 || draft.variableChanges.length!==1)throw new Error("The large draft did not receive the shared size edit");
    await shot("draft");
    await wait("the preview branch",()=>read().previews>0);
    await wait("the exact drawing",async()=>!(await main.isVisible()) && !/Exact shape|Local only|last synced|Loading|unavailable|could not/i.test(last) && await send.isEnabled());
    await shot("exact");
    if(read().value!==before || read().merges!==0)throw new Error("Main changed before Send");
    trace("Send",{part});
    await send.click();
    await wait("one merge",()=>read().merges>0);
    await shot("merge");
    await result.waitFor({timeout:120_000});
    await shot("success");
    await result.waitFor({state:"hidden",timeout:120_000});
    trace("dismissed");
    await wait("Main confirmation",async()=>read().refreshes>0 && await main.isVisible() && !/Not confirmed|From before|Loading/.test(last));
    await shot("refreshed");
    const final=read();
    if(final.value!==after || final.merges!==1 || final.previews!==1)problems.add("Expected one preview and one merge of the new dimension");
    if(problems.size)throw new Error([...problems].join(", "));
  } catch (cause) {
    trace("failure",{reason:String(cause),status:last,...read()});
    await page.screenshot({path:join(out,"failure.png")});
    throw cause;
  } finally {
    watching=false;
  }
}
