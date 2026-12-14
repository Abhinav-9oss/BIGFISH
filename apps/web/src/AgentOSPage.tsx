import {useCallback,useEffect,useState} from "react";
import {Activity,AlertTriangle,Bot,CheckCircle2,Clock3,RefreshCw,ShieldCheck,Workflow} from "lucide-react";
import {BrowserAgentRuntime} from "./BrowserAgentRuntime";

type Agent={id:string;name:string;description:string;role:string;status:string;created_at:string;manager_agent_id?:string|null};
type Event={id:string;event_type:string;created_at:string;title:string};
type Snapshot={
 agentOs:{name:string;version:number};
 agents:{total:number;active:number;draft:number;paused:number;items:Agent[]};
 tasks:{queued:number;running:number;succeeded:number;failed:number;cancelled:number};
 recentEvents:Event[];
 scheduler:{configured:boolean;intervalSeconds:number;executionRequiresLocalRuntime:boolean};
 browserRuntimeConfigured:boolean;
 runtime:{configured:boolean;status:string;ready?:boolean;modelId?:string|null;availableMemoryMb?:number|null;lastCheckedAt?:string|null;lastErrorCode?:string|null;providerPolicy:string;paidFallbackEnabled:boolean};
 schedules?:Array<{id:string;title:string;status:string;interval_minutes:number;next_run_at:string}>;
};
type ComputeNodeSummary={id:string;type:string;state:string;capabilities:Record<string,unknown>;volunteerConsent:boolean;sandboxVerified:boolean;lastSeenAt:string};
type Props={apiBase:string;token:string};

export function AgentOSPage({apiBase,token}:Props){
 const[data,setData]=useState<Snapshot|null>(null);
 const[loading,setLoading]=useState(true);
 const[refreshing,setRefreshing]=useState(false);
 const[error,setError]=useState("");
 const[nodes,setNodes]=useState<ComputeNodeSummary[]>([]);
 const[communityComputeEnabled,setCommunityComputeEnabled]=useState(false);
 const[diagnostics,setDiagnostics]=useState<Array<{name:string;ok:boolean;detail:string}>|null>(null);
 const[diagnosticsLoading,setDiagnosticsLoading]=useState(false);
 const load=useCallback(async()=>{
  setError("");
  try{
   const response=await fetch(apiBase+"/v1/agent-os/status",{headers:{Authorization:"Bearer "+token}});
   const body=await response.json();
   if(!response.ok)throw new Error(body.error||"Could not load Agent OS status.");
   setData(body as Snapshot);
   const nodeResponse=await fetch(apiBase+"/v1/compute/nodes",{headers:{Authorization:"Bearer "+token}});
   if(nodeResponse.ok){const nodeData=await nodeResponse.json() as {nodes?:ComputeNodeSummary[];communityComputeEnabled?:boolean};setNodes(nodeData.nodes??[]);setCommunityComputeEnabled(nodeData.communityComputeEnabled===true);}
  }catch(e){setError(e instanceof Error?e.message:"Could not load Agent OS status.");}
  finally{setLoading(false);setRefreshing(false);}
 },[apiBase,token]);
 useEffect(()=>{void load();},[load]);
 const refresh=()=>{setRefreshing(true);void load();};
 const runDiagnostics=async()=>{
  setDiagnosticsLoading(true);
  const results:Array<{name:string;ok:boolean;detail:string}>=[];
  results.push({name:"Secure browser context",ok:window.isSecureContext,detail:window.isSecureContext?"HTTPS secure context":"HTTPS is required for PWA and WebGPU features"});
  results.push({name:"WebAssembly",ok:WebAssembly.validate(new Uint8Array([0,97,115,109,1,0,0,0])),detail:typeof WebAssembly==="object"?"WASM validation available":"WebAssembly unavailable"});
  results.push({name:"Web Workers",ok:typeof Worker!=="undefined",detail:typeof Worker!=="undefined"?"Worker support available":"Web Workers unavailable"});
  const gpu=(navigator as Navigator&{gpu?:{requestAdapter:()=>Promise<unknown>}}).gpu;
  let gpuReady=false;
  try{gpuReady=Boolean(await gpu?.requestAdapter());}catch{gpuReady=false;}
  results.push({name:"WebGPU adapter",ok:gpuReady,detail:gpuReady?"A WebGPU adapter is available":"No WebGPU adapter; BIGFISH should use its WASM fallback"});
  let indexedDbReady=false;
  try{
   indexedDbReady=await new Promise<boolean>(resolve=>{
    const dbName="bigfish-diagnostics-"+Date.now();
    const request=indexedDB.open(dbName,1);
    request.onupgradeneeded=()=>request.result.createObjectStore("probe");
    request.onerror=()=>resolve(false);
    request.onsuccess=()=>{
     const db=request.result;
     try{
      const transaction=db.transaction("probe","readwrite");
      transaction.objectStore("probe").put("ok","probe");
      transaction.oncomplete=()=>{db.close();indexedDB.deleteDatabase(dbName);resolve(true);};
      transaction.onerror=()=>{db.close();indexedDB.deleteDatabase(dbName);resolve(false);};
     }catch{db.close();indexedDB.deleteDatabase(dbName);resolve(false);}
    };
   });
  }catch{indexedDbReady=false;}
  results.push({name:"IndexedDB write test",ok:indexedDbReady,detail:indexedDbReady?"Local checkpoint storage works":"IndexedDB is blocked or unavailable"});
  let swReady=false;
  try{swReady="serviceWorker" in navigator&&Boolean((await navigator.serviceWorker.getRegistration())?.active);}catch{swReady=false;}
  results.push({name:"Service worker",ok:swReady,detail:swReady?"An active service worker is registered":"No active service worker found yet"});
  try{
   const response=await fetch(apiBase+"/health",{method:"GET",mode:"cors",cache:"no-store"});
   results.push({name:"BIGFISH API connection",ok:response.ok,detail:response.ok?"API responded successfully":"API responded with HTTP "+response.status});
  }catch{
   results.push({name:"BIGFISH API connection",ok:false,detail:"Browser fetch failed — check API CORS, network access and API URL"});
  }
  const memory=(navigator as Navigator&{deviceMemory?:number}).deviceMemory;
  results.push({name:"Device memory estimate",ok:true,detail:memory?memory+" GB reported by browser":"Not exposed by this browser"});
  results.push({name:"PWA display mode",ok:true,detail:window.matchMedia("(display-mode: standalone)").matches?"Running as installed app":"Running in a browser tab"});
  setDiagnostics(results);
  setDiagnosticsLoading(false);
 };
 return <section className="resource-page">
  <div className="resource-heading">
   <div><div className="eyebrow">NATIVE AGENT CONTROL PLANE</div><h2>BIGFISH Agent OS</h2><p>Manage your agent workforce, task flow, execution readiness and operational health.</p></div>
   <button className="secondary" onClick={refresh} disabled={loading||refreshing}><RefreshCw size={15}/>{refreshing?"Refreshing…":"Refresh"}</button>
  </div>
  <div className="agent-os-intro"><div className="metric-icon"><Bot size={19}/></div><div><b>Built inside BIGFISH — no Paperclip dependency.</b><p className="agent-os-muted">The control plane is native. It uses BIGFISH authentication, workspace isolation, D1 task records and the local-only intelligence policy.</p></div></div>
  {data&&<BrowserAgentRuntime apiBase={apiBase} token={token} browserRuntimeConfigured={data.browserRuntimeConfigured}/>}
  <article className="resource-card agent-os-section">
   <div className="resource-card-top"><b>Chromebook diagnostics</b><button className="secondary" onClick={()=>void runDiagnostics()} disabled={diagnosticsLoading}>{diagnosticsLoading?"Testing…":"Run device tests"}</button></div>
   <p>Checks this browser's WebGPU, WASM, local storage, service worker and live API connection. Run this on the Chromebook you want BIGFISH to use.</p>
   {diagnostics&&<div>{diagnostics.map(item=><div className="agent-os-agent" key={item.name}><div className="metric-icon">{item.ok?<CheckCircle2 size={15}/>:<AlertTriangle size={15}/>}</div><div className="agent-os-agent-copy"><b>{item.name}</b><small>{item.detail}</small></div><span className={"pill "+(item.ok?"pill-green": "")}>{item.ok?"PASS":"CHECK"}</span></div>)}
    <small>{diagnostics.filter(item=>item.ok).length} of {diagnostics.length} checks passed. These tests inspect browser capabilities; they do not measure sustained model speed or thermal performance.</small>
   </div>}
  </article>
  {error&&<div className="notice error-notice"><AlertTriangle size={15}/><span>{error}</span></div>}
  <article className="resource-card agent-os-section">
   <div className="resource-card-top"><b>Unified compute nodes</b><span className="agent-os-status ready"><i/>{nodes.filter(node=>node.state==="online").length} online</span></div>
   <p>Authenticated browser-local devices are tracked in one workspace-scoped node registry. Offline devices are never treated as available capacity.</p>
   {nodes.length===0?<small>No compute nodes registered yet. Start the Chromebook browser runtime to register this device.</small>:nodes.map(node=><div className="agent-os-agent" key={node.id}><div className="metric-icon"><Activity size={15}/></div><div className="agent-os-agent-copy"><b>{node.type.toUpperCase()} NODE</b><small>{node.id.slice(0,12)} · Last seen {new Date(node.lastSeenAt).toLocaleString()}</small></div><span className={"pill "+(node.state==="online"?"pill-green":"")}>{node.state.toUpperCase()}</span></div>)}
   <small>Community compute: disabled by local-only execution policy. Volunteer and remote compute nodes are not accepted.</small>
  </article>

  {loading?<div className="panel loading-panel">Loading Agent OS…</div>:data&&<>
   <div className="resource-grid agent-os-section">
    <article className="resource-card agent-os-stat"><div className="resource-card-top"><span className="agent-os-muted">AGENTS</span><Bot size={17}/></div><strong>{data.agents.total}</strong><small>{data.agents.active} active · {data.agents.draft} draft · {data.agents.paused} paused</small></article>
    <article className="resource-card agent-os-stat"><div className="resource-card-top"><span className="agent-os-muted">QUEUED TASKS</span><Workflow size={17}/></div><strong>{data.tasks.queued}</strong><small>{data.tasks.running} currently running</small></article>
    <article className="resource-card agent-os-stat"><div className="resource-card-top"><span className="agent-os-muted">COMPLETED</span><CheckCircle2 size={17}/></div><strong>{data.tasks.succeeded}</strong><small>{data.tasks.failed} failed · {data.tasks.cancelled} cancelled</small></article>
   </div>
   <div className="resource-grid agent-os-section">
    <article className="resource-card"><div className="resource-card-top"><b>Browser-local schedule checks</b><span className={"agent-os-status "+(data.scheduler.configured?"ready":"waiting")}><i/>{data.scheduler.configured?"Available":"Unavailable"}</span></div><p>The active BIGFISH browser runtime checks for due recurring schedules every {data.scheduler.intervalSeconds} seconds.</p><small>Checks pause when the app is closed or the device sleeps; due tasks remain queued in D1.</small></article>
    <article className="resource-card"><div className="resource-card-top"><b>Always-on runtime for scheduled tasks</b><span className={"agent-os-status "+(data.runtime.configured?"ready":"waiting")}><i/>{data.runtime.configured?"Configured":"Awaiting setup"}</span></div><p>{data.runtime.ready?"Model "+(data.runtime.modelId||"local")+" is responding.":data.runtime.configured?"The always-on runtime is configured but not healthy yet. Scheduled tasks remain queued.":"No always-on self-hosted runtime is connected. The Chromebook browser runtime above can still execute tasks while its BIGFISH tab stays open."}</p><small>Scheduled execution: local only · Paid fallback: disabled{data.runtime.lastCheckedAt?" · Checked "+new Date(data.runtime.lastCheckedAt).toLocaleString():""}</small></article>
    <article className="resource-card"><div className="resource-card-top"><b>Recurring schedules</b><span className="agent-os-status ready"><i/>{data.schedules?.length??0} configured</span></div><p>Recurring jobs create queued tasks on their selected interval when the browser runtime is active.</p><small>Due schedules are checked every {data.scheduler.intervalSeconds} seconds.</small></article>
    <article className="resource-card"><div className="resource-card-top"><b>Workspace governance</b><span className="agent-os-status ready"><i/>Enforced</span></div><p>Workspace-scoped access, role checks and task event history remain enforced by the API.</p><small><ShieldCheck size={12}/> No secrets are shown in this dashboard.</small></article>
   </div>
   <div className="resource-grid agent-os-section">
    <article className="panel"><div className="panel-head"><div><label>WORKFORCE</label><h3>Registered agents</h3></div><span className="pill">{data.agents.items.length} SHOWN</span></div>
     {data.agents.items.length===0?<div className="empty-projects"><b>No agents registered</b><p>Create agents in the Agents workspace to build your workforce.</p></div>:data.agents.items.map(agent=><div className="agent-os-agent" key={agent.id}><div className="metric-icon"><Bot size={16}/></div><div className="agent-os-agent-copy"><b>{agent.name}</b><small>{agent.role.toUpperCase()} · {agent.manager_agent_id?"REPORTS TO "+(data.agents.items.find(manager=>manager.id===agent.manager_agent_id)?.name||"UNKNOWN AGENT"):"TOP LEVEL"} · {agent.description||"No description"}</small></div><span className={"pill "+(agent.status==="active"?"pill-green":"")}>{agent.status.toUpperCase()}</span></div>)}
    </article>
    <article className="panel"><div className="panel-head"><div><label>EXECUTION HISTORY</label><h3>Recent task events</h3></div><Activity size={17}/></div>
     {data.recentEvents.length===0?<div className="empty-projects"><b>No execution events yet</b><p>Task activity will appear here as work is queued and processed.</p></div>:data.recentEvents.map(event=><div className="agent-os-event" key={event.id}><div><b>{event.event_type.replaceAll("."," ").toUpperCase()}</b><small>{event.title}</small></div><small>{new Date(event.created_at).toLocaleString()}</small></div>)}
    </article>
   </div>
   <div className="notice"><Clock3 size={15}/><span>Recurring schedules are checked by the active browser runtime every {data.scheduler.intervalSeconds} seconds. If BIGFISH is closed or the device sleeps, schedule checks pause; due tasks remain queued in D1 until a browser runtime resumes. BIGFISH never switches to a paid provider.</span></div>
  </>}
 </section>;
}
