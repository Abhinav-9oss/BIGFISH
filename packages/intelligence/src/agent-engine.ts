import type { IntelligenceMessage, IntelligenceRequest } from "@bigfish/contracts";
import { AIContextCheckpointAdapter, WorkflowRecoveryEngine, type CheckpointStore } from "@bigfish/checkpoint-sdk";

export interface ExecutableTask {
  id:string;workspace_id:string;agent_id:string|null;title:string;input_json:string;attempt_count:number;max_attempts:number;
  worker_id:string;delegation_depth:number;parent_task_id:string|null;lease_generation?:number;
}
export interface ExecutableAgent {
  id:string;workspaceId:string;name:string;description:string;role:string;status:"draft"|"active"|"paused";
  managerAgentId:string|null;allowDelegation:boolean;
}
export interface AgentRepository {
  get(workspaceId:string,agentId:string):Promise<ExecutableAgent|null>;
  listDirectReports(workspaceId:string,managerAgentId:string):Promise<Array<{id:string;name:string}>>;
}
export interface TaskExecutionStore {
  claimNext(workspaceId:string,workerId:string,leaseSeconds?:number,maxConcurrentTasks?:number):Promise<ExecutableTask|null>;
  renewLease?(task:ExecutableTask,leaseSeconds?:number):Promise<boolean>;
  complete(task:ExecutableTask,result:unknown):Promise<boolean>;
  fail(task:ExecutableTask,errorCode:string):Promise<"retry_scheduled"|"failed"|"lease_lost">;
  createDelegated(parent:ExecutableTask,agentId:string,title:string,instructions:string,delegationKey:string):Promise<string|null>;
  checkpointStore?:CheckpointStore;
}
export interface AgentModelExecutor {
  execute(workspaceId:string,request:IntelligenceRequest,maxInputTokens:number,maxOutputTokens:number):Promise<{
    content:string;providerId:string;modelId:string;inputTokens:number;outputTokens:number;
    estimatedCostUsd:number;fallbackUsed:boolean;
  }>;
}
export type AgentExecutionOutcome=
 | {status:"idle"}
 | {status:"completed";taskId:string;providerId:string;modelId:string;delegatedTaskIds:string[]}
 | {status:"retry_scheduled"|"failed"|"lease_lost";taskId:string;code:string};

export class AgentExecutionEngine {
 constructor(private readonly tasks:TaskExecutionStore,private readonly agents:AgentRepository,private readonly models:AgentModelExecutor){}
 async executeNext(workspaceId:string,workerId:string,limits:{maxInputChars?:number;maxInputTokens?:number;maxOutputTokens?:number;maxConcurrentTasks?:number}={}):Promise<AgentExecutionOutcome>{
  const maxInputChars=Math.max(1000,Math.min(8000,Math.floor(limits.maxInputChars??8000)));
  const maxInputTokens=Math.max(1000,Math.min(6000,Math.floor(limits.maxInputTokens??6000)));
  const maxOutputTokens=Math.max(128,Math.min(1200,Math.floor(limits.maxOutputTokens??1200)));
  const maxConcurrentTasks=Math.max(1,Math.min(4,Math.floor(limits.maxConcurrentTasks??1)));
  const task=await this.tasks.claimNext(workspaceId,workerId,90,maxConcurrentTasks,true);
  if(!task)return{status:"idle"};
  if(!task.agent_id)return this.fail(task,"AGENT_REQUIRED");
  const agent=await this.agents.get(workspaceId,task.agent_id);
  if(!agent)return this.fail(task,"AGENT_NOT_FOUND");
  if(agent.status!=="active")return this.fail(task,"AGENT_NOT_ACTIVE");
  let input:Record<string,unknown>;
  try{const parsed=JSON.parse(task.input_json) as unknown;input=parsed&&typeof parsed==="object"&&!Array.isArray(parsed)?parsed as Record<string,unknown>:{};}
  catch{return this.fail(task,"TASK_INPUT_INVALID");}
  const instructions=typeof input.instructions==="string"?input.instructions:JSON.stringify(input);
  if(instructions.length>maxInputChars)return this.fail(task,"TASK_INPUT_TOO_LARGE");
  const reports=agent.allowDelegation&&task.delegation_depth<3?await this.agents.listDirectReports(workspaceId,agent.id):[];
  const messages:IntelligenceMessage[]=[
   {role:"system",content:[
    "You are a BIGFISH workspace agent.","Role: "+agent.role,"Name: "+agent.name,"Purpose: "+agent.description,
    "Complete the assigned task using only capabilities actually available.",
    "Do not claim to have used tools, accessed files, or performed external actions unless those actions were actually provided and executed.",
    "If information is missing, state the limitation clearly.",
    ...(agent.allowDelegation&&task.delegation_depth<3?[
      "You may delegate bounded subtasks only to the direct reports listed below.",
      "When delegation is genuinely useful, respond as JSON with keys content (a concise status string) and delegations (an array of at most 3 objects with agentId, title, instructions).",
      "Do not invent agent IDs. Do not include secrets or request external side effects.","Direct reports: "+JSON.stringify(reports),
      "If delegation is not needed, respond normally without a delegations field.",
    ]:["Delegation is disabled for this agent or the maximum delegation depth has been reached."]),
   ].join("\n")},
   {role:"user",content:"Task: "+task.title+"\n\nInstructions:\n"+instructions},
  ];
  let leaseLost=false;
  const heartbeatTimer=this.tasks.renewLease?setInterval(()=>{void this.tasks.renewLease!(task,90).then(ok=>{if(!ok)leaseLost=true;}).catch(()=>{leaseLost=true;});},25000):null;
  try{
   let result:Awaited<ReturnType<AgentModelExecutor["execute"]>>;
   if(this.tasks.checkpointStore&&Number.isSafeInteger(task.lease_generation)&&Number(task.lease_generation)>0){
    const aiAdapter=new AIContextCheckpointAdapter();
    const recovery=new WorkflowRecoveryEngine(this.tasks.checkpointStore);
    const snapshot=await recovery.run({
     taskId:task.id,workspaceId:task.workspace_id,workerId:task.worker_id,fencingToken:Number(task.lease_generation),
     workflowId:"bigfish.agent-execution",workflowVersion:"1.0.0",
     initialContext:{agentId:agent.id,agentRole:agent.role,modelTaskType:"agent"},
     auxiliaryCheckpoint:{adapter:aiAdapter,stepId:"agent-prompt-context",state:{
      messages,structuredState:{taskId:task.id,agentId:agent.id,delegationDepth:task.delegation_depth},
     }},
     steps:[{id:"model-inference",run:async()=>this.models.execute(workspaceId,{
      messages,taskType:"agent",preferredMode:"automatic",
     },maxInputTokens,maxOutputTokens),auxiliaryCheckpoint:{adapter:aiAdapter,capture:(state)=>{
      const output=state.outputs["model-inference"] as Record<string,unknown>;
      if(!output||typeof output.content!=="string"||typeof output.providerId!=="string"||typeof output.modelId!=="string")
       throw new Error("AI_CONTEXT_MODEL_RESULT_INVALID");
      return {messages:[...messages,{role:"assistant" as const,content:output.content}],
       model:{providerId:output.providerId,modelId:output.modelId},
       structuredState:{taskId:task.id,agentId:agent.id,delegationDepth:task.delegation_depth}};
     }} }],
    });
    const recovered=snapshot.outputs["model-inference"];
    if(!recovered||typeof recovered!=="object"||Array.isArray(recovered))throw new Error("RECOVERED_MODEL_RESULT_INVALID");
    const v=recovered as Record<string,unknown>;
    if(typeof v.content!=="string"||typeof v.providerId!=="string"||typeof v.modelId!=="string"||
      typeof v.inputTokens!=="number"||typeof v.outputTokens!=="number"||typeof v.estimatedCostUsd!=="number"||typeof v.fallbackUsed!=="boolean")
      throw new Error("RECOVERED_MODEL_RESULT_INVALID");
    result={content:v.content,providerId:v.providerId,modelId:v.modelId,inputTokens:v.inputTokens,outputTokens:v.outputTokens,estimatedCostUsd:v.estimatedCostUsd,fallbackUsed:v.fallbackUsed};
   }else{
    result=await this.models.execute(workspaceId,{messages,taskType:"agent",preferredMode:"automatic"},maxInputTokens,maxOutputTokens);
   }
   let content=result.content;
   let delegationRequests:Array<{agentId?:unknown;title?:unknown;instructions?:unknown}>=[];
   try{const envelope=JSON.parse(result.content) as {content?:unknown;delegations?:unknown};
    if(envelope&&typeof envelope==="object"&&Array.isArray(envelope.delegations)){
     if(typeof envelope.content==="string")content=envelope.content.slice(0,12000);
     delegationRequests=envelope.delegations.slice(0,3) as typeof delegationRequests;
    }
   }catch{/* Plain text is valid; delegation requires explicit JSON. */}
   const delegatedTaskIds:string[]=[];
   if(agent.allowDelegation&&task.delegation_depth<3&&delegationRequests.length>0){
    const allowed=new Set(reports.map(r=>r.id));
    for(const item of delegationRequests){
     if(typeof item.agentId!=="string"||!allowed.has(item.agentId)||typeof item.title!=="string"||typeof item.instructions!=="string")continue;
     const title=item.title.trim().slice(0,160),instructions=item.instructions.trim().slice(0,8000);
     if(!title||!instructions)continue;
     const child=await this.tasks.createDelegated(task,item.agentId,title,instructions,item.agentId+":"+title.toLowerCase());
     if(child)delegatedTaskIds.push(child);
    }
   }
   if(leaseLost)return{status:"lease_lost",taskId:task.id,code:"TASK_LEASE_LOST"};
   const saved=await this.tasks.complete(task,{content,delegatedTaskIds,providerId:result.providerId,modelId:result.modelId,
    inputTokens:result.inputTokens,outputTokens:result.outputTokens,costUsd:result.estimatedCostUsd,fallbackUsed:result.fallbackUsed});
   if(!saved)return{status:"lease_lost",taskId:task.id,code:"TASK_LEASE_LOST"};
   return{status:"completed",taskId:task.id,providerId:result.providerId,modelId:result.modelId,delegatedTaskIds};
  }catch(error){return this.fail(task,error instanceof Error&&error.message==="TASK_LEASE_LOST"?"TASK_LEASE_LOST":"AGENT_EXECUTION_FAILED");}
  finally{if(heartbeatTimer!==null)clearInterval(heartbeatTimer);}
 }
 private async fail(task:ExecutableTask,code:string):Promise<AgentExecutionOutcome>{
  const status=await this.tasks.fail(task,code);
  return{status,taskId:task.id,code};
 }
}
