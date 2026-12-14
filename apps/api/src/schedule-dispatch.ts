async function deterministicScheduleId(kind: string, scheduleId: string, scheduledFor: string): Promise<string> {
  const input = new TextEncoder().encode(`bigfish:${kind}:${scheduleId}:${scheduledFor}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  // Stable UUID-shaped identifiers make concurrent dispatch attempts idempotent.
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = Array.from(digest.slice(0, 16), (value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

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
    const taskId = await deterministicScheduleId("task", schedule.id, schedule.next_run_at);
    const eventId = await deterministicScheduleId("event", schedule.id, schedule.next_run_at);
    const marker = new Date().toISOString();
    // The INSERT checks SQLite changes() so only the request whose conditional UPDATE won can enqueue.
    const batch = await db.batch([
      db.prepare(
        "UPDATE agent_schedules SET last_run_at=?,next_run_at=datetime('now','+' || interval_minutes || ' minutes'),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
        "WHERE id=? AND workspace_id=? AND status='active' AND next_run_at=?",
      ).bind(marker, schedule.id, schedule.workspace_id, schedule.next_run_at),
      // A stable task ID makes the same due occurrence idempotent even when
      // two browser tabs dispatch it concurrently with the same timestamp.
      db.prepare(
        "INSERT OR IGNORE INTO tasks (id,workspace_id,agent_id,title,input_json,priority,schedule_id) " +
        "SELECT ?,?,?,?,?,3,? WHERE changes()=1 AND EXISTS (SELECT 1 FROM agent_schedules WHERE id=? AND workspace_id=? AND status='active' AND last_run_at=?)",
      ).bind(taskId, schedule.workspace_id, schedule.agent_id, schedule.title, schedule.input_json, schedule.id, schedule.id, schedule.workspace_id, marker),
      db.prepare(
        "INSERT OR IGNORE INTO task_events (id,workspace_id,task_id,event_type,payload_json) " +
        "SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM tasks WHERE id=? AND workspace_id=?)",
      ).bind(eventId, schedule.workspace_id, taskId, "task.schedule_triggered", JSON.stringify({scheduleId:schedule.id}), taskId, schedule.workspace_id),
    ]);
    if ((batch[1] as {meta:{changes:number}}).meta.changes === 1) created += 1;
  }
  return created;
}
