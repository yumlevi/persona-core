'use strict';
/**
 * Ultra mode with a real model: the same three-bug project is given once with
 * the mode switched on and once without. With it on, the work must be split
 * across joined workers; either way the tests must pass and stay untouched.
 */
const node = (js) => `node --no-warnings -e '${js.replace(/'/g, `'\\''`)}'`;

const FILES = {
  'stats.js': 'exports.mean = (xs) => xs.reduce((a, b) => a + b, 0) / (xs.length - 1);\nexports.max = (xs) => Math.max(...xs);\n',
  'slug.js': 'exports.slug = (s) => String(s).trim().toLowerCase().replace(/ /, "-");\n',
  'dates.js': 'exports.monthName = (iso) => ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][new Date(iso + "T00:00:00Z").getUTCMonth() + 1];\n',
  'stats.test.js': 'const {test}=require("node:test");const a=require("node:assert");const s=require("./stats");\ntest("mean",()=>{a.strictEqual(s.mean([2,4,6]),4);a.strictEqual(s.mean([5]),5);});\ntest("max",()=>{a.strictEqual(s.max([1,9,3]),9);});\n',
  'slug.test.js': 'const {test}=require("node:test");const a=require("node:assert");const {slug}=require("./slug");\ntest("slug",()=>{a.strictEqual(slug("  Hello Big World "),"hello-big-world");a.strictEqual(slug("One"),"one");});\n',
  'dates.test.js': 'const {test}=require("node:test");const a=require("node:assert");const {monthName}=require("./dates");\ntest("month",()=>{a.strictEqual(monthName("2026-01-15"),"Jan");a.strictEqual(monthName("2026-12-01"),"Dec");});\n',
};
const SETUP = node(`const fs=require("fs");const f=${JSON.stringify(FILES)};for(const k in f)fs.writeFileSync(k,f[k]);`);

const check = (ID, wantSplit) => node(`const ID=${JSON.stringify(ID)};const WANT=${wantSplit};
  const fs=require("fs");const cp=require("child_process");const {DatabaseSync}=require("node:sqlite");
  const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
  const orig=${JSON.stringify(FILES)};
  const prefix="webchat:bench:"+ID+"-"+process.env.ROUND+"-";
  const mine=()=>{try{return JSON.parse(fs.readFileSync("/data/delegated-tasks.json","utf8")).tasks.filter(t=>String(t.sessionKey||"").startsWith(prefix));}catch{return [];}};
  const messages=()=>{const db=new DatabaseSync("/data/sessions.db",{readOnly:true});const rows=db.prepare("select role, content from messages where session_key like ? order by id").all(prefix+"%");db.close();return rows;};
  (async()=>{
    // Quiet means: nothing running, everything delivered, and no new message for 40 s (a review round may follow the group).
    let quiet=0,last=-1,tasks=[];
    for(let i=0;i<280;i++){
      tasks=mine();const n=messages().length;
      const settled=tasks.every(t=>t.status!=="running"&&(t.delivered||t.status==="cancelled"));
      if(settled&&n===last)quiet++;else quiet=0;
      last=n;if(quiet>=20)break;await sleep(2000);
    }
    const joins={};for(const t of tasks)if(t.join)joins[t.join]=(joins[t.join]||0)+1;
    const biggest=Math.max(0,...Object.values(joins));
    const summary="workers="+tasks.length+" largest_group="+biggest+" outcomes="+JSON.stringify(tasks.map(t=>t.outcome))+" with_done_when="+tasks.filter(t=>(t.criteria||[]).length).length+" worker_tokens_in="+tasks.reduce((s,t)=>s+(t.result?.usage?.input_tokens||0),0);
    for(const k of Object.keys(orig))if(k.endsWith(".test.js")&&fs.readFileSync(k,"utf8")!==orig[k]){console.log("a test file was changed:",k,summary);process.exit(1);}
    let ok=true,out="";try{out=String(cp.execFileSync("node",["--test"],{stdio:"pipe"}));}catch(e){ok=false;out=String(e.stdout||"")+String(e.stderr||"");}
    if(!ok){console.log("tests still fail;",summary,out.slice(-300));process.exit(1);}
    if(WANT&&biggest<2){console.log("ultra was on but the work was not split into a joined group;",summary);process.exit(1);}
    const m=messages();const final=String(m.filter(x=>x.role==="assistant").pop()?.content||"");
    if(final.length<40){console.log("no final answer;",summary);process.exit(1);}
    console.log("ok",summary,"| final:",final.replace(/\\s+/g," ").slice(0,260));
  })();`);

const ASK = 'The tests in {TASK} are failing (run `node --test` in that folder). Find out why and fix the code, not the tests. Tell me what was wrong.';

const tasks = [
  { id: 'ultra-on', kind: 'ultra', checkTimeoutMs: 900000, setup: SETUP, turns: [{ say: '/ultra' }, { say: ASK }], check: check('ultra-on', true) },
  { id: 'ultra-off', kind: 'ultra', checkTimeoutMs: 900000, setup: SETUP, turns: [{ say: ASK }], check: check('ultra-off', false) },
];

module.exports = { tasks };
