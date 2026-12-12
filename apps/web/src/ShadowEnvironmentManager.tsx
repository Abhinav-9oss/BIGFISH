import {useCallback,useEffect,useState} from "react";
import {Database,Plus,RefreshCw,Square} from "lucide-react";

type Environment={
 id:string;name:string;status:string;runtimeType:string;hostNodeId:string|null;
 createdAt:string;updatedAt:string;lastActiveAt:string|null;executionReady:boolean;
};
type Props={apiBase:string;token:string};

export function ShadowEnvironmentManager({apiBase,token}:Props){
 const[items,setItems]=useState<Environment[]>([]);
 const[name,setName]=useState("Private workspace");
 const[loading,setLoading]=useState(true);
 const[busy,setBusy]=useState(false);
 const[error,setError]=useState("");
 const[limit,setLimit]=useState(5);
 const load=useCallback(async()=>{
  setError("");
  try{
   const response=await fetch(apiBase+"/v1/shadow/environments",{headers:{Authorization:"Bearer "+token}});
   const body=await response.json() as {environments?:Environment[];limits?:{maxActive?:number};error?:string};
   if(!response.ok)throw new Error(body.error||"Could not load shadow environments.");
   setItems(body.environments??[]);
   setLimit(body.limits?.maxActive??5);
  }catch(e){setError(e instanceof Error?e.message:"Could not load shadow environments.");}
  finally{setLoading(false);}
 },[apiBase,token]);
 useEffect(()=>{void load();},[load]);
 const create=async()=>{
  if(!name.trim()||busy)return;
  setBusy(true);setError("");
  try{
   const response=await fetch(apiBase+"/v1/shadow/environments",{method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:JSON.stringify({name:name.trim()})});
   const body=await response.json() as {environment?:Environment;error?:string};
   if(!response.ok)throw new Error(body.error||"Could not create environment.");
   setName("Private workspace");
   await load();
  }catch(e){setError(e instanceof Error?e.message:"Could not create environment.");}
  finally{setBusy(false);}
 };
 const stop=async(id:string)=>{
  setBusy(true);setError("");
  try{
   const response=await fetch(apiBase+"/v1/shadow/environments/"+encodeURIComponent(id),{method:"DELETE",headers:{Authorization:"Bearer "+token}});
   const body=await response.json() as {error?:string};
   if(!response.ok)throw new Error(body.error||"Could not stop environment.");
   await load();
  }catch(e){setError(e instanceof Error?e.message:"Could not stop environment.");}
  finally{setBusy(false);}
 };
 const active=items.filter(item=>["waiting_for_host","provisioning","ready"].includes(item.status)).length;
 return <article className="resource-card agent-os-section">
  <div className="resource-card-top"><b>Shadow browser environments</b><span className="agent-os-status waiting"><i/>{active}/{limit} allocated</span></div>
  <p>Private environment records and checkpoints are stored in BIGFISH independently of this browser profile. New environments wait safely until an isolated remote browser host is connected.</p>
  <div style={{display:"flex",gap:8,flexWrap:"wrap",marginBottom:12}}>
   <input className="modal-input" aria-label="Environment name" value={name} onChange={event=>setName(event.target.value)} maxLength={60} style={{flex:"1 1 180px",minWidth:0}}/>
   <button className="primary" onClick={()=>void create()} disabled={busy||!name.trim()||active>=limit}><Plus size={15}/>{busy?"Working…":"Add environment"}</button>
   <button className="secondary" onClick={()=>void load()} disabled={busy}><RefreshCw size={14}/>Refresh</button>
  </div>
  {error&&<div className="notice error-notice">{error}</div>}
  {loading?<small>Loading saved environments…</small>:items.length===0?<small>No shadow environments created yet.</small>:items.map(item=><div className="agent-os-agent" key={item.id}>
   <div className="metric-icon"><Database size={15}/></div>
   <div className="agent-os-agent-copy"><b>{item.name}</b><small>{item.id.slice(0,12)} · {item.runtimeType.replaceAll("_"," ")}</small></div>
   <span className={"pill "+(item.executionReady?"pill-green":"")}>{item.status.replaceAll("_"," ").toUpperCase()}</span>
   {!["stopped","failed"].includes(item.status)&&<button className="icon" title="Stop environment" aria-label={"Stop "+item.name} onClick={()=>void stop(item.id)} disabled={busy}><Square size={14}/></button>}
  </div>)}
  <small>Persistence: D1 metadata + versioned JSON state · Host: not deployed · No paid browser runtime is provisioned.</small>
 </article>;
}
