import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { profileTree } from "../process-tree.mjs";

const rows = 1200;
const boundary = process.argv.includes("--boundary");
const distances = boundary ? [1, 276, 74, 20, 410, 3, 88, 52, 37, 110, 37, 37] : Array(32).fill(37);
const turns = distances.length;
const reset = process.argv.includes("--reset");
let recovering = false, recoveryStorage;
const source = `<!doctype html><title>Scrolling</title><style>
body{margin:0}section{height:52px;background:#ebf5ff;padding:3px 18px}
section:nth-child(odd){background:#fbeee2}b{color:#125}p{margin:0}
${boundary ? "section{content-visibility:auto}section:nth-child(8n+1){box-shadow:0 -28px 0 3px #3583}" :
  "aside{position:fixed;right:6px;top:6px;background:#fe7;padding:3px}"}
</style><aside>Fixed</aside><main>${Array.from({length:rows},(_,i)=>
  '<section><b>Record '+i+'</b><p>Line '+(i*3)+' with <em>nested</em> text</p></section>').join("")}</main>
<script>const distances=${JSON.stringify(distances)};let position=0;document.addEventListener('keydown', e=>{
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){
    e.preventDefault(); window.scrollBy(0,e.key==='ArrowDown'?distances[position++]:-distances[--position]);
  }
});</script>`;
const server = createServer((req,res) => res.writeHead(200, {"Content-Type":"text/html","Cache-Control":"no-store"}).end(source));
server.listen(0,"127.0.0.1");
await once(server,"listening");
const url = "http://127.0.0.1:"+server.address().port+"/";
const app = fileURLToPath(new URL("../../packages/app/dist/launch.js",import.meta.url));
Object.assign(process.env, { SDL_VIDEO_DRIVER:"dummy", SDL_AUDIO_DRIVER:"dummy", SDL_RENDER_DRIVER:"software",
  SHIA_NATIVE_JOURNEY:"1", SHIA_NATIVE_JOURNEY_SIZE:"960x682", SHIA_NATIVE_JOURNEY_POINTER_SOURCE:"replay" });
delete process.env.SHIA_NATIVE_JOURNEY_SELECTORS;
const frames=[], compositions=[], hashes=[], receipts=[];
let child, timer, phase, readback, offset, keyAt;
const send = (message) => child.stdin.write(message+"\n");
const step = () => {
  if (frames.length === 1) phase("scroll");
  if (frames.length > turns*2) {
    phase("shutdown");
    child.kill("SIGTERM");
    return;
  }
  keyAt=performance.now();
  send("key "+frames.at(-1).token+(frames.length<=turns?" ArrowDown":" ArrowUp"));
};
const control = {
  start(proc,setPhase) {
    child=proc;
    phase=setPhase;
    timer=setTimeout(()=>child.kill("SIGKILL"),10000);
    proc.stdout.on("data",chunk=>{
      assert(readback);
      offset+=chunk.copy(readback,offset);
      if(offset!==readback.length) return;
      assert.equal(readback.readUInt32LE(0),frames.at(-1).token);
      hashes.push(createHash("sha256").update(readback.subarray(12)).digest("hex"));
      readback=undefined;
      if (reset && hashes.length===2) {
        recovering=true;
        send("reset "+frames.at(-1).token+" device");
      } else step();
    });
  },
  line(line) {
    if (!line.startsWith("[shia-desktop] ")) return false;
    const event=JSON.parse(line.slice(15));
    if (recovering && event.event==="renderer-restored") {
      const {token}=frames.at(-1);
      assert.equal(event.token,token);
      recovering=false;
      recoveryStorage=event.storage;
      readback=Buffer.alloc(12+compositions.at(-1).fullBytes);
      offset=0;
      send("capture "+token);
    }
    if(event.event==="surface-composition") compositions.push(event);
    if(event.event==="patch-read") receipts.push(event.token);
    if(event.event==="presented" && event.url===url){
      const {width,height,dpr,token}=event;
      frames.push({token, seq:event.seq, ms:keyAt && performance.now()-keyAt, ack:event.surfaceToAcknowledgementMs});
      if([1,turns+1,2*turns+1].includes(frames.length)){
        readback=Buffer.alloc(12+width*height*dpr*dpr*4);
        offset=0;
        send("capture "+token);
      } else step();
    }
    if (!["presented","surface-composition","patch-read","key"].includes(event.event)) console.error(line);
    return true;
  }
};
try {
  const profile=await profileTree(process.execPath,["--experimental-vm-modules",app,"--native","--temp-profile","--url",url],5,null,true,control);
  const direct=profile.stages.filter(e=>e.name==="scroll-direct");
  const mapped=compositions.filter(e=>e.mapped);
  const ms=frames.slice(1).map(f=>f.ms).sort((a,b)=>a-b);
  const resumes = profile.stages.filter(e => e.name === "viewport-resume").map(e => e.dur / 1000);
  const fallbacks = profile.stages.filter(e => e.name === "viewport-fallback").length;
  const maxDrainMs = Math.max(0,...profile.stages.filter(e => e.name === "classic-drain").map(e => e.dur / 1000));
  const result={rows,turns,reset,distances,recoveryStorage,resumes,fallbacks,maxDrainMs,hashes,count:frames.length,direct:direct.length,mapped:mapped.length,read:receipts.length,
    medianMs:ms[Math.floor(ms.length/2)],p95Ms:ms[Math.ceil(ms.length*0.95)-1],maxMs:ms.at(-1),
    rendererBytes:mapped.reduce((n,f)=>n+f.rendererBytes,0),metadata:mapped.reduce((n,f)=>n+f.windowBytes,0)};
  console.log(result,profile.summary,profile.phases.scroll);
  assert.equal(profile.summary.code,0);
  assert.equal(frames.length,2*turns+1);
  assert.equal(hashes.length,reset?4:3);
  if(reset) {
    assert.equal(hashes[1],hashes[2]);
    assert.equal(recoveryStorage,"surface");
  }
  if (boundary) assert(resumes.length && !fallbacks);
  assert.equal(hashes[0],hashes.at(-1));
  assert.notEqual(hashes[0],hashes[1]);
  assert(direct.length>=turns && mapped.length>=turns);
  assert(mapped.some(f=>!f.patch && f.windowBytes===8));
  assert.deepEqual(receipts,mapped.map(f=>f.token));
  const output = process.argv.slice(2).find(arg => !arg.startsWith("--"));
  if (output) await writeFile(output,JSON.stringify({result,frames,compositions,receipts,...profile},null,2)+"\n");
} finally {
  clearTimeout(timer);
  server.close();
}
