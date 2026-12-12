import {useEffect,useRef,useState,type FormEvent} from "react";
import {ArrowUpRight,CheckCircle2,ChevronRight,Clock3,Terminal as TerminalIcon} from "lucide-react";
import {openTerminalSocket,restoreTerminalSession} from "./terminal-session-client";

type Props={apiBase:string;token:string};
type Session={sessionId:string;outputTail?:string;lastCommandId?:string;interrupted?:boolean;createdAt?:number};
type SavedCommand={commandId:string;command:string;output:string;exitCode:number;completedAt:number};
type Line={id:string;command:string;output:string;exitCode:number|null};

function newId(){return crypto.randomUUID();}

export function TerminalPage({apiBase,token}:Props){
 const[sessionId,setSessionId]=useState("");
 const[command,setCommand]=useState("");
 const[lines,setLines]=useState<Line[]>([]);
 const[busy,setBusy]=useState(false);
 const[connected,setConnected]=useState(false);
 const socketRef=useRef<WebSocket|null>(null);
 const[error,setError]=useState("");
 const[inputHistory,setInputHistory]=useState<string[]>([]);
 const[historyIndex,setHistoryIndex]=useState(-1);
 const endRef=useRef<HTMLDivElement|null>(null);
 const base=apiBase.replace(/\/+$/,"");

 useEffect(()=>{
  let cancelled=false;
  fetch(base+"/v1/terminal/sessions",{headers:{Authorization:"Bearer "+token}})
   .then(async r=>{const d=await r.json();if(!r.ok)throw new Error(d.error||"Could not restore terminal sessions.");return d;})
   .then(async d=>{
    if(cancelled)return;
    const saved=(Array.isArray(d.sessions)?d.sessions:[]).sort((a:Session,b:Session)=>(b.createdAt||0)-(a.createdAt||0))[0] as Session|undefined;
    if(saved){
     const checkpoint=await restoreTerminalSession(base,token,saved.sessionId);
     if(cancelled)return;
     setSessionId(saved.sessionId);
     const history=(checkpoint?.commandHistory||[]) as SavedCommand[];
     if(history.length)setLines(history.map(item=>({id:item.commandId,command:item.command,output:item.output,exitCode:item.exitCode})));
     else if(checkpoint?.outputTail||saved.outputTail)setLines([{id:newId(),command:"",output:checkpoint?.outputTail||saved.outputTail||"",exitCode:null}]);
     if(checkpoint?.interrupted||saved.interrupted)setError("Previous runtime stopped. The latest saved terminal state was restored; unfinished commands were not repeated.");
    }else setSessionId(newId());
   })
   .catch(e=>{if(!cancelled){setSessionId(newId());setError(e instanceof Error?e.message:"Terminal recovery unavailable.");}});
  return()=>{cancelled=true;};
 },[base,token]);


 useEffect(()=>{
  if(!sessionId)return;
  let cancelled=false;
  let socket:WebSocket|null=null;
  openTerminalSocket(base,token,sessionId).then(ws=>{
   if(cancelled){ws.close();return;}
   socket=ws;socketRef.current=ws;setConnected(true);setError("");
   ws.addEventListener("message",event=>{
    let data:any;
    try{data=JSON.parse(String(event.data));}catch{setError("Terminal sent an invalid response.");return;}
    if(data.type==="ready"){
     const history=Array.isArray(data.commandHistory)?data.commandHistory as SavedCommand[]:[];
     if(history.length)setLines(history.map(item=>({id:item.commandId,command:item.command,output:item.output,exitCode:item.exitCode})));
     else if(typeof data.outputTail==="string"&&data.outputTail)setLines([{id:newId(),command:"",output:data.outputTail,exitCode:null}]);
     if(data.interrupted)setError("Previous runtime stopped. The latest saved terminal state was restored; unfinished commands were not repeated.");
     return;
    }
    if(data.type==="result"){
     setLines(v=>[...v,{id:data.commandId||newId(),command:data.command||"",output:data.output||"",exitCode:data.exitCode??0}].slice(-100));
     setBusy(false);return;
    }
    if(data.type==="error"){
     setError(data.error||"Terminal command failed.");setBusy(false);
    }
   });
   ws.addEventListener("close",()=>{
    if(socketRef.current===ws)socketRef.current=null;
    setConnected(false);setBusy(false);
    if(!cancelled)setError("Live terminal connection closed. Reopen the terminal to reconnect.");
   });
  }).catch(e=>{
   if(!cancelled){setConnected(false);setError(e instanceof Error?e.message:"Could not connect to the live terminal.");}
  });
  return()=>{
   cancelled=true;
   if(socketRef.current===socket)socketRef.current=null;
   socket?.close();setConnected(false);
  };
 },[base,token,sessionId]);

 useEffect(()=>{endRef.current?.scrollIntoView({behavior:"smooth",block:"end"});},[lines,busy]);


 const submit=async(e:FormEvent)=>{
  e.preventDefault();
  const value=command.trim();
  const socket=socketRef.current;
  if(!value||busy||!sessionId)return;
  if(!socket||socket.readyState!==WebSocket.OPEN){setError("Live terminal is not connected. Wait for reconnection before sending commands.");return;}
  const commandId=newId();
  setCommand("");setBusy(true);setError("");setInputHistory(v=>[value,...v].slice(0,50));setHistoryIndex(-1);
  try{socket.send(JSON.stringify({type:"command",commandId,command:value}));}
  catch{setBusy(false);setError("Could not send the command over the live terminal connection.");}
 };
 const clear=()=>setLines([]);
 const handleKeyDown=(e:React.KeyboardEvent<HTMLInputElement>)=>{
  if(e.key==="ArrowUp"&&inputHistory.length){e.preventDefault();const next=Math.min(historyIndex+1,inputHistory.length-1);setHistoryIndex(next);setCommand(inputHistory[next]||"");}
  if(e.key==="ArrowDown"&&historyIndex>=0){e.preventDefault();const next=historyIndex-1;setHistoryIndex(next);setCommand(next<0?"":inputHistory[next]||"");}
 };

 return <section className="resource-page terminal-page">
  <div className="resource-heading"><div><div className="eyebrow">COMPUTE ENVIRONMENT</div><h2>Terminal</h2><p>A workspace-isolated command environment with persistent files and safe recovery.</p></div><div className="terminal-status"><i/> {connected?"LIVE CONNECTION":"CONNECTING…"}</div></div>
  <div className="notice"><CheckCircle2 size={15}/><span>Commands run in your private workspace. This first executor intentionally supports a restricted command set; it does not expose a general-purpose host shell.</span></div>
  <div className="terminal-window">
   <div className="terminal-titlebar"><div className="terminal-lights"><i/><i/><i/></div><div><TerminalIcon size={13}/> BIGFISH TERMINAL</div><button type="button" onClick={clear}>Clear output</button></div>
   <div className="terminal-output" role="log" aria-live="polite">
    <div className="terminal-welcome">BIGFISH isolated workspace · Type <b>help</b> to see available commands.</div>
    {lines.map(line=><div className="terminal-line" key={line.id}>
     {line.command&&<div className="terminal-command"><ChevronRight size={13}/><span>{line.command}</span></div>}
     {line.output&&<pre>{line.output}</pre>}
     {line.exitCode!==null&&line.exitCode!==0&&<small className="terminal-failure">Command rejected or failed (exit {line.exitCode}).</small>}
    </div>)}
    {busy&&<div className="terminal-running"><span/> Running safe workspace operation…</div>}
    <div ref={endRef}/>
   </div>
   <form className="terminal-prompt" onSubmit={submit}><span>workspace $</span><input value={command} onChange={e=>setCommand(e.target.value)} onKeyDown={handleKeyDown} placeholder={!sessionId?"Restoring workspace…":connected?"Enter a command…":"Connecting to terminal…"} disabled={!sessionId||!connected||busy} autoComplete="off" spellCheck={false}/><button type="submit" disabled={!sessionId||!connected||busy||!command.trim()}><ArrowUpRight size={15}/></button></form>
  </div>
  {error&&<div className="notice terminal-notice"><Clock3 size={15}/><span>{error}</span><button type="button" onClick={()=>setError("")}>Dismiss</button></div>}
  <div className="terminal-command-guide"><b>Available commands</b><span>help</span><span>pwd</span><span>ls [path]</span><span>cat file</span><span>mkdir name</span><span>touch file</span><span>write file text</span><span>echo text</span><span>date</span><span>whoami</span></div>
 </section>;
}
