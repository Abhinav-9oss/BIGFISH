import {useCallback,useEffect,useRef,useState,type FormEvent} from "react";
import {Globe2,MessageCircle,Send,Flag,RefreshCw,ShieldCheck,Users} from "lucide-react";

type ChatMessage={id:string;user_id:string;display_name:string;body:string;created_at:string};
type Props={apiBase:string;token:string;userId:string};

export function GlobalChatPage({apiBase,token,userId}:Props){
 const [messages,setMessages]=useState<ChatMessage[]>([]);
 const [draft,setDraft]=useState("");
 const [loading,setLoading]=useState(true);
 const [sending,setSending]=useState(false);
 const [error,setError]=useState("");
 const [notice,setNotice]=useState("");
 const [online,setOnline]=useState(true);
 const bottomRef=useRef<HTMLDivElement|null>(null);
 const cursorRef=useRef<{createdAt:string;id:string}|null>(null);

 const loadMessages=useCallback(async(initial=false)=>{
  if(document.visibilityState==="hidden"&&!initial)return;
  try{
   const cursor=initial?null:cursorRef.current;
   const query=cursor?"?after="+encodeURIComponent(cursor.createdAt)+"&afterId="+encodeURIComponent(cursor.id):"";
   const response=await fetch(apiBase+"/v1/global-chat"+query,{headers:{Authorization:"Bearer "+token}});
   const data=await response.json().catch(()=>({}));
   if(!response.ok)throw new Error(data.error==="UNAUTHORIZED"?"Your session expired. Sign in again.":"Global Chat could not load.");
   const incoming=(data.messages??[]) as ChatMessage[];
   if(initial){
    setMessages(incoming);
    const last=incoming[incoming.length-1];
    cursorRef.current=last?{createdAt:last.created_at,id:last.id}:null;
   }else if(incoming.length){
    setMessages(current=>{
     const known=new Set(current.map(message=>message.id));
     return [...current,...incoming.filter(message=>!known.has(message.id))].slice(-150);
    });
    const last=incoming[incoming.length-1];
    cursorRef.current={createdAt:last.created_at,id:last.id};
   }
   setOnline(true);setError("");
  }catch(e){
   setOnline(false);
   if(initial)setError(e instanceof Error?e.message:"Could not connect to Global Chat.");
  }finally{if(initial)setLoading(false);}
 },[apiBase,token]);

 useEffect(()=>{
  let active=true;
  const initial=async()=>{if(active)await loadMessages(true);};
  void initial();
  const poll=window.setInterval(()=>{if(active)void loadMessages(false);},10000);
  const onVisibility=()=>{if(document.visibilityState==="visible"&&active)void loadMessages(false);};
  document.addEventListener("visibilitychange",onVisibility);
  return()=>{active=false;window.clearInterval(poll);document.removeEventListener("visibilitychange",onVisibility);};
 },[loadMessages]);

 useEffect(()=>{bottomRef.current?.scrollIntoView({behavior:"smooth",block:"end"});},[messages.length]);

 const sendMessage=async(event:FormEvent)=>{
  event.preventDefault();
  const body=draft.trim();
  if(!body||sending)return;
  setSending(true);setNotice("");setError("");
  try{
   const response=await fetch(apiBase+"/v1/global-chat",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},body:JSON.stringify({body})});
   const data=await response.json().catch(()=>({}));
   if(!response.ok)throw new Error(data.error==="CHAT_RATE_LIMITED"?"You're sending messages too quickly. Try again shortly.":data.error==="CHAT_DAILY_LIMIT"?"You've reached today's chat limit.":data.error==="INVALID_CHAT_MESSAGE"?"Messages must contain 1–1000 characters.":data.message||data.error||"Message could not be sent.");
   setDraft("");
   const sent=data.message as ChatMessage;
   setMessages(current=>[...current.filter(item=>item.id!==sent.id),sent].slice(-150));
   cursorRef.current={createdAt:sent.created_at,id:sent.id};
  }catch(e){setError(e instanceof Error?e.message:"Message could not be sent.");}
  finally{setSending(false);}
 };

 const reportMessage=async(message:ChatMessage)=>{
  if(message.user_id===userId)return;
  if(!window.confirm("Report this message to the BIGFISH moderation team?"))return;
  try{
   const response=await fetch(apiBase+"/v1/global-chat/"+encodeURIComponent(message.id)+"/report",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},body:JSON.stringify({reason:"other"})});
   const data=await response.json().catch(()=>({}));
   if(!response.ok)throw new Error(data.error==="ALREADY_REPORTED"?"You've already reported this message.":"Could not submit report.");
   setNotice("Report submitted. Thank you for helping keep the community safe.");
  }catch(e){setError(e instanceof Error?e.message:"Could not submit report.");}
 };

 return <section className="global-chat-page">
  <div className="welcome chat-welcome"><div><div className="eyebrow">— THE BIGFISH COMMUNITY</div><h1>Global <span>Chat.</span></h1><p>One shared room for ideas, feedback and building together.</p></div><div className="chat-live-pill"><i className={online?"":"offline"}/>{online?"CONNECTED":"RECONNECTING"}</div></div>
  <div className="chat-guidelines"><ShieldCheck size={17}/><span>Be respectful. Don't share passwords, private information or personal contact details. Report harmful messages.</span></div>
  {notice&&<div className="notice"><ShieldCheck size={15}/><span>{notice}</span><button onClick={()=>setNotice("")} aria-label="Dismiss">×</button></div>}
  {error&&<div className="chat-error" role="alert">{error}<button onClick={()=>void loadMessages(true)}><RefreshCw size={13}/> Retry</button></div>}
  <div className="global-chat-panel">
   <div className="chat-panel-head"><div className="chat-room-icon"><Globe2 size={18}/></div><div><b>Global community</b><small>Public room · All BIGFISH users</small></div><div className="chat-head-status"><Users size={14}/> Worldwide</div></div>
   <div className="chat-messages" aria-live="polite">
    {loading?<div className="chat-empty"><RefreshCw size={18}/> Loading community messages…</div>:messages.length===0?<div className="chat-empty"><MessageCircle size={25}/><b>Start the conversation</b><span>Share the first idea with the BIGFISH community.</span></div>:messages.map(message=><article className={"chat-message "+(message.user_id===userId?"mine":"")} key={message.id}>
     <div className="chat-message-avatar">{(message.display_name||"B").slice(0,1).toUpperCase()}</div>
     <div className="chat-message-content"><div className="chat-message-meta"><b>{message.display_name}{message.user_id===userId&&<em>YOU</em>}</b><time dateTime={message.created_at}>{new Date(message.created_at).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"})}</time></div><p>{message.body}</p></div>
     {message.user_id!==userId&&<button className="chat-report" title="Report message" aria-label="Report message" onClick={()=>void reportMessage(message)}><Flag size={13}/></button>}
    </article>)}
    <div ref={bottomRef}/>
   </div>
   <form className="chat-composer" onSubmit={sendMessage}><div className="chat-compose-field"><textarea value={draft} onChange={event=>setDraft(event.target.value)} maxLength={1000} rows={2} placeholder="Share an idea with the community…" aria-label="Write a community message" onKeyDown={event=>{if(event.key==="Enter"&&!event.shiftKey){event.preventDefault();void sendMessage(event as unknown as FormEvent);}}}/><div className="chat-compose-footer"><span>{draft.length}/1000 · Enter to send, Shift+Enter for a new line</span><button className="primary" type="submit" disabled={sending||!draft.trim()}>{sending?"Sending…": "Send"} <Send size={14}/></button></div></div></form>
  </div>
  <div className="chat-footnote"><Globe2 size={13}/> Messages are public to signed-in BIGFISH users and are stored by BIGFISH. New messages refresh automatically about every 10 seconds while this page is visible.</div>
 </section>;
}
