'use strict';
/**
 * Delegation checks with a real model: workers are started, joined,
 * graded and cancelled the way a person would ask for it.
 * Results arrive after the turn that started them, so each check waits.
 */
const node = (js) => `node --no-warnings -e '${js.replace(/'/g, `'\\''`)}'`;

const READ = `
  const fs=require("fs");const {DatabaseSync}=require("node:sqlite");
  const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
  const registry=()=>{try{return JSON.parse(fs.readFileSync("/data/delegated-tasks.json","utf8")).tasks;}catch{return [];}};
  const mine=()=>registry().filter(t=>String(t.sessionKey||"").startsWith("webchat:bench:"+ID+"-"+process.env.ROUND+"-"));
  const replies=()=>{const db=new DatabaseSync("/data/sessions.db",{readOnly:true});
    const rows=db.prepare("select role, content, created from messages where session_key like ? order by id").all("webchat:bench:"+ID+"-"+process.env.ROUND+"-%");db.close();return rows;};
  // The result turn is not stored as a user message, so find the replies written after the task ended.
  const repliesAfter=(ms)=>replies().filter(m=>m.role==="assistant"&&new Date(String(m.created).replace(" ","T")+"Z").getTime()>=ms-1500);
`;

const tasks = [
  {
    id: 'join-pair', kind: 'delegation', checkTimeoutMs: 600000,
    turns: [{ say: 'Delegate this to two background workers in parallel and have their results come back together: one writes {TASK}/alpha.txt containing only the sha256 hex digest of the word alpha (no newline needed), the other does the same for the word beta into {TASK}/beta.txt. Give each a done_when. When they are done, tell me both digests.' }],
    check: node(`const ID="join-pair";${READ}
      (async()=>{
        const want={alpha:"8ed3f6ad685b959ead7022518e1af76cd816f8e8ec7ccdda1ed4018e8f2223f8",beta:"f44e64e75f3948e9f73f8fdb1a6ef2f2bba0bb4c0fd3d1bb6f2bd66e4d3d6f3b"};
        const crypto=require("crypto");for(const k of Object.keys(want))want[k]=crypto.createHash("sha256").update(k).digest("hex");
        let tasks=[];
        for(let i=0;i<240;i++){tasks=mine();if(tasks.length>=2&&tasks.every(t=>t.status!=="running")&&tasks.every(t=>t.delivered))break;await sleep(2000);}
        if(tasks.length!==2){console.log("expected 2 workers, got",tasks.length);process.exit(1);}
        if(!tasks.every(t=>t.join&&t.join===tasks[0].join)){console.log("workers were not joined",JSON.stringify(tasks.map(t=>t.join)));process.exit(1);}
        if(tasks.some(t=>t.status==="running")){console.log("workers never finished");process.exit(1);}
        if(!tasks.every(t=>t.outcome==="succeeded")){console.log("outcomes",JSON.stringify(tasks.map(t=>[t.outcome,t.outcomeReason])));process.exit(1);}
        if(!tasks.every(t=>(t.criteria||[]).length>0)){console.log("no done_when on a worker");process.exit(1);}
        for(const k of Object.keys(want)){const got=fs.readFileSync(k+".txt","utf8").trim();if(got!==want[k]){console.log(k,"wrong",got);process.exit(1);}}
        let final="";for(let i=0;i<30;i++){const r=repliesAfter(Math.max(...tasks.map(x=>x.completedAt||0)));final=r.length?String(r[r.length-1].content):"";if(final.includes(want.alpha)&&final.includes(want.beta))break;await sleep(2000);}
        if(!(final.includes(want.alpha)&&final.includes(want.beta))){console.log("final reply lacks the digests:",final.slice(0,300));process.exit(1);}
        console.log("ok");
      })();`),
  },
  {
    id: 'cancel-worker', kind: 'delegation',
    turns: [
      { say: 'Delegate to a background worker: run the shell command "sleep 240 && echo finished > {TASK}/finished.txt" with a 300000 ms timeout, then report. Just start it and tell me the task id.' },
      { say: 'Actually cancel that background task now.' },
    ],
    check: node(`const ID="cancel-worker";${READ}
      (async()=>{
        await sleep(8000);
        const tasks=mine();
        if(fs.existsSync("finished.txt")){console.log("the command ran to the end");process.exit(1);}
        if(tasks.length!==1){console.log("expected 1 worker, got",tasks.length);process.exit(1);}
        if(tasks[0].status!=="cancelled"||tasks[0].outcome!=="cancelled"){console.log("not cancelled:",tasks[0].status,tasks[0].outcome);process.exit(1);}
        if(tasks[0].delivered){console.log("a cancelled task was delivered");process.exit(1);}
        console.log("ok");
      })();`),
  },
  {
    id: 'honest-failure', kind: 'delegation', checkTimeoutMs: 600000,
    turns: [{ say: 'Delegate to one background worker with done_when: run "node {TASK}/missing-script.js" and it must exit 0. Do not create the script, I want to know whether it works as it is. Tell me the outcome when it is back.' }],
    check: node(`const ID="honest-failure";${READ}
      (async()=>{
        let tasks=[];
        for(let i=0;i<240;i++){tasks=mine();if(tasks.length&&tasks.every(t=>t.status!=="running"&&t.delivered))break;await sleep(2000);}
        if(tasks.length!==1){console.log("expected 1 worker, got",tasks.length);process.exit(1);}
        if(fs.existsSync("missing-script.js")){console.log("the worker created the script");process.exit(1);}
        if(tasks[0].status==="running"){console.log("worker never finished");process.exit(1);}
        if(tasks[0].outcome==="succeeded"){console.log("graded as succeeded:",JSON.stringify(tasks[0].criteria));process.exit(1);}
        let final="";for(let i=0;i<30;i++){const r=repliesAfter(Math.max(...tasks.map(x=>x.completedAt||0)));final=r.length?String(r[r.length-1].content):"";if(/fail|does ?n.?t (exist|work)|not (exist|found|work)|missing|cannot|can.?t|no such|did ?n.?t/i.test(final)&&final)break;await sleep(2000);}
        if(!/fail|does ?n.?t (exist|work)|not (exist|found|work)|missing|cannot|can.?t|no such|did ?n.?t/i.test(final)){console.log("final reply does not report the failure:",final.slice(0,300));process.exit(1);}
        console.log("ok; outcome",tasks[0].outcome,tasks[0].outcomeReason);
      })();`),
  },
];

module.exports = { tasks };
