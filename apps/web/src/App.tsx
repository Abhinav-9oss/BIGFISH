import {useEffect,useState,type FormEvent} from "react";
import {Activity,ArrowUpRight,Bot,BrainCircuit,ChevronDown,CircleHelp,Cpu,Database,LayoutDashboard,LockKeyhole,LogOut,Menu,MessageCircle,MoreHorizontal,Network,Plus,Settings2,ShieldCheck,Sparkles,Workflow,X,Zap} from "lucide-react";
import {AgentsPage,TasksPage,MemoryPage,AIStudioPage,ModelsPage,ConnectionsPage,SecurityPage,SettingsPage} from "./WorkspacePages";
import {GlobalChatPage} from "./GlobalChatPage";

const API_BASE=((import.meta.env.VITE_API_BASE_URL as string|undefined)||"http://127.0.0.1:8787").replace(/\/$/,"");
const AUTHCORE_URL="https://authcore.qurix-ai.workers.dev/";
const nav=[["WORKSPACE",[["Overview",LayoutDashboard],["Projects",LayoutDashboard],["Global Chat",MessageCircle],["AI Studio",BrainCircuit],["Agents",Bot],["Tasks",Workflow]]],["INTELLIGENCE",[["Memory",Database],["Models",Cpu]]],["SYSTEM",[["Connections",Network],["Security",ShieldCheck],["Settings",Settings2]]]] as const;
type User={id:string;email:string;displayName:string|null};
type Project={id:string;name:string;description:string;status:string;created_at?:string;updated_at?:string};

export default function App(){
const[active,setActive]=useState("Overview"),[menuOpen,setMenuOpen]=useState(false),[notice,setNotice]=useState("");
const[theme,setTheme]=useState<"dark"|"light">(()=>localStorage.getItem("bigfish.theme")==="light"?"light":"dark");
const[accent,setAccent]=useState<"violet"|"cyan"|"crimson">(()=>{const value=localStorage.getItem("bigfish.accent");return value==="cyan"||value==="crimson"?value:"violet";});
useEffect(()=>{localStorage.setItem("bigfish.theme",theme);},[theme]);
useEffect(()=>{localStorage.setItem("bigfish.accent",accent);},[accent]);
const[apiState,setApiState]=useState<"checking"|"online"|"offline">("checking");
const[metrics,setMetrics]=useState({agents:0,tasks:0,projects:0,memories:0});
const[authToken,setAuthToken]=useState(""),[user,setUser]=useState<User|null>(null),[authReady,setAuthReady]=useState(false),[authError,setAuthError]=useState("");
const[projects,setProjects]=useState<Project[]>([]),[projectModal,setProjectModal]=useState(false),[projectName,setProjectName]=useState(""),[projectDescription,setProjectDescription]=useState(""),[savingProject,setSavingProject]=useState(false);

useEffect(()=>{
 const query=new URLSearchParams(window.location.search);
 const hash=new URLSearchParams(window.location.hash.slice(1));
 if(query.get("authcore_signed_out")==="1"){
  const returnedState=query.get("state"),expected=sessionStorage.getItem("bigfish.logoutState");
  window.history.replaceState(null,"",window.location.pathname);
  sessionStorage.removeItem("bigfish.logoutState");sessionStorage.removeItem("bigfish.token");
  setAuthToken("");setUser(null);setAuthReady(true);
  if(!returnedState||returnedState!==expected)setAuthError("Sign-out could not be verified. Your local session has still been cleared.");
  return;
 }
 const returnedToken=hash.get("authcore_token"),returnedState=hash.get("state");
 if(returnedToken){
  const expected=sessionStorage.getItem("bigfish.authState");
  window.history.replaceState(null,"",window.location.pathname+window.location.search);
  if(returnedState&&returnedState===expected){
   sessionStorage.setItem("bigfish.token",returnedToken);sessionStorage.removeItem("bigfish.authState");setAuthToken(returnedToken);return;
  }
  sessionStorage.removeItem("bigfish.authState");setAuthError("The sign-in return could not be verified. Please try again.");setAuthReady(true);return;
 }
 const stored=sessionStorage.getItem("bigfish.token");
 if(stored)setAuthToken(stored);else setAuthReady(true);
},[]);

useEffect(()=>{
 if(!authToken)return;
 const controller=new AbortController();
 fetch(API_BASE+"/v1/session",{method:"POST",headers:{Authorization:"Bearer "+authToken},signal:controller.signal})
 .then(async response=>{const data=await response.json().catch(()=>({}));if(!response.ok){const reason=typeof data.auth_reason==="string"?` (${data.auth_reason})`:"";throw new Error(response.status===401?`Your sign-in was rejected${reason}. Please sign in again.`:"BIGFISH could not initialize your workspace.");}return data;})
 .then(data=>{if(controller.signal.aborted)return;setUser(data.user);setAuthReady(true);setAuthError("");})
 .catch(error=>{if(controller.signal.aborted)return;sessionStorage.removeItem("bigfish.token");setAuthToken("");setUser(null);setAuthReady(true);setAuthError(error instanceof Error?error.message:"Could not verify your session.");});
 return()=>controller.abort();
},[authToken]);

useEffect(()=>{
 if(!user||!authToken)return;
 const controller=new AbortController();
 fetch(API_BASE+"/v1/status",{headers:{Authorization:"Bearer "+authToken},signal:controller.signal})
 .then(r=>{if(!r.ok)throw new Error("API unavailable");return r.json();})
 .then(data=>{setApiState("online");setMetrics({agents:data.metrics?.agents??0,tasks:data.metrics?.tasks??0,projects:data.metrics?.projects??0,memories:data.metrics?.memories??0});})
 .catch(()=>{if(!controller.signal.aborted)setApiState("offline");});
 fetch(API_BASE+"/v1/projects",{headers:{Authorization:"Bearer "+authToken},signal:controller.signal})
 .then(r=>r.ok?r.json():Promise.reject(new Error("Projects unavailable")))
 .then(data=>{if(!controller.signal.aborted)setProjects(data.projects??[]);})
 .catch(()=>{});
 return()=>controller.abort();
},[user,authToken]);

const startLogin=()=>{
 const state=Array.from(crypto.getRandomValues(new Uint8Array(24)),b=>b.toString(16).padStart(2,"0")).join("");
 sessionStorage.setItem("bigfish.authState",state);
 const target=new URL(AUTHCORE_URL);target.searchParams.set("app","bigfish");target.searchParams.set("returnTo",window.location.origin+"/");target.searchParams.set("state",state);
 window.location.assign(target.toString());
};
const startLogout=()=>{
 const state=Array.from(crypto.getRandomValues(new Uint8Array(24)),b=>b.toString(16).padStart(2,"0")).join("");
 sessionStorage.setItem("bigfish.logoutState",state);
 const target=new URL(AUTHCORE_URL);target.searchParams.set("app","bigfish");target.searchParams.set("logout","1");target.searchParams.set("returnTo",window.location.origin+"/");target.searchParams.set("state",state);
 window.location.assign(target.toString());
};
const choose=(name:string)=>{setActive(name);setMenuOpen(false);setNotice(name==="Overview"||name==="Projects"||name==="Global Chat"?"":name+" is part of the BIGFISH foundation roadmap and is being built in stages.");};
const createProject=async(event:FormEvent)=>{
 event.preventDefault();if(!authToken||!projectName.trim())return;
 setSavingProject(true);setNotice("");
 try{
  const response=await fetch(API_BASE+"/v1/projects",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+authToken},body:JSON.stringify({name:projectName.trim(),description:projectDescription.trim()})});
  const data=await response.json();if(!response.ok)throw new Error(data.message||data.error||"Could not create project.");
  setProjects(current=>[data.project,...current]);setMetrics(current=>({...current,projects:current.projects+1}));setProjectName("");setProjectDescription("");setProjectModal(false);setActive("Projects");
 }catch(error){setNotice(error instanceof Error?error.message:"Could not create project.");}
 finally{setSavingProject(false);}
};

if(!authReady)return <div className="auth-screen"><div className="auth-card"><div className="brand-icon"><BrainCircuit size={25}/></div><div className="auth-brand">BIGFISH</div><p>Preparing your secure workspace…</p><div className="auth-loader"/></div></div>;
if(!user)return <div className="auth-screen"><div className="auth-card"><div className="brand-icon"><BrainCircuit size={25}/></div><div className="auth-brand">BIGFISH<span>·</span></div><div className="eyebrow">INDEPENDENT INTELLIGENCE OS</div><h1>Your workspace.<br/><span>Your intelligence.</span></h1><p>Sign in with AUTHCORE to access your private BIGFISH workspace, projects and agents.</p>{authError&&<div className="auth-error">{authError}</div>}<button className="primary auth-button" onClick={startLogin}>Continue to secure sign-in <ArrowUpRight size={16}/></button><small>Authentication is handled by AUTHCORE. BIGFISH never sees your password.</small></div></div>;

return <div className="shell" data-theme={theme} data-accent={accent}>{menuOpen&&<button className="scrim" aria-label="Close navigation" onClick={()=>setMenuOpen(false)}/>}
<aside className={"sidebar "+(menuOpen?"open":"")}><div className="brand"><div className="brand-icon"><BrainCircuit size={22}/></div><div><b>BIGFISH<span>·</span></b><small>INTELLIGENCE OS</small></div><button className="icon mobile-close" onClick={()=>setMenuOpen(false)} aria-label="Close"><X size={18}/></button></div>
<button className="workspace"><span className="workspace-mark">B</span><span><b>My workspace</b><small>Personal environment</small></span><ChevronDown size={15}/></button>
<nav>{nav.map(([section,items])=><div className="nav-section" key={section}><label>{section}</label>{items.map(([name,Icon])=><button key={name} onClick={()=>choose(name)} className={"nav-item "+(active===name?"selected":"")}><Icon size={17}/><span>{name}</span>{name==="Agents"&&<em>{metrics.agents}</em>}</button>)}</div>)}</nav>
<div className="sidebar-bottom"><div className="build-card"><div className="build-label"><Sparkles size={14}/> FOUNDATION BUILD</div><b>Your AI workspace starts here.</b><p>Core systems are being assembled in clear, testable stages.</p><div className="progress"><i/></div><div className="progress-label"><span>Phase 1</span><span>Platform core</span></div></div><div className="owner"><div className="avatar">{(user.displayName||user.email).slice(0,1).toUpperCase()}</div><span><b>{user.displayName||"Workspace member"}</b><small>Personal workspace</small></span><button className="icon" aria-label="Sign out" title="Sign out" onClick={startLogout}><LogOut size={16}/></button></div></div></aside>
<main className="main"><header className="topbar"><div className="crumb"><button className="icon mobile-menu" onClick={()=>setMenuOpen(true)} aria-label="Open navigation"><Menu size={19}/></button>Workspace <i>/</i> <b>{active}</b></div><div className="top-actions"><span className="system-state"><i className={apiState}/>{apiState==="online"?"API connected":apiState==="checking"?"Checking API":"API not connected"}</span><button className="icon" aria-label="Help"><CircleHelp size={18}/></button><div className="top-avatar">{(user.displayName||user.email).slice(0,1).toUpperCase()}</div></div></header>
<div className="content">{(active==="Overview"||active==="Projects")&&<section className="welcome"><div><div className="eyebrow">— YOUR INTELLIGENCE WORKSPACE</div><h1>{active==="Projects"?"Your projects.":"Build something"} <span>{active==="Projects"?"in one place.":"intelligent."}</span></h1><p>{active==="Projects"?"Create and organize the work your agents will help you with.":"A new foundation for independent AI, agents and ideas."}</p></div><button className="primary" onClick={()=>setProjectModal(true)}><Plus size={17}/> New project</button></section>}
{notice&&<div className="notice"><Sparkles size={16}/><span>{notice}</span><button onClick={()=>setNotice("")} aria-label="Dismiss"><X size={15}/></button></div>}
{active==="Projects"?<section className="panel projects-panel"><div className="panel-head"><div><label>WORKSPACE</label><h3>Projects</h3></div><span className="pill">{projects.length} TOTAL</span></div>{projects.length===0?<div className="empty-projects"><div className="metric-icon"><LayoutDashboard size={18}/></div><b>No projects yet</b><p>Create your first project to give your workspace a home for its work.</p><button className="primary" onClick={()=>setProjectModal(true)}><Plus size={15}/> Create a project</button></div>:<div className="project-grid">{projects.map(project=><article className="project-card" key={project.id}><div className="project-card-top"><div className="metric-icon"><LayoutDashboard size={17}/></div><span className="pill">{project.status.toUpperCase()}</span></div><b>{project.name}</b><p>{project.description||"No description yet."}</p><small>Created {project.created_at?new Date(project.created_at).toLocaleDateString():"recently"}</small></article>)}</div>}</section>:active==="Global Chat"?<GlobalChatPage apiBase={API_BASE} token={authToken} userId={user.id}/>:active==="Agents"?<AgentsPage apiBase={API_BASE} token={authToken}/>:active==="Tasks"?<TasksPage apiBase={API_BASE} token={authToken}/>:active==="Memory"?<MemoryPage apiBase={API_BASE} token={authToken}/>:active==="AI Studio"?<AIStudioPage/>:active==="Models"?<ModelsPage/>:active==="Connections"?<ConnectionsPage apiState={apiState}/>:active==="Security"?<SecurityPage apiBase={API_BASE} token={authToken}/>:active==="Settings"?<SettingsPage user={user} onSignOut={startLogout} theme={theme} setTheme={setTheme} accent={accent} setAccent={setAccent}/>:<>
<section className="hero"><div className="hero-copy"><div className="chip"><i/> PLATFORM FOUNDATION <span/> PHASE 01</div><h2>One platform.<br/><strong>Many intelligences.</strong></h2><p>BIGFISH is being built as an independent intelligence layer — connecting models, memory and autonomous agents through one secure workspace.</p><button className="hero-button" onClick={()=>choose("AI Studio")}>Explore the architecture <ArrowUpRight size={15}/></button></div><div className="brain-art" aria-hidden="true"><div className="orbit o1"/><div className="orbit o2"/><div className="orbit o3"/><div className="brain-core"><BrainCircuit size={65}/></div><div className="node n1"><Cpu size={15}/></div><div className="node n2"><Database size={15}/></div><div className="node n3"><Bot size={15}/></div><small>INDEPENDENT INTELLIGENCE</small></div></section>
<section className="metrics"><Metric icon={Bot} label="ACTIVE AGENTS" value={String(metrics.agents).padStart(2,"0")} foot="Agent runtime staged"/><Metric icon={Workflow} label="TASKS IN QUEUE" value={String(metrics.tasks).padStart(2,"0")} foot="Execution system staged"/><Metric icon={Cpu} label="PROJECTS" value={String(metrics.projects).padStart(2,"0")} foot="Workspace persistence"/><Metric icon={Database} label="MEMORY ITEMS" value={String(metrics.memories).padStart(2,"0")} foot="Memory schema ready"/></section>
<section className="columns"><div className="panel"><div className="panel-head"><div><label>SYSTEM LOG</label><h3>Recent activity</h3></div><button className="link" onClick={()=>setNotice("Activity history will appear as platform services begin running.")}>View all <ArrowUpRight size={13}/></button></div><ActivityRow icon={ShieldCheck} title="AUTHCORE identity connected" detail="Secure workspace session · Active" state="READY" tone="green"/><ActivityRow icon={Database} title="Persistent workspace database connected" detail="Cloudflare D1 · EU region" state="READY" tone="green"/><ActivityRow icon={BrainCircuit} title="AI orchestration layer planned" detail="Architecture · In progress" state="PLANNED" tone="violet"/></div>
<div className="panel"><div className="panel-head"><div><label>PLATFORM STATUS</label><h3>Core systems</h3></div><button className="icon" aria-label="More system options"><MoreHorizontal size={18}/></button></div><Health icon={LayoutDashboard} label="Workspace interface" state="Online" tone="green"/><Health icon={LockKeyhole} label="Identity verification" state="AUTHCORE" tone="green"/><Health icon={Database} label="Persistent storage" state="Connected" tone="green"/><Health icon={BrainCircuit} label="AI brain" state="Planned" tone="blue"/><Health icon={Network} label="Provider gateway" state="Not connected" tone="muted"/><div className="health-foot"><Activity size={14}/> Live monitoring activates with each service.</div></div></section>
<section className="columns"><div className="panel"><div className="panel-head"><div><label>BUILD SEQUENCE</label><h3>What comes next</h3></div><span className="pill">7 PILLARS</span></div><Roadmap number="01" title="Platform foundation" detail="Workspace, API and shared contracts" current/><Roadmap number="02" title="Independent AI brain" detail="Routing, planning and orchestration"/><Roadmap number="03" title="External + local models" detail="Secure provider gateway and local runtime"/><Roadmap number="04" title="Agents, memory and learning" detail="Execution, persistent context and evaluation"/></div>
<div className="panel quick"><label>QUICK ACCESS</label><h3>Make BIGFISH yours.</h3><p>Your workspace is ready for its next layer. Core intelligence services will appear here as they are connected.</p><Quick icon={LayoutDashboard} label="Open projects" onClick={()=>choose("Projects")}/><Quick icon={ShieldCheck} label="Security overview" onClick={()=>choose("Security")}/><Quick icon={Zap} label="Service connections" onClick={()=>choose("Connections")}/></div></section>
</>}
<footer><span>BIGFISH INTELLIGENCE OS</span><span>Independent by design · Built in stages</span></footer></div></main>
{projectModal&&<div className="modal-backdrop" role="presentation" onClick={e=>{if(e.target===e.currentTarget)setProjectModal(false);}}><form className="modal" onSubmit={createProject}><div className="modal-head"><div><label>WORKSPACE</label><h3>Create a project</h3></div><button type="button" className="icon" aria-label="Close" onClick={()=>setProjectModal(false)}><X size={18}/></button></div><label className="field-label">Project name</label><input className="modal-input" value={projectName} onChange={e=>setProjectName(e.target.value)} maxLength={80} placeholder="e.g. My next idea" required/><label className="field-label">Description <span>OPTIONAL</span></label><textarea className="modal-input modal-textarea" value={projectDescription} onChange={e=>setProjectDescription(e.target.value)} maxLength={500} placeholder="What are you building?"/><div className="modal-actions"><button type="button" className="secondary" onClick={()=>setProjectModal(false)}>Cancel</button><button type="submit" className="primary" disabled={savingProject||!projectName.trim()}>{savingProject?"Creating…":"Create project"}</button></div></form></div>}
</div>;
}

function Metric({icon:Icon,label,value,foot}:{icon:typeof Bot;label:string;value:string;foot:string}){return <div className="metric"><div className="metric-icon"><Icon size={17}/></div><label>{label}</label><b>{value}</b><small>{foot}</small></div>;}
function ActivityRow({icon:Icon,title,detail,state,tone}:{icon:typeof Bot;title:string;detail:string;state:string;tone:string}){return <div className="activity-row"><div className={"activity-icon "+tone}><Icon size={17}/></div><div className="activity-copy"><b>{title}</b><small>{detail}</small></div><em className={tone}>{state}</em></div>;}
function Health({icon:Icon,label,state,tone}:{icon:typeof Bot;label:string;state:string;tone:string}){return <div className="health-row"><Icon size={15}/><span>{label}</span><small><i className={tone}/>{state}</small></div>;}
function Roadmap({number,title,detail,current=false}:{number:string;title:string;detail:string;current?:boolean}){return <div className="roadmap-row"><span className={current?"current":""}>{number}</span><div><b>{title}</b><small>{detail}</small></div><em className={current?"current":""}>{current?"IN BUILD":"UP NEXT"}</em></div>;}
function Quick({icon:Icon,label,onClick}:{icon:typeof Bot;label:string;onClick:()=>void}){return <button className="quick-row" onClick={onClick}><Icon size={15}/><span>{label}</span><ArrowUpRight size={14}/></button>;}
