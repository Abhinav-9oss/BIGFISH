export async function enqueueDueSchedules(db: D1Database, workspaceId: string): Promise<number> {
  const due = await db.prepare(
    "SELECT s.id,s.workspace_id,s.agent_id,s.title,s.input_json,s.interval_minutes,s.next_run_at " +
    "FROM agent_schedules s JOIN agents a ON a.id=s.agent_id AND a.workspace_id=s.workspace_id " +
    "WHERE s.status='active' AND s.next_run_at <= datetime('now') AND a.status='active' " +
    "AND s.workspace_id=? " +
    "AND COALESCE(json_extract(a.configuration_json,'$.allowScheduling'),0)=1 " +
    "ORDER BY s.next_run_at ASC LIMIT 10",
  ).bind(workspaceId).all<{id:string;workspace_id:string;agent_id:string;title:string;input_json:string;interval_minutes:number;next_run_at:string}>();
  let created = 0;
  for (const schedule of due.results ?? []) {
    const taskId = crypto.randomUUID();
    const marker = new Date().toISOString();
    const batch = await db.batch([
      db.prepare(
        "UPDATE agent_schedules SET last_run_at=?,next_run_at=datetime('now','+' || interval_minutes || ' minutes'),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
        "WHERE id=? AND status='active' AND next_run_at=?",
      ).bind(marker, schedule.id, schedule.next_run_at),
      db.prepare(
        "INSERT INTO tasks (id,workspace_id,agent_id,title,input_json,priority,schedule_id) " +
        "SELECT ?,?,?,?,?,3,? WHERE EXISTS (SELECT 1 FROM agent_schedules WHERE id=? AND status='active' AND last_run_at=?)",
      ).bind(taskId, schedule.workspace_id, schedule.agent_id, schedule.title, schedule.input_json, schedule.id, schedule.id, marker),
      db.prepare(
        "INSERT INTO task_events (id,workspace_id,task_id,event_type,payload_json) " +
        "SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM tasks WHERE id=?)",
      ).bind(crypto.randomUUID(), schedule.workspace_id, taskId, "task.schedule_triggered", JSON.stringify({scheduleId:schedule.id}), taskId),
    ]);
    if ((batch[1] as {meta:{changes:number}}).meta.changes === 1) created += 1;
  }
  return created;
}
