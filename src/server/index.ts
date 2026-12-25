import { Hono } from 'hono';
import { createAuth } from './auth';

type D1Result = { meta: { changes: number } };
type D1Rows = { results: Record<string, unknown>[] };
type D1Statement = {
  bind(...values: unknown[]): D1Statement;
  all(): Promise<D1Rows>;
  run(): Promise<D1Result>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
};
type D1Binding = { prepare(query: string): D1Statement };
type AssetBinding = { fetch(request: Request): Promise<Response> };
type AIBinding = { run(model: string, input: Record<string, unknown>): Promise<any> };
type Env = { DB: D1Binding; BETTER_AUTH_SECRET: string; ASSETS: AssetBinding; AI?: AIBinding };
const app = new Hono<{ Bindings: Env }>();
const statuses = ['not_started','in_progress','halfway','waiting','completed','cancelled'];
const priorities = ['low','medium','high','urgent'];
function parseAIJson(value:any):any {
 const candidates:string[]=[];
 const visit=(node:any,depth=0)=>{
  if(node==null||depth>20)return;
  if(typeof node==='string'){if(node.trim())candidates.push(node.trim());return;}
  if(Array.isArray(node)){for(const item of node)visit(item,depth+1);return;}
  if(typeof node!=='object')return;
  if(Array.isArray(node.suggestions)||Array.isArray(node.projects)||Array.isArray(node.tasks)){candidates.push(JSON.stringify(node));return;}
  const preferred=['choices','output_text','text','content','message','delta','output','response','result','generated_text','tool_calls','function','arguments'];
  for(const key of preferred)if(node[key]!==undefined&&node[key]!==null)visit(node[key],depth+1);
  const ignored=new Set(['id','object','created','model','service_tier','usage','prompt_logprobs','prompt_token_ids','prompt_text','kv_transfer_params','ec_transfer_params','metrics','finish_reason','index']);
  for(const [key,child] of Object.entries(node))if(!preferred.includes(key)&&!ignored.has(key))visit(child,depth+1);
 };
 visit(value);
 for(const candidate of candidates){
  const cleaned=candidate.replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'').trim();
  const start=cleaned.indexOf('{');if(start<0)continue;
  let depth=0,inString=false,escaped=false;
  for(let i=start;i<cleaned.length;i++){
   const ch=cleaned[i];
   if(inString){if(escaped)escaped=false;else if(ch==='\\')escaped=true;else if(ch==='"')inString=false;continue;}
   if(ch==='"'){inString=true;continue;}
   if(ch==='{')depth++;
   else if(ch==='}'&&--depth===0){try{return JSON.parse(cleaned.slice(start,i+1));}catch{break;}}
  }
 }
 const previews=candidates.slice(0,4).map(x=>x.slice(0,180).replace(/[\\r\\n]+/g,' '));
 const shape=value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([key,child]:[string,any])=>[key,Array.isArray(child)?'array('+child.length+')':child===null?'null':typeof child])):typeof value;
 throw new Error('AI response did not contain parseable JSON. Top-level shape: '+JSON.stringify(shape)+'; text previews: '+JSON.stringify(previews));
}


async function currentUser(c: any) {
  const auth = createAuth(c.env.DB, c.env.BETTER_AUTH_SECRET, new URL(c.req.url).origin);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  return session?.user ?? null;
}
async function requireUser(c: any) {
  const user = await currentUser(c);
  if (!user) return null;
  return user;
}
async function ownsWorkspace(c: any, userId: string, workspaceId: string) {
  return c.env.DB.prepare('SELECT id FROM workspaces WHERE id = ? AND user_id = ?').bind(workspaceId,userId).first();
}

function nextOccurrence(task: any): string | null {
  if (!task.recurrence_frequency || !task.planned_date) return null;
  const current = new Date(String(task.planned_date) + 'T12:00:00Z');
  const interval = Math.max(1, Number(task.recurrence_interval) || 1);
  let next = new Date(current);
  if (task.recurrence_frequency === 'daily') next.setUTCDate(next.getUTCDate() + interval);
  else if (task.recurrence_frequency === 'weekly') {
    const days: number[] = (() => { try { return JSON.parse(String(task.recurrence_days || '[]')); } catch { return []; } })();
    if (days.length) {
      const startWeek = new Date(current); startWeek.setUTCDate(startWeek.getUTCDate() - ((startWeek.getUTCDay() + 6) % 7));
      for (let i = 1; i <= 3700; i++) {
        const candidate = new Date(current); candidate.setUTCDate(candidate.getUTCDate() + i);
        const mondayIndex = (candidate.getUTCDay() + 6) % 7;
        const candidateWeek = new Date(candidate); candidateWeek.setUTCDate(candidateWeek.getUTCDate() - ((candidateWeek.getUTCDay() + 6) % 7));
        const weekIndex = Math.round((candidateWeek.getTime() - startWeek.getTime()) / 604800000);
        if (weekIndex % interval === 0 && days.includes(mondayIndex)) { next = candidate; break; }
      }
    } else next.setUTCDate(next.getUTCDate() + 7 * interval);
  } else if (task.recurrence_frequency === 'monthly') {
    const day = current.getUTCDate();
    next = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + interval, 1));
    const last = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
    next.setUTCDate(Math.min(day, last));
  } else if (task.recurrence_frequency === 'yearly') {
    next = new Date(Date.UTC(current.getUTCFullYear() + interval, current.getUTCMonth(), Math.min(current.getUTCDate(), 28)));
  } else return null;
  const value = next.toISOString().slice(0,10);
  if (task.recurrence_end && value > String(task.recurrence_end)) return null;
  return value;
}

// Deployment diagnostic. Never returns secret values.
app.get('/api/health', async (c) => {
  const secretConfigured = typeof c.env.BETTER_AUTH_SECRET === 'string' && c.env.BETTER_AUTH_SECRET.length >= 32;
  try {
    const { results } = await c.env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    const tables = results.map((r) => String(r.name));
    const required = ['user','session','account','verification','workspaces','tasks','daylogs','workspace_categories','workspace_sections','workspace_records','projects','task_subtasks','task_dependencies','task_history','routines','routine_logs','notification_preferences','context_entries'];
    const missingTables = required.filter((name) => !tables.includes(name));
    return c.json({ok:secretConfigured && missingTables.length===0,secretConfigured,databaseConnected:true,missingTables});
  } catch {
    return c.json({ok:false,secretConfigured,databaseConnected:false,missingTables:['database check failed']},503);
  }
});
app.on(['GET','POST'],'/api/auth/*',(c)=>
  createAuth(c.env.DB,c.env.BETTER_AUTH_SECRET,new URL(c.req.url).origin).handler(c.req.raw)
);
app.get('/api/me',async(c)=>{
  const user=await requireUser(c);
  return c.json({user:user?{id:user.id,name:user.name,email:user.email}:null});
});

// Workspaces are independent containers for context, records, categories, projects and work.
app.get('/api/workspaces',async(c)=>{
  const user=await requireUser(c); if(!user)return c.json({error:'Unauthorized'},401);
  const {results}=await c.env.DB.prepare('SELECT * FROM workspaces WHERE user_id=? ORDER BY created_at').bind(user.id).all();
  return c.json({workspaces:results});
});
app.post('/api/workspaces',async(c)=>{
  const user=await requireUser(c);if(!user)return c.json({error:'Unauthorized'},401);
  const b=await c.req.json<any>();const name=String(b.name||'').trim();
  if(!name||name.length>60)return c.json({error:'Enter a workspace name under 60 characters.'},400);
  const id=crypto.randomUUID();const color=b.color||'#4A6444';
  await c.env.DB.prepare('INSERT INTO workspaces(id,user_id,name,color,description,icon,timezone) VALUES(?,?,?,?,?,?,?)').bind(id,user.id,name,color,b.description||null,b.icon||'folder',b.timezone||'Africa/Lagos').run();
  return c.json({workspace:{id,name,color,description:b.description||null}},201);
});
app.patch('/api/workspaces/:id',async(c)=>{
  const user=await requireUser(c);if(!user)return c.json({error:'Unauthorized'},401);
  const b=await c.req.json<any>();const fields:{[k:string]:string}={name:'name',description:'description',color:'color',icon:'icon'};
  const sets:string[]=[];const vals:unknown[]=[];
  for(const [key,col] of Object.entries(fields)){if(b[key]!==undefined){sets.push(col+'=?');vals.push(String(b[key]));}}
  if(!sets.length)return c.json({error:'No changes supplied.'},400);
  sets.push('updated_at=CURRENT_TIMESTAMP');vals.push(c.req.param('id'),user.id);
  const r=await c.env.DB.prepare(`UPDATE workspaces SET ${sets.join(',')} WHERE id=? AND user_id=?`).bind(...vals).run();
  return r.meta.changes?c.json({ok:true}):c.json({error:'Workspace not found.'},404);
});
app.delete('/api/workspaces/:id',async(c)=>{
  const user=await requireUser(c);if(!user)return c.json({error:'Unauthorized'},401);
  await c.env.DB.prepare('DELETE FROM workspaces WHERE id=? AND user_id=?').bind(c.req.param('id'),user.id).run();return c.json({ok:true});
});

// Workspace categories
app.get('/api/categories',async(c)=>{
 const user=await requireUser(c);if(!user)return c.json({error:'Unauthorized'},401);
 const wid=c.req.query('workspaceId');const q=wid?'SELECT * FROM workspace_categories WHERE user_id=? AND workspace_id=? ORDER BY name':'SELECT * FROM workspace_categories WHERE user_id=? ORDER BY name';
 const {results}=await (wid?c.env.DB.prepare(q).bind(user.id,wid):c.env.DB.prepare(q).bind(user.id)).all();return c.json({categories:results});
});
app.post('/api/categories',async(c)=>{
 const user=await requireUser(c);if(!user)return c.json({error:'Unauthorized'},401);const b=await c.req.json<any>();
 if(!b.workspaceId||!await ownsWorkspace(c,user.id,b.workspaceId))return c.json({error:'Choose a valid workspace.'},400);
 const name=String(b.name||'').trim();if(!name)return c.json({error:'Category name is required.'},400);
 const id=crypto.randomUUID();await c.env.DB.prepare('INSERT INTO workspace_categories(id,user_id,workspace_id,name,color) VALUES(?,?,?,?,?)').bind(id,user.id,b.workspaceId,name,b.color||'#7E9675').run();return c.json({category:{id,name,workspace_id:b.workspaceId,color:b.color||'#7E9675'}},201);
});
app.delete('/api/categories/:id',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);await c.env.DB.prepare('DELETE FROM workspace_categories WHERE id=? AND user_id=?').bind(c.req.param('id'),u.id).run();return c.json({ok:true});});

// Workspace sections and records
app.get('/api/workspaces/:id/sections',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);if(!await ownsWorkspace(c,u.id,c.req.param('id')))return c.json({error:'Not found'},404);
 const {results}=await c.env.DB.prepare('SELECT * FROM workspace_sections WHERE user_id=? AND workspace_id=? ORDER BY sort_order,created_at').bind(u.id,c.req.param('id')).all();return c.json({sections:results});
});
app.post('/api/workspaces/:id/sections',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const wid=c.req.param('id');if(!await ownsWorkspace(c,u.id,wid))return c.json({error:'Not found'},404);
 const b=await c.req.json<any>();const name=String(b.name||'').trim();if(!name)return c.json({error:'Section name is required.'},400);
 const id=crypto.randomUUID();await c.env.DB.prepare('INSERT INTO workspace_sections(id,user_id,workspace_id,name,description,section_type,content) VALUES(?,?,?,?,?,?,?)').bind(id,u.id,wid,name,b.description||null,b.sectionType||'custom',b.content||null).run();return c.json({section:{id,name,workspace_id:wid}},201);
});
app.get('/api/workspaces/:id/records',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const {results}=await c.env.DB.prepare('SELECT * FROM workspace_records WHERE user_id=? AND workspace_id=? ORDER BY updated_at DESC').bind(u.id,c.req.param('id')).all();return c.json({records:results});
});
app.post('/api/workspaces/:id/records',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const wid=c.req.param('id');if(!await ownsWorkspace(c,u.id,wid))return c.json({error:'Not found'},404);
 const b=await c.req.json<any>();const title=String(b.title||'').trim();if(!title)return c.json({error:'Title is required.'},400);
 const id=crypto.randomUUID();await c.env.DB.prepare('INSERT INTO workspace_records(id,user_id,workspace_id,section_id,title,body,record_type,tags) VALUES(?,?,?,?,?,?,?,?)').bind(id,u.id,wid,b.sectionId||null,title,b.body||null,b.recordType||'note',JSON.stringify(b.tags||[])).run();return c.json({record:{id,title,body:b.body||'',record_type:b.recordType||'note'}},201);
});
app.patch('/api/records/:id',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const b=await c.req.json<any>(),id=c.req.param('id');const old=await c.env.DB.prepare('SELECT id FROM workspace_records WHERE id=? AND user_id=?').bind(id,u.id).first();if(!old)return c.json({error:'Record not found.'},404);const sets:string[]=[],vals:unknown[]=[];if(b.title!==undefined){const title=String(b.title||'').trim();if(!title)return c.json({error:'Title is required.'},400);sets.push('title=?');vals.push(title);}if(b.body!==undefined){sets.push('body=?');vals.push(b.body||null);}if(b.recordType!==undefined){sets.push('record_type=?');vals.push(b.recordType);}if(!sets.length)return c.json({error:'No record changes supplied.'},400);sets.push('updated_at=CURRENT_TIMESTAMP');vals.push(id,u.id);await c.env.DB.prepare('UPDATE workspace_records SET '+sets.join(',')+' WHERE id=? AND user_id=?').bind(...vals).run();return c.json({ok:true});});
app.delete('/api/records/:id',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);await c.env.DB.prepare('DELETE FROM workspace_records WHERE id=? AND user_id=?').bind(c.req.param('id'),u.id).run();return c.json({ok:true});});

// Projects
app.get('/api/projects',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const wid=c.req.query('workspaceId');const q=wid?'SELECT * FROM projects WHERE user_id=? AND workspace_id=? ORDER BY created_at DESC':'SELECT * FROM projects WHERE user_id=? ORDER BY created_at DESC';const {results}=await (wid?c.env.DB.prepare(q).bind(u.id,wid):c.env.DB.prepare(q).bind(u.id)).all();return c.json({projects:results});});
app.post('/api/projects',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const b=await c.req.json<any>();const title=String(b.title||'').trim();if(!title)return c.json({error:'Project title is required.'},400);if(b.workspaceId&&!await ownsWorkspace(c,u.id,b.workspaceId))return c.json({error:'Invalid workspace.'},400);const id=crypto.randomUUID();await c.env.DB.prepare('INSERT INTO projects(id,user_id,workspace_id,title,description,status,start_date,target_date) VALUES(?,?,?,?,?,?,?,?)').bind(id,u.id,b.workspaceId||null,title,b.description||null,b.status||'active',b.startDate||null,b.targetDate||null).run();return c.json({project:{id,title,workspace_id:b.workspaceId||null,status:b.status||'active'}},201);});

app.get('/api/projects/:id',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const id=c.req.param('id');
 const project=await c.env.DB.prepare('SELECT * FROM projects WHERE id=? AND user_id=?').bind(id,u.id).first<any>();if(!project)return c.json({error:'Project not found.'},404);
 const [milestones,updates,tasks]=await Promise.all([
  c.env.DB.prepare('SELECT * FROM project_milestones WHERE project_id=? AND user_id=? ORDER BY sort_order,due_date,created_at').bind(id,u.id).all(),
  c.env.DB.prepare('SELECT * FROM project_updates WHERE project_id=? AND user_id=? ORDER BY created_at DESC LIMIT 100').bind(id,u.id).all(),
  c.env.DB.prepare('SELECT id,title,status,priority,planned_date,hard_deadline FROM tasks WHERE project_id=? AND user_id=? ORDER BY CASE WHEN planned_date IS NULL THEN 1 ELSE 0 END,planned_date').bind(id,u.id).all()
 ]);
 return c.json({project,milestones:milestones.results,updates:updates.results,tasks:tasks.results});
});
app.patch('/api/projects/:id',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const id=c.req.param('id'),old=await c.env.DB.prepare('SELECT * FROM projects WHERE id=? AND user_id=?').bind(id,u.id).first<any>();if(!old)return c.json({error:'Project not found.'},404);
 const b=await c.req.json<any>(),map:any={title:'title',description:'description',status:'status',startDate:'start_date',targetDate:'target_date'};
 const sets:string[]=[],vals:any[]=[];for(const [key,col] of Object.entries(map)){if(b[key]!==undefined){sets.push(col+'=?');vals.push(b[key]||null);}}
 if(!sets.length)return c.json({error:'No project changes supplied.'},400);sets.push('updated_at=CURRENT_TIMESTAMP');vals.push(id,u.id);
 await c.env.DB.prepare('UPDATE projects SET '+sets.join(',')+' WHERE id=? AND user_id=?').bind(...vals).run();return c.json({ok:true});
});
app.delete('/api/projects/:id',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const r=await c.env.DB.prepare('DELETE FROM projects WHERE id=? AND user_id=?').bind(c.req.param('id'),u.id).run();return r.meta.changes?c.json({ok:true}):c.json({error:'Project not found.'},404);});
app.post('/api/projects/:id/milestones',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const pid=c.req.param('id'),p=await c.env.DB.prepare('SELECT id FROM projects WHERE id=? AND user_id=?').bind(pid,u.id).first();if(!p)return c.json({error:'Project not found.'},404);
 const b=await c.req.json<any>(),title=String(b.title||'').trim();if(!title)return c.json({error:'Milestone title is required.'},400);const id=crypto.randomUUID();
 await c.env.DB.prepare('INSERT INTO project_milestones(id,user_id,project_id,title,description,due_date,status,sort_order) VALUES(?,?,?,?,?,?,?,?)').bind(id,u.id,pid,title,b.description||null,b.dueDate||null,b.status||'not_started',Number(b.sortOrder)||0).run();return c.json({milestone:{id,title,due_date:b.dueDate||null,status:b.status||'not_started'}},201);
});
app.patch('/api/projects/:id/milestones/:milestoneId',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const b=await c.req.json<any>(),id=c.req.param('milestoneId'),pid=c.req.param('id');
 const m=await c.env.DB.prepare('SELECT * FROM project_milestones WHERE id=? AND project_id=? AND user_id=?').bind(id,pid,u.id).first<any>();if(!m)return c.json({error:'Milestone not found.'},404);
 const map:any={title:'title',description:'description',dueDate:'due_date',status:'status'},sets:string[]=[],vals:any[]=[];
 for(const [key,col] of Object.entries(map)){if(b[key]!==undefined){sets.push(col+'=?');vals.push(b[key]||null);}}
 if(!sets.length)return c.json({error:'No milestone changes supplied.'},400);
 if(b.status==='completed')sets.push('completed_at=CURRENT_TIMESTAMP');else if(b.status)sets.push('completed_at=NULL');
 sets.push('updated_at=CURRENT_TIMESTAMP');vals.push(id,pid,u.id);await c.env.DB.prepare('UPDATE project_milestones SET '+sets.join(',')+' WHERE id=? AND project_id=? AND user_id=?').bind(...vals).run();return c.json({ok:true});
});
app.delete('/api/projects/:id/milestones/:milestoneId',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const r=await c.env.DB.prepare('DELETE FROM project_milestones WHERE id=? AND project_id=? AND user_id=?').bind(c.req.param('milestoneId'),c.req.param('id'),u.id).run();return r.meta.changes?c.json({ok:true}):c.json({error:'Milestone not found.'},404);});
app.post('/api/projects/:id/updates',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const pid=c.req.param('id'),p=await c.env.DB.prepare('SELECT id FROM projects WHERE id=? AND user_id=?').bind(pid,u.id).first();if(!p)return c.json({error:'Project not found.'},404);
 const b=await c.req.json<any>(),title=String(b.title||'').trim(),body=String(b.body||'').trim();if(!title&&!body)return c.json({error:'Write a project update or decision first.'},400);const id=crypto.randomUUID();
 await c.env.DB.prepare('INSERT INTO project_updates(id,user_id,project_id,title,body,update_type) VALUES(?,?,?,?,?,?)').bind(id,u.id,pid,title||'Project note',body,b.updateType||'update').run();return c.json({ok:true,id},201);
});
app.get('/api/goals',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const wid=c.req.query('workspaceId');const q=wid?'SELECT * FROM goals WHERE user_id=? AND workspace_id=? ORDER BY target_date,status':'SELECT * FROM goals WHERE user_id=? ORDER BY target_date,status';const {results}=await (wid?c.env.DB.prepare(q).bind(u.id,wid):c.env.DB.prepare(q).bind(u.id)).all();return c.json({goals:results});});
app.post('/api/goals',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const b=await c.req.json<any>(),title=String(b.title||'').trim();if(!title)return c.json({error:'Goal title is required.'},400);if(b.workspaceId&&!await ownsWorkspace(c,u.id,b.workspaceId))return c.json({error:'Invalid workspace.'},400);const id=crypto.randomUUID();
 await c.env.DB.prepare('INSERT INTO goals(id,user_id,workspace_id,title,description,status,target_date,target_value,current_value,unit) VALUES(?,?,?,?,?,?,?,?,?,?)').bind(id,u.id,b.workspaceId||null,title,b.description||null,b.status||'active',b.targetDate||null,b.targetValue===null||b.targetValue===''?null:Number(b.targetValue)||null,b.currentValue===null||b.currentValue===''?null:Number(b.currentValue)||0,b.unit||null).run();return c.json({goal:{id,title,workspace_id:b.workspaceId||null,status:b.status||'active'}},201);
});
app.patch('/api/goals/:id',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const b=await c.req.json<any>(),id=c.req.param('id'),g=await c.env.DB.prepare('SELECT id FROM goals WHERE id=? AND user_id=?').bind(id,u.id).first();if(!g)return c.json({error:'Goal not found.'},404);
 const map:any={title:'title',description:'description',status:'status',targetDate:'target_date',targetValue:'target_value',currentValue:'current_value',unit:'unit'},sets:string[]=[],vals:any[]=[];
 for(const [key,col] of Object.entries(map)){if(b[key]!==undefined){sets.push(col+'=?');vals.push(b[key]===''?null:b[key]);}}
 if(!sets.length)return c.json({error:'No goal changes supplied.'},400);sets.push('updated_at=CURRENT_TIMESTAMP');vals.push(id,u.id);await c.env.DB.prepare('UPDATE goals SET '+sets.join(',')+' WHERE id=? AND user_id=?').bind(...vals).run();return c.json({ok:true});
});
app.delete('/api/goals/:id',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const r=await c.env.DB.prepare('DELETE FROM goals WHERE id=? AND user_id=?').bind(c.req.param('id'),u.id).run();return r.meta.changes?c.json({ok:true}):c.json({error:'Goal not found.'},404);});



/* Annual planning, quarterly goals and evidence-based reviews */
app.get('/api/year-planner',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);
 const year=Math.max(2000,Math.min(2100,Number(c.req.query('year'))||Number(new Date().toLocaleDateString('en-CA',{timeZone:'Africa/Lagos'}).slice(0,4))));
 const [plan,goals,workspaces,reviews]=await Promise.all([
  c.env.DB.prepare('SELECT * FROM year_plans WHERE user_id=? AND year=?').bind(u.id,year).first(),
  c.env.DB.prepare('SELECT * FROM goals WHERE user_id=? AND (plan_year=? OR (plan_year IS NULL AND target_date>=? AND target_date<=?)) ORDER BY plan_quarter,target_date,title').bind(u.id,year,year+'-01-01',year+'-12-31').all(),
  c.env.DB.prepare("SELECT w.id,w.name,w.color,COUNT(t.id) AS planned,SUM(CASE WHEN t.status='completed' THEN 1 ELSE 0 END) AS completed,SUM(CASE WHEN t.status NOT IN ('completed','cancelled') AND t.planned_date<? THEN 1 ELSE 0 END) AS overdue FROM workspaces w LEFT JOIN tasks t ON t.workspace_id=w.id AND t.user_id=w.user_id WHERE w.user_id=? GROUP BY w.id,w.name,w.color ORDER BY w.name").bind(year+'-01-01',u.id).all(),
  c.env.DB.prepare('SELECT * FROM planning_reviews WHERE user_id=? AND year=? ORDER BY period_end DESC LIMIT 30').bind(u.id,year).all()
 ]);
 return c.json({year,plan:plan||null,goals:goals.results||[],areas:workspaces.results||[],reviews:reviews.results||[]});
});
app.post('/api/year-planner',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);
 const b=await c.req.json<any>(),year=Number(b.year),vision=String(b.vision||'').slice(0,12000),theme=String(b.annualTheme||'').slice(0,240),areas=Array.isArray(b.focusAreas)?b.focusAreas.slice(0,20):[];
 if(!Number.isInteger(year)||year<2000||year>2100)return c.json({error:'Enter a valid planning year.'},400);
 await c.env.DB.prepare("INSERT INTO year_plans(id,user_id,year,vision,annual_theme,focus_areas) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,year) DO UPDATE SET vision=excluded.vision,annual_theme=excluded.annual_theme,focus_areas=excluded.focus_areas,updated_at=CURRENT_TIMESTAMP").bind(crypto.randomUUID(),u.id,year,vision,theme,JSON.stringify(areas)).run();
 const plan=await c.env.DB.prepare('SELECT * FROM year_plans WHERE user_id=? AND year=?').bind(u.id,year).first();
 return c.json({ok:true,plan});
});
app.post('/api/year-planner/goals',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);
 const b=await c.req.json<any>(),title=String(b.title||'').trim(),year=Number(b.year),quarter=['Q1','Q2','Q3','Q4'].includes(b.quarter)?b.quarter:null;
 if(!title||title.length>240)return c.json({error:'Add a clear goal title.'},400);
 if(!Number.isInteger(year)||year<2000||year>2100)return c.json({error:'Choose a valid year.'},400);
 if(b.workspaceId&&!await ownsWorkspace(c,u.id,b.workspaceId))return c.json({error:'Invalid life area.'},400);
 const id=crypto.randomUUID();
 await c.env.DB.prepare('INSERT INTO goals(id,user_id,workspace_id,title,description,status,target_date,target_value,current_value,unit,plan_year,plan_quarter,life_area,success_measure,review_cadence) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').bind(id,u.id,b.workspaceId||null,title,String(b.description||''), 'active',b.targetDate||null,b.targetValue===''||b.targetValue==null?null:Number(b.targetValue),b.currentValue===''||b.currentValue==null?0:Number(b.currentValue),String(b.unit||''),year,quarter,String(b.lifeArea||''),String(b.successMeasure||''),['daily','weekly','monthly','quarterly'].includes(b.reviewCadence)?b.reviewCadence:'weekly').run();
 return c.json({ok:true,id},201);
});
app.post('/api/year-planner/reviews',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);
 const b=await c.req.json<any>(),year=Number(b.year),type=['weekly','monthly','quarterly','annual'].includes(b.reviewType)?b.reviewType:'weekly',start=String(b.periodStart||''),end=String(b.periodEnd||'');
 if(!Number.isInteger(year)||!/^\d{4}-\d{2}-\d{2}$/.test(start)||!/^\d{4}-\d{2}-\d{2}$/.test(end)||start>end)return c.json({error:'Choose a valid review period.'},400);
 const [tasks,routines,goals,areas]=await Promise.all([
  c.env.DB.prepare("SELECT status,priority,workspace_id,planned_date,title FROM tasks WHERE user_id=? AND planned_date>=? AND planned_date<=?").bind(u.id,start,end).all(),
  c.env.DB.prepare("SELECT status,log_date,routine_id FROM routine_logs WHERE user_id=? AND log_date>=? AND log_date<=?").bind(u.id,start,end).all(),
  c.env.DB.prepare("SELECT title,status,plan_quarter,life_area,target_date,target_value,current_value,unit FROM goals WHERE user_id=? AND (plan_year=? OR (target_date>=? AND target_date<=?))").bind(u.id,year,year+'-01-01',year+'-12-31').all(),
  c.env.DB.prepare("SELECT id,name FROM workspaces WHERE user_id=?").bind(u.id).all()
 ]);
 const all=tasks.results||[],done=all.filter((x:any)=>x.status==='completed').length,open=all.filter((x:any)=>!['completed','cancelled'].includes(x.status)).length,late=all.filter((x:any)=>!['completed','cancelled'].includes(x.status)&&x.planned_date<end).length;
 const logs=routines.results||[],completedLogs=logs.filter((x:any)=>x.status==='completed').length;
 const areaRows=(areas.results||[]).map((w:any)=>{const xs=all.filter((t:any)=>t.workspace_id===w.id),n=xs.length,d=xs.filter((t:any)=>t.status==='completed').length;return {name:w.name,planned:n,completed:d,completionRate:n?Math.round(d/n*100):0,open:xs.filter((t:any)=>!['completed','cancelled'].includes(t.status)).length};}).filter((x:any)=>x.planned>0).sort((a:any,b:any)=>a.completionRate-b.completionRate);
 const metrics={tasksPlanned:all.length,tasksCompleted:done,tasksOpen:open,overdueAtPeriodEnd:late,taskCompletionRate:all.length?Math.round(done/all.length*100):0,routineCheckins:logs.length,routinesCompleted:completedLogs,routineCompletionRate:logs.length?Math.round(completedLogs/logs.length*100):0,areas:areaRows,goals:(goals.results||[]).map((g:any)=>({title:g.title,status:g.status,quarter:g.plan_quarter,lifeArea:g.life_area,targetDate:g.target_date,targetValue:g.target_value,currentValue:g.current_value,unit:g.unit}))};
 const id=crypto.randomUUID(),reflection=String(b.reflection||'').slice(0,12000);
 await c.env.DB.prepare('INSERT INTO planning_reviews(id,user_id,year,review_type,period_start,period_end,summary,reflection,metrics_json) VALUES(?,?,?,?,?,?,?,?,?)').bind(id,u.id,year,type,start,end,'Review based on recorded task and routine activity.',reflection,JSON.stringify(metrics)).run();
 return c.json({ok:true,review:{id,year,review_type:type,period_start:start,period_end:end,summary:'Review based on recorded task and routine activity.',reflection,metrics_json:JSON.stringify(metrics)},metrics});
});
app.post('/api/year-planner/chat',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);
 if(!c.env.AI)return c.json({error:'AI review chat is unavailable right now.'},503);
 const b=await c.req.json<any>(),message=String(b.message||'').trim(),reviewId=String(b.reviewId||'');
 if(!message)return c.json({error:'Write what happened or what you want to understand.'},400);
 let review:any=null;
 if(reviewId)review=await c.env.DB.prepare('SELECT * FROM planning_reviews WHERE id=? AND user_id=?').bind(reviewId,u.id).first();
 const metrics=review?JSON.parse(String(review.metrics_json||'{}')):b.metrics||{};
 const prior=review?await c.env.DB.prepare('SELECT role,content FROM planning_review_messages WHERE review_id=? AND user_id=? ORDER BY created_at DESC LIMIT 12').bind(reviewId,u.id).all():{results:[]};
 const userId=crypto.randomUUID();
 if(reviewId)await c.env.DB.prepare('INSERT INTO planning_review_messages(id,user_id,review_id,role,content) VALUES(?,?,?,?,?)').bind(userId,u.id,reviewId,'user',message).run();
 try{
  const system='You are the reflective planning coach inside Personal OS. Help the user understand their actual week or day without blame. Use the attached task and routine evidence as incomplete signals, not proof of how the person felt. Ask one focused question when context is missing. Help identify causes such as unrealistic workload, poor time estimates, interruptions, energy, unclear next actions, fixed commitments or competing priorities. Offer specific adjustments to time blocks, workload, routines and goal sequencing. Do not invent events, diagnose the user, or claim that a task was done unless the records show it. Return JSON only: {"reply":"clear conversational response","suggestions":[{"title":"specific proposed adjustment","reason":"why it may help","area":"life area or schedule","kind":"schedule|workload|routine|goal|reflection"}]}. Suggestions are drafts only. Never say you changed the user's plan.';
  const history=(prior.results||[]).reverse().map((x:any)=>({role:x.role,content:x.content}));
  const result:any=await c.env.AI.run('@cf/zai-org/glm-4.7-flash',{messages:[{role:'system',content:system},{role:'user',content:JSON.stringify({reviewMetrics:metrics,period:review?{start:review.period_start,end:review.period_end,type:review.review_type}:null})},...history,{role:'user',content:message}],temperature:0.3,max_tokens:1800,response_format:{type:'json_object'},chat_template_kwargs:{enable_thinking:false,clear_thinking:true}});
  const parsed=parseAIJson(result),reply=String(parsed.reply||'I can help you review this. Tell me a little more about what interrupted your plan.').slice(0,5000),suggestions=Array.isArray(parsed.suggestions)?parsed.suggestions.slice(0,8):[];
  if(reviewId)await c.env.DB.prepare('INSERT INTO planning_review_messages(id,user_id,review_id,role,content) VALUES(?,?,?,?,?)').bind(crypto.randomUUID(),u.id,reviewId,'assistant',reply).run();
  return c.json({reply,suggestions});
 }catch(e:any){if(reviewId)await c.env.DB.prepare('INSERT INTO planning_review_messages(id,user_id,review_id,role,content) VALUES(?,?,?,?,?)').bind(crypto.randomUUID(),u.id,reviewId,'assistant','I could not complete that reflection just now. Please try again.').run();return c.json({error:'The planning chat could not complete its response. '+String(e?.message||'Please try again.')},503);}
});
app.get('/api/year-planner/reviews/:id/messages',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);
 const review=await c.env.DB.prepare('SELECT id FROM planning_reviews WHERE id=? AND user_id=?').bind(c.req.param('id'),u.id).first();
 if(!review)return c.json({error:'Review not found.'},404);
 const {results}=await c.env.DB.prepare('SELECT id,role,content,created_at FROM planning_review_messages WHERE review_id=? AND user_id=? ORDER BY created_at').bind(c.req.param('id'),u.id).all();
 return c.json({messages:results||[]});
});

// Full task system. Recurrence metadata is stored on the series template; occurrences remain separate records.
app.get('/api/tasks',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const wid=c.req.query('workspaceId');const q=wid?'SELECT * FROM tasks WHERE user_id=? AND workspace_id=? ORDER BY CASE WHEN planned_date IS NULL THEN 1 ELSE 0 END,planned_date,start_time,created_at DESC':'SELECT * FROM tasks WHERE user_id=? ORDER BY CASE WHEN planned_date IS NULL THEN 1 ELSE 0 END,planned_date,start_time,created_at DESC';
 const {results}=await (wid?c.env.DB.prepare(q).bind(u.id,wid):c.env.DB.prepare(q).bind(u.id)).all();return c.json({tasks:results});
});
app.post('/api/tasks',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const b=await c.req.json<any>();const title=String(b.title||'').trim();if(!title||title.length>240)return c.json({error:'Enter a task title under 240 characters.'},400);
 if(b.workspaceId&&!await ownsWorkspace(c,u.id,b.workspaceId))return c.json({error:'Invalid workspace.'},400);
 const id=crypto.randomUUID();const vals=[id,u.id,b.workspaceId||null,title,b.details||null,b.status||'not_started',priorities.includes(b.priority)?b.priority:'medium',b.plannedDate||null,b.hardDeadline||null,b.categoryId||null,b.projectId||null,b.startTime||null,b.endTime||null,b.durationMinutes||null,b.recurrenceFrequency||null,Math.max(1,Number(b.recurrenceInterval)||1),JSON.stringify(b.recurrenceDays||[]),b.recurrenceEnd||null,b.reminderMinutes??null,b.notes||null,b.occurrenceDate||null,b.templateId||null];
 await c.env.DB.prepare('INSERT INTO tasks(id,user_id,workspace_id,title,details,status,priority,planned_date,hard_deadline,category_id,project_id,start_time,end_time,duration_minutes,recurrence_frequency,recurrence_interval,recurrence_days,recurrence_end,reminder_minutes,notes,occurrence_date,template_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').bind(...vals).run();
 await c.env.DB.prepare('INSERT INTO task_history(id,user_id,task_id,action,new_value) VALUES(?,?,?,?,?)').bind(crypto.randomUUID(),u.id,id,'created',title).run();
 return c.json({task:{id,title,status:b.status||'not_started'}},201);
});
app.patch('/api/tasks/:id',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const id=c.req.param('id');const old=await c.env.DB.prepare('SELECT * FROM tasks WHERE id=? AND user_id=?').bind(id,u.id).first<any>();if(!old)return c.json({error:'Task not found.'},404);
 const b=await c.req.json<any>();const map:{[k:string]:string}={title:'title',details:'details',status:'status',priority:'priority',plannedDate:'planned_date',hardDeadline:'hard_deadline',categoryId:'category_id',projectId:'project_id',startTime:'start_time',endTime:'end_time',durationMinutes:'duration_minutes',recurrenceFrequency:'recurrence_frequency',recurrenceInterval:'recurrence_interval',recurrenceDays:'recurrence_days',recurrenceEnd:'recurrence_end',reminderMinutes:'reminder_minutes',notes:'notes'};
 const sets:string[]=[];const vals:unknown[]=[];
 for(const [key,col] of Object.entries(map)){if(b[key]!==undefined){let value=b[key];if(key==='status'&&!statuses.includes(value))continue;if(key==='priority'&&!priorities.includes(value))continue;if(key==='recurrenceDays')value=JSON.stringify(value||[]);sets.push(col+'=?');vals.push(value);}}
 if(!sets.length)return c.json({error:'No valid changes supplied.'},400);
 for(const key of ['plannedDate','status'])if(b[key]!==undefined){const col=key==='plannedDate'?'planned_date':'status';const before=old[col]??null;const after=b[key]??null;if(before!==after)await c.env.DB.prepare('INSERT INTO task_history(id,user_id,task_id,action,old_value,new_value,reason) VALUES(?,?,?,?,?,?,?)').bind(crypto.randomUUID(),u.id,id,key==='plannedDate'?'rescheduled':'status_changed',String(before??''),String(after??''),key==='plannedDate'?(String(b.reason||'').trim()||null):null).run();}
 if(b.status==='completed')sets.push("completed_at=CURRENT_TIMESTAMP");else if(b.status&&b.status!=='completed')sets.push('completed_at=NULL');
 sets.push('updated_at=CURRENT_TIMESTAMP');vals.push(id,u.id);await c.env.DB.prepare(`UPDATE tasks SET ${sets.join(',')} WHERE id=? AND user_id=?`).bind(...vals).run();
 if (b.status === 'completed' && old.status !== 'completed' && old.recurrence_frequency) {
   const rootId = String(old.template_id || old.id);
   const root = await c.env.DB.prepare('SELECT * FROM tasks WHERE id=? AND user_id=?').bind(rootId,u.id).first<any>();
   if (root) {
     const nextDate = nextOccurrence({...root, planned_date: old.planned_date || root.planned_date});
     if (nextDate) {
       const exists = await c.env.DB.prepare('SELECT id FROM tasks WHERE user_id=? AND template_id=? AND planned_date=?').bind(u.id,rootId,nextDate).first();
       if (!exists) await c.env.DB.prepare('INSERT INTO tasks(id,user_id,workspace_id,title,details,status,priority,planned_date,hard_deadline,category_id,project_id,start_time,end_time,duration_minutes,recurrence_frequency,recurrence_interval,recurrence_days,recurrence_end,reminder_minutes,notes,occurrence_date,template_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
         .bind(crypto.randomUUID(),u.id,root.workspace_id,root.title,root.details,'not_started',root.priority,nextDate,root.hard_deadline,root.category_id,root.project_id,root.start_time,root.end_time,root.duration_minutes,root.recurrence_frequency,root.recurrence_interval,root.recurrence_days,root.recurrence_end,root.reminder_minutes,root.notes,nextDate,rootId).run();
     }
   }
 }
 return c.json({ok:true});
});
app.delete('/api/tasks/:id',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);await c.env.DB.prepare('DELETE FROM tasks WHERE id=? AND user_id=?').bind(c.req.param('id'),u.id).run();return c.json({ok:true});});
app.get('/api/tasks/:id/subtasks',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const {results}=await c.env.DB.prepare('SELECT * FROM task_subtasks WHERE user_id=? AND task_id=? ORDER BY sort_order,created_at').bind(u.id,c.req.param('id')).all();return c.json({subtasks:results});});
app.post('/api/tasks/:id/subtasks',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const tid=c.req.param('id');if(!await c.env.DB.prepare('SELECT id FROM tasks WHERE id=? AND user_id=?').bind(tid,u.id).first())return c.json({error:'Task not found'},404);const b=await c.req.json<any>();const title=String(b.title||'').trim();if(!title)return c.json({error:'Subtask title required'},400);const id=crypto.randomUUID();await c.env.DB.prepare('INSERT INTO task_subtasks(id,user_id,task_id,title,planned_date,duration_minutes,sort_order) VALUES(?,?,?,?,?,?,?)').bind(id,u.id,tid,title,b.plannedDate||null,b.durationMinutes||null,Number(b.sortOrder)||0).run();return c.json({subtask:{id,title,status:'not_started'}},201);});
app.patch('/api/subtasks/:id',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const b=await c.req.json<any>();const sets:string[]=[];const vals:unknown[]=[];if(b.title!==undefined){sets.push('title=?');vals.push(String(b.title));}if(b.status!==undefined&&statuses.includes(b.status)){sets.push('status=?');vals.push(b.status);}if(b.plannedDate!==undefined){sets.push('planned_date=?');vals.push(b.plannedDate);}if(!sets.length)return c.json({error:'No changes'},400);sets.push('updated_at=CURRENT_TIMESTAMP');vals.push(c.req.param('id'),u.id);await c.env.DB.prepare(`UPDATE task_subtasks SET ${sets.join(',')} WHERE id=? AND user_id=?`).bind(...vals).run();return c.json({ok:true});});
app.delete('/api/subtasks/:id',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);await c.env.DB.prepare('DELETE FROM task_subtasks WHERE id=? AND user_id=?').bind(c.req.param('id'),u.id).run();return c.json({ok:true});});


app.get('/api/tasks/:id/history',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const {results}=await c.env.DB.prepare('SELECT * FROM task_history WHERE user_id=? AND task_id=? ORDER BY created_at DESC').bind(u.id,c.req.param('id')).all();return c.json({history:results});});
app.get('/api/tasks/:id/dependencies',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const {results}=await c.env.DB.prepare('SELECT d.id,d.depends_on_task_id,t.title,t.status FROM task_dependencies d JOIN tasks t ON t.id=d.depends_on_task_id WHERE d.user_id=? AND d.task_id=?').bind(u.id,c.req.param('id')).all();return c.json({dependencies:results});});
app.post('/api/tasks/:id/dependencies',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const b=await c.req.json<any>();const taskId=c.req.param('id'),dependsOnTaskId=String(b.dependsOnTaskId||'');if(!dependsOnTaskId)return c.json({error:'Choose a task this task depends on.'},400);if(taskId===dependsOnTaskId)return c.json({error:'A task cannot depend on itself.'},400);const a=await c.env.DB.prepare('SELECT id FROM tasks WHERE id=? AND user_id=?').bind(taskId,u.id).first();const d=await c.env.DB.prepare('SELECT id FROM tasks WHERE id=? AND user_id=?').bind(dependsOnTaskId,u.id).first();if(!a||!d)return c.json({error:'Both tasks must belong to your account.'},400);const cycle=await c.env.DB.prepare('WITH RECURSIVE chain(id) AS (SELECT depends_on_task_id FROM task_dependencies WHERE task_id=? AND user_id=? UNION SELECT d.depends_on_task_id FROM task_dependencies d JOIN chain c ON d.task_id=c.id WHERE d.user_id=?) SELECT 1 AS found FROM chain WHERE id=? LIMIT 1').bind(dependsOnTaskId,u.id,u.id,taskId).first();if(cycle)return c.json({error:'This dependency would create a cycle. Review the existing task order.'},400);await c.env.DB.prepare('INSERT OR IGNORE INTO task_dependencies(id,user_id,task_id,depends_on_task_id) VALUES(?,?,?,?)').bind(crypto.randomUUID(),u.id,taskId,dependsOnTaskId).run();return c.json({ok:true},201);});
app.delete('/api/dependencies/:id',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);await c.env.DB.prepare('DELETE FROM task_dependencies WHERE id=? AND user_id=?').bind(c.req.param('id'),u.id).run();return c.json({ok:true});});

// Routines and check-in history
app.get('/api/routines',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const wid=c.req.query('workspaceId');const q=wid?'SELECT * FROM routines WHERE user_id=? AND workspace_id=? ORDER BY active DESC,title':'SELECT * FROM routines WHERE user_id=? ORDER BY active DESC,title';const {results}=await (wid?c.env.DB.prepare(q).bind(u.id,wid):c.env.DB.prepare(q).bind(u.id)).all();return c.json({routines:results});});
app.post('/api/routines',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const b=await c.req.json<any>();const title=String(b.title||'').trim();if(!title)return c.json({error:'Routine name is required.'},400);if(b.workspaceId&&!await ownsWorkspace(c,u.id,b.workspaceId))return c.json({error:'Invalid workspace.'},400);const id=crypto.randomUUID();await c.env.DB.prepare('INSERT INTO routines(id,user_id,workspace_id,category_id,title,description,frequency,interval_value,weekdays,start_date,end_date,scheduled_time,duration_minutes,reminder_minutes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').bind(id,u.id,b.workspaceId||null,b.categoryId||null,title,b.description||null,b.frequency||'daily',Math.max(1,Number(b.intervalValue)||1),b.frequency==='monthly'?JSON.stringify({monthlyRule:b.monthlyRule||'date'}):JSON.stringify(b.weekdays||[]),b.startDate||new Date().toLocaleDateString('en-CA',{timeZone:'Africa/Lagos'}),b.endDate||null,b.scheduledTime||null,b.durationMinutes||null,b.reminderMinutes??null).run();return c.json({routine:{id,title}},201);});
app.patch('/api/routines/:id',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const b=await c.req.json<any>();const map:{[k:string]:string}={title:'title',description:'description',frequency:'frequency',intervalValue:'interval_value',weekdays:'weekdays',startDate:'start_date',scheduledTime:'scheduled_time',durationMinutes:'duration_minutes',reminderMinutes:'reminder_minutes',active:'active',endDate:'end_date'};const sets:string[]=[];const vals:unknown[]=[];for(const [k,col] of Object.entries(map)){if(k==='weekdays'&&b.monthlyRule!==undefined)continue;if(b[k]!==undefined){sets.push(col+'=?');vals.push(k==='weekdays'?JSON.stringify(b[k]):k==='active'?(b[k]?1:0):b[k]);}}if(b.monthlyRule!==undefined){sets.push('weekdays=?');vals.push(JSON.stringify({monthlyRule:b.monthlyRule}));}if(!sets.length)return c.json({error:'No changes'},400);sets.push('updated_at=CURRENT_TIMESTAMP');vals.push(c.req.param('id'),u.id);await c.env.DB.prepare(`UPDATE routines SET ${sets.join(',')} WHERE id=? AND user_id=?`).bind(...vals).run();return c.json({ok:true});});
app.delete('/api/routines/:id',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const id=c.req.param('id');const routine=await c.env.DB.prepare('SELECT id FROM routines WHERE id=? AND user_id=?').bind(id,u.id).first();if(!routine)return c.json({error:'Routine not found.'},404);await c.env.DB.prepare('DELETE FROM routine_logs WHERE routine_id=? AND user_id=?').bind(id,u.id).run();await c.env.DB.prepare('DELETE FROM routines WHERE id=? AND user_id=?').bind(id,u.id).run();return c.json({ok:true});});
app.post('/api/routines/:id/check-in',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const b=await c.req.json<any>();const date=b.date||new Date().toLocaleDateString('en-CA',{timeZone:'Africa/Lagos'});const status=b.status||'completed';if(!['completed','partial','missed','skipped'].includes(status))return c.json({error:'Invalid check-in status'},400);await c.env.DB.prepare('INSERT INTO routine_logs(id,user_id,routine_id,log_date,status,note,completed_at) SELECT ?,?,?,?, ?,?,CASE WHEN ?="completed" THEN CURRENT_TIMESTAMP ELSE NULL END WHERE EXISTS(SELECT 1 FROM routines WHERE id=? AND user_id=?) ON CONFLICT(routine_id,log_date) DO UPDATE SET status=excluded.status,note=excluded.note,completed_at=excluded.completed_at').bind(crypto.randomUUID(),u.id,c.req.param('id'),date,status,b.note||null,status,c.req.param('id'),u.id).run();return c.json({ok:true,date,status});});
app.get('/api/routine-logs',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const from=c.req.query('from')||'0000-01-01';const to=c.req.query('to')||'9999-12-31';const {results}=await c.env.DB.prepare('SELECT * FROM routine_logs WHERE user_id=? AND log_date BETWEEN ? AND ? ORDER BY log_date DESC').bind(u.id,from,to).all();return c.json({logs:results});});

// Notification preferences are saved now. Delivery providers and scheduled dispatch are a separate integration stage.
app.get('/api/notification-preferences',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);let row=await c.env.DB.prepare('SELECT * FROM notification_preferences WHERE user_id=?').bind(u.id).first();if(!row){await c.env.DB.prepare('INSERT INTO notification_preferences(user_id) VALUES(?)').bind(u.id).run();row=await c.env.DB.prepare('SELECT * FROM notification_preferences WHERE user_id=?').bind(u.id).first();}return c.json({preferences:row});});
app.put('/api/notification-preferences',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const b=await c.req.json<any>();const fields:{[k:string]:string}={timezone:'timezone',dailyScheduleTime:'daily_schedule_time',pushEnabled:'push_enabled',emailEnabled:'email_enabled',whatsappEnabled:'whatsapp_enabled',dailyScheduleEnabled:'daily_schedule_enabled',quietHoursEnabled:'quiet_hours_enabled',quietStart:'quiet_start',quietEnd:'quiet_end',defaultReminderMinutes:'default_reminder_minutes'};const sets:string[]=[];const vals:unknown[]=[];for(const [k,col] of Object.entries(fields)){if(b[k]!==undefined){sets.push(col+'=?');vals.push(typeof b[k]==='boolean'?(b[k]?1:0):b[k]);}}if(!sets.length)return c.json({error:'No changes'},400);sets.push('updated_at=CURRENT_TIMESTAMP');vals.push(u.id);await c.env.DB.prepare(`INSERT INTO notification_preferences(user_id) VALUES(?) ON CONFLICT(user_id) DO NOTHING`).bind(u.id).run();await c.env.DB.prepare(`UPDATE notification_preferences SET ${sets.join(',')} WHERE user_id=?`).bind(...vals).run();return c.json({ok:true});});

app.post('/api/daylogs',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);
 const b=await c.req.json<any>(),entry=String(b.body||'').trim();
 if(!entry)return c.json({error:'Write or dictate what happened today.'},400);
 const [taskRows,routineRows,workspaceRows,contextRows,completionRows,routineHistoryRows]=await Promise.all([
  c.env.DB.prepare("SELECT id,title,details,status,planned_date,hard_deadline,workspace_id FROM tasks WHERE user_id=? ORDER BY CASE WHEN status IN ('completed','cancelled') THEN 1 ELSE 0 END,planned_date LIMIT 160").bind(u.id).all(),
  c.env.DB.prepare("SELECT id,title,description,frequency,weekdays,scheduled_time,workspace_id FROM routines WHERE user_id=? AND active=1 LIMIT 40").bind(u.id).all(),
  c.env.DB.prepare("SELECT id,name,description FROM workspaces WHERE user_id=? ORDER BY name").bind(u.id).all(),
  c.env.DB.prepare("SELECT title,body,workspace_id FROM context_entries WHERE user_id=? ORDER BY updated_at DESC LIMIT 30").bind(u.id).all(),
  c.env.DB.prepare("SELECT strftime('%w',created_at) AS weekday,COUNT(*) AS total FROM task_history WHERE user_id=? AND action='status_changed' AND new_value='completed' AND created_at>=datetime('now','-90 days') GROUP BY strftime('%w',created_at)").bind(u.id).all(),
  c.env.DB.prepare("SELECT strftime('%w',log_date) AS weekday,COUNT(*) AS total FROM routine_logs WHERE user_id=? AND status='completed' AND log_date>=date('now','-90 days') GROUP BY strftime('%w',log_date)").bind(u.id).all()
 ]);
 let suggestions:any[]=[],analysisMode='rules',analysisSummary='Basic review created. AI analysis was not available.';
 if(c.env.AI){
  try{
   const observedWorkPatterns={windowDays:90,completedTasksByWeekday:completionRows.results||[],completedRoutinesByWeekday:routineHistoryRows.results||[]};
   const prompt=JSON.stringify({daylog:entry,existingTasks:taskRows.results||[],activeRoutines:routineRows.results||[],workspaces:workspaceRows.results||[],savedContext:(contextRows.results||[]).map((x:any)=>({title:x.title,body:String(x.body||'').slice(0,700),workspaceId:x.workspace_id})),observedWorkPatterns});
   const result:any=await c.env.AI.run('@cf/zai-org/glm-4.7-flash',{messages:[
    {role:'system',content:[
     'You analyse a personal daily log and propose precise changes to a task system.',
     'Read the whole entry and match statements to existing tasks by meaning, not just identical wording.',
     'Return only JSON with shape {"summary":"...","suggestions":[{"action":"update_task|create_task|context_note","text":"editable concise description","title":"task title when creating","matchedTaskId":"existing task id only when clearly matched","status":"completed|in_progress|halfway|waiting|not_started","plannedDate":"YYYY-MM-DD or null","hardDeadline":"YYYY-MM-DD or null","workspaceId":"one of the supplied workspace ids or null","reason":"why this change is proposed","sourceEvidence":"short exact phrase from the log","confidence":"high|medium|low"}]}.',
     'Use update_task for progress, completion, blockers or schedule changes to an existing task. Use create_task only for a genuinely new actionable commitment. Use context_note for durable information that does not belong in a task.',
     'Never mark a task completed unless the user clearly says it is done. Words like started, tried, working on or partly finished mean in_progress or halfway. If rain, illness, missing materials or another obstacle prevents work, use waiting and propose a new date only if the user gives one. Never invent dates, deadlines, times or status.',
     'If the match is uncertain, do not attach a task ID. Ask a question in the summary or omit the suggestion. Do not create a duplicate for an existing task.',
     'Keep the number of suggestions small and useful, maximum 15. Do not return a transcript or split every sentence into an action.',
     'Use observedWorkPatterns only as light evidence when suggesting flexible follow-up timing. Weekday values use Sunday=0 through Saturday=6. Do not override explicit dates or infer sensitive personal traits. Sparse history is inconclusive.'
    ].join(' ')},
    {role:'user',content:prompt}
   ],temperature:0.1,max_tokens:3500,response_format:{type:'json_object'},chat_template_kwargs:{enable_thinking:false,clear_thinking:true}});
   const parsed=parseAIJson(result),validIds=new Set((taskRows.results||[]).map((x:any)=>x.id)),validWorkspaceIds=new Set((workspaceRows.results||[]).map((x:any)=>x.id));
   suggestions=(Array.isArray(parsed.suggestions)?parsed.suggestions:[]).slice(0,15).map((x:any)=>{
    const action=['update_task','create_task','context_note'].includes(x.action)?x.action:'context_note';
    const matchedTaskId=validIds.has(x.matchedTaskId)?x.matchedTaskId:null;
    const statusMap:any={completed:'completed',in_progress:'in_progress',halfway:'halfway',waiting:'waiting',not_started:'not_started'};
    const date=(v:any)=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)?v:null;
    const ws=matchedTaskId?(taskRows.results||[]).find((t:any)=>t.id===matchedTaskId)?.workspace_id||null:(validWorkspaceIds.has(x.workspaceId)?x.workspaceId:null);
    return {id:crypto.randomUUID(),action,text:String(x.text||x.title||'').slice(0,500),title:String(x.title||'').slice(0,180),matchedTaskId:action==='update_task'?matchedTaskId:null,status:statusMap[x.status]||null,plannedDate:date(x.plannedDate),hardDeadline:date(x.hardDeadline),workspaceId:ws,reason:String(x.reason||'').slice(0,400),sourceEvidence:String(x.sourceEvidence||'').slice(0,300),confidence:['high','medium','low'].includes(x.confidence)?x.confidence:'medium',approved:false};
   }).filter((x:any)=>x.text.length>0&&(x.action!=='update_task'||(!!x.matchedTaskId&&!!(x.status||x.plannedDate||x.hardDeadline)))&&(x.action!=='create_task'||x.title.length>=3));
   if(suggestions.length){analysisMode='ai';analysisSummary=String(parsed.summary||'Your log has been compared with existing tasks and routines.');}
  }catch{suggestions=[];}
 }
 if(!suggestions.length){
  suggestions=entry.split(/[.!?\\n]+/).map((line:string)=>line.trim()).filter(Boolean).slice(0,12).map((line:string)=>({id:crypto.randomUUID(),action:'context_note',text:line,reason:'Saved as a reviewable note because structured task matching was unavailable.',sourceEvidence:line,confidence:'low',approved:true}));
 }
 const id=crypto.randomUUID();
 await c.env.DB.prepare('INSERT INTO daylogs(id,user_id,body,suggestions_json) VALUES(?,?,?,?)').bind(id,u.id,entry,JSON.stringify(suggestions)).run();
 return c.json({id,suggestions,analysisMode,analysisSummary,message:'Review each proposed change. Nothing is applied until you implement it.'},201);
});
app.post('/api/daylogs/:id/implement',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);
 const id=c.req.param('id'),log=await c.env.DB.prepare('SELECT * FROM daylogs WHERE id=? AND user_id=?').bind(id,u.id).first<any>();
 if(!log)return c.json({error:'DayLog entry not found.'},404);
 const b=await c.req.json<any>(),items=Array.isArray(b.suggestions)?b.suggestions.filter((x:any)=>x&&x.approved):[];
 if(!items.length)return c.json({error:'Select at least one suggestion to implement.'},400);
 const tasks=await c.env.DB.prepare('SELECT id FROM tasks WHERE user_id=?').bind(u.id).all(),validIds=new Set((tasks.results||[]).map((x:any)=>x.id));
 let updated=0,created=0,notes=0,skipped=0;
 for(const item of items){
  if(item.action==='update_task'){
   if(!validIds.has(item.matchedTaskId)){skipped++;continue;}
   const old=await c.env.DB.prepare('SELECT * FROM tasks WHERE id=? AND user_id=?').bind(item.matchedTaskId,u.id).first<any>();if(!old){skipped++;continue;}
   const sets:string[]=[],vals:unknown[]=[];
   const allowed=['not_started','in_progress','halfway','waiting','completed'];
   if(allowed.includes(item.status)&&item.status!==old.status){sets.push('status=?');vals.push(item.status);await c.env.DB.prepare('INSERT INTO task_history(id,user_id,task_id,action,old_value,new_value,reason) VALUES(?,?,?,?,?,?,?)').bind(crypto.randomUUID(),u.id,old.id,'status_changed',old.status,item.status,'Updated from approved DayLog');}
   if(item.plannedDate&&/^\d{4}-\d{2}-\d{2}$/.test(item.plannedDate)&&item.plannedDate!==old.planned_date){sets.push('planned_date=?');vals.push(item.plannedDate);await c.env.DB.prepare('INSERT INTO task_history(id,user_id,task_id,action,old_value,new_value,reason) VALUES(?,?,?,?,?,?,?)').bind(crypto.randomUUID(),u.id,old.id,'rescheduled',old.planned_date||'',item.plannedDate,'Updated from approved DayLog');}
   if(item.hardDeadline&&/^\d{4}-\d{2}-\d{2}$/.test(item.hardDeadline)&&item.hardDeadline!==old.hard_deadline){sets.push('hard_deadline=?');vals.push(item.hardDeadline);}
   if(sets.length){if(item.status==='completed')sets.push('completed_at=CURRENT_TIMESTAMP');else if(item.status)sets.push('completed_at=NULL');sets.push('updated_at=CURRENT_TIMESTAMP');vals.push(old.id,u.id);await c.env.DB.prepare('UPDATE tasks SET '+sets.join(',')+' WHERE id=? AND user_id=?').bind(...vals).run();updated++;}else skipped++;
  }else if(item.action==='create_task'){
   const title=String(item.title||'').trim();if(title.length<3){skipped++;continue;}
   const duplicate=await c.env.DB.prepare('SELECT id FROM tasks WHERE user_id=? AND lower(title)=lower(?) LIMIT 1').bind(u.id,title).first<any>();if(duplicate){skipped++;continue;}
   const id2=crypto.randomUUID(),workspaceId=item.workspaceId&&await ownsWorkspace(c,u.id,item.workspaceId)?item.workspaceId:null;
   await c.env.DB.prepare('INSERT INTO tasks(id,user_id,workspace_id,title,details,status,priority,planned_date,hard_deadline) VALUES(?,?,?,?,?,?,?,?,?)').bind(id2,u.id,workspaceId,title,String(item.text||''),'not_started','medium',item.plannedDate||null,item.hardDeadline||null).run();
   await c.env.DB.prepare('INSERT INTO task_history(id,user_id,task_id,action,new_value,reason) VALUES(?,?,?,?,?,?)').bind(crypto.randomUUID(),u.id,id2,'created',title,'Created from approved DayLog').run();created++;
  }else if(item.action==='context_note'){
   const body=String(item.text||'').trim();if(!body){skipped++;continue;}
   const exists=await c.env.DB.prepare('SELECT id FROM context_entries WHERE user_id=? AND body=? LIMIT 1').bind(u.id,body).first<any>();if(exists){skipped++;continue;}
   await c.env.DB.prepare('INSERT INTO context_entries(id,user_id,workspace_id,title,body,entry_type) VALUES(?,?,NULL,?,?,?)').bind(crypto.randomUUID(),u.id,'DayLog context · '+new Date().toLocaleDateString('en-CA',{timeZone:'Africa/Lagos'}),body,'daylog').run();notes++;
  }else skipped++;
 }
 await c.env.DB.prepare('UPDATE daylogs SET suggestions_json=? WHERE id=? AND user_id=?').bind(JSON.stringify(items),id,u.id).run();
 return c.json({ok:true,updated,created,notes,skipped});
});



// Schedule intelligence. Weekly summary is analysed with saved context before any changes are applied.
app.post('/api/planning/proposals',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);
 const body=await c.req.json<any>().catch(()=>({})),weeklySummary=String(body.weeklySummary||'').trim().slice(0,12000);
 const [taskRows,routineRows,workspaceRows,contextRows,completionRows,routineHistoryRows,rescheduleRows]=await Promise.all([
  c.env.DB.prepare("SELECT id,title,details,status,priority,planned_date,hard_deadline,start_time,end_time,duration_minutes,workspace_id FROM tasks WHERE user_id=? AND status NOT IN ('completed','cancelled') ORDER BY CASE WHEN planned_date IS NULL THEN 1 ELSE 0 END,planned_date,start_time LIMIT 70").bind(u.id).all(),
  c.env.DB.prepare("SELECT title,description,frequency,weekdays,scheduled_time,duration_minutes,workspace_id FROM routines WHERE user_id=? AND active=1 LIMIT 40").bind(u.id).all(),
  c.env.DB.prepare("SELECT id,name,description FROM workspaces WHERE user_id=? ORDER BY name").bind(u.id).all(),
  c.env.DB.prepare("SELECT title,body,workspace_id FROM context_entries WHERE user_id=? ORDER BY updated_at DESC LIMIT 25").bind(u.id).all(),
  c.env.DB.prepare("SELECT strftime('%w',created_at) AS weekday,COUNT(*) AS total FROM task_history WHERE user_id=? AND action='status_changed' AND new_value='completed' AND created_at>=datetime('now','-90 days') GROUP BY strftime('%w',created_at)").bind(u.id).all(),
  c.env.DB.prepare("SELECT strftime('%w',log_date) AS weekday,COUNT(*) AS total FROM routine_logs WHERE user_id=? AND status='completed' AND log_date>=date('now','-90 days') GROUP BY strftime('%w',log_date)").bind(u.id).all(),
  c.env.DB.prepare("SELECT COUNT(*) AS total FROM task_history WHERE user_id=? AND action='rescheduled' AND created_at>=datetime('now','-30 days')").bind(u.id).first<any>()
 ]);
 const now=new Date(),parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Lagos',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now),part=(k:string)=>parts.find(x=>x.type===k)?.value||'',today=part('year')+'-'+part('month')+'-'+part('day');
 if(!c.env.AI)return c.json({error:'Schedule intelligence is unavailable right now. Your tasks have not changed.'},503);
 const behavior={windowDays:90,completedTasksByWeekday:completionRows.results||[],completedRoutinesByWeekday:routineHistoryRows.results||[],taskReschedulesLast30Days:Number(rescheduleRows?.total||0)};
 const prompt=JSON.stringify({today,timezone:'Africa/Lagos',planningWindowDays:7,userWeeklySummary:weeklySummary,savedLifeContext:(contextRows.results||[]).map((x:any)=>({...x,body:String(x.body||'').slice(0,650)})),existingTasks:taskRows.results||[],fixedRoutines:routineRows.results||[],workspaces:workspaceRows.results||[],observedWorkPatterns:behavior});
 let failureStage='AI request';
 try{
  const plannerSystemPrompt=[
   'You are a careful personal schedule planner. Return one valid JSON object only, with summary and suggestions. No markdown or commentary.',
   'Each suggestion action must be reschedule, create_task, or create_routine.',
   'Task suggestions include title, plannedDate YYYY-MM-DD, startTime, endTime, durationMinutes, priority, workspaceId, relatedTaskId, reason, sourceEvidence and confidence.',
   'Routine suggestions include title, description, frequency daily/weekly/monthly, weekdays as Monday=0 through Sunday=6 for weekly, monthlyRule as date or ordinal:weekday such as last:5, scheduledTime, durationMinutes, workspaceId, reason and sourceEvidence.',
   'Use the user weekly summary as the main instruction. Use saved context to understand responsibilities. Convert one-off actions into dated tasks and clearly repeated activities into routines. Never turn a one-off task into a routine.',
   'Plan seven days from today in Africa/Lagos. Respect fixed routines, scheduled tasks and hard deadlines. Do not move fixed commitments or tasks with hard deadlines unless explicitly asked. Leave realistic breaks.',
   'Do not invent dates, deadlines, owners, times, recurrence days or IDs. If details are unclear, explain what is missing in summary. Avoid duplicates. Use only supplied task and workspace IDs. Return no more than 12 useful suggestions.',
   'Use observed work patterns only as limited evidence for flexible scheduling. Weekday values use Sunday=0 through Saturday=6. Sparse data is inconclusive. Never infer personality, health or motivation.'
  ].join(' ');
  const plannerSchema={
   type:'object',
   properties:{
    summary:{type:'string'},
    suggestions:{type:'array',items:{
     type:'object',
     properties:{
      action:{type:'string',enum:['reschedule','create_task','create_routine']},
      title:{type:'string'},description:{type:'string'},
      taskId:{type:['string','null']},relatedTaskId:{type:['string','null']},
      plannedDate:{type:['string','null']},startTime:{type:['string','null']},endTime:{type:['string','null']},
      scheduledTime:{type:['string','null']},durationMinutes:{type:['integer','null']},
      frequency:{type:'string',enum:['daily','weekly','monthly']},
      weekdays:{type:'array',items:{type:'integer',minimum:0,maximum:6}},
      monthlyRule:{type:'string'},priority:{type:'string',enum:['low','medium','high','urgent']},
      workspaceId:{type:['string','null']},reason:{type:'string'},sourceEvidence:{type:'string'},
      confidence:{type:'string',enum:['high','medium','low']}
     },
     required:['action','title','description','taskId','relatedTaskId','plannedDate','startTime','endTime','scheduledTime','durationMinutes','frequency','weekdays','monthlyRule','priority','workspaceId','reason','sourceEvidence','confidence'],
     additionalProperties:false
    }}
   },
   required:['summary','suggestions'],additionalProperties:false
  };
  const aiOptions={temperature:0,max_tokens:6000,response_format:{type:'json_schema',json_schema:{name:'weekly_schedule_plan',strict:true,schema:plannerSchema}},chat_template_kwargs:{enable_thinking:false,clear_thinking:true}};
  const result:any=await c.env.AI.run('@cf/zai-org/glm-4.7-flash',{messages:[{role:'system',content:plannerSystemPrompt},{role:'user',content:prompt}],...aiOptions});
  failureStage='AI response parsing';
  let parsed:any;
  try{
   parsed=parseAIJson(result);
  }catch(firstParseError){
   // A malformed first response should not end planning. Retry once with a smaller,
   // focused payload so long saved context cannot crowd out the structured response.
   failureStage='AI response recovery';
   const compactPrompt=JSON.stringify({
    today,timezone:'Africa/Lagos',planningWindowDays:7,userWeeklySummary:weeklySummary,
    savedLifeContext:(contextRows.results||[]).slice(0,12).map((x:any)=>({title:x.title,body:String(x.body||'').slice(0,350),workspace_id:x.workspace_id})),
    existingTasks:(taskRows.results||[]).slice(0,50).map((x:any)=>({id:x.id,title:x.title,status:x.status,planned_date:x.planned_date,hard_deadline:x.hard_deadline,start_time:x.start_time,end_time:x.end_time,duration_minutes:x.duration_minutes,workspace_id:x.workspace_id,priority:x.priority})),
    fixedRoutines:(routineRows.results||[]).map((x:any)=>({title:x.title,frequency:x.frequency,weekdays:x.weekdays,scheduled_time:x.scheduled_time,duration_minutes:x.duration_minutes,workspace_id:x.workspace_id})),
    workspaces:workspaceRows.results||[],observedWorkPatterns:behavior
   });
   const retrySystemPrompt=plannerSystemPrompt+' Keep the response especially concise. Return at most 10 suggestions. Every key and string must be valid JSON. Do not insert line breaks or spaces inside words.';
   const retryResult:any=await c.env.AI.run('@cf/zai-org/glm-4.7-flash',{messages:[{role:'system',content:retrySystemPrompt},{role:'user',content:compactPrompt}],...aiOptions});
   try{parsed=parseAIJson(retryResult);}catch(secondParseError){
    throw new Error('The AI returned invalid structured data twice. First attempt: '+String((firstParseError as any)?.message||firstParseError).slice(0,220)+' Retry: '+String((secondParseError as any)?.message||secondParseError).slice(0,220));
   }
  }
  failureStage='Suggestion validation';
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||!Array.isArray(parsed.suggestions))throw new Error('The AI returned JSON, but it did not include a suggestions array.');
  const validTasks=new Set((taskRows.results||[]).map((x:any)=>x.id)),validWorkspaces=new Set((workspaceRows.results||[]).map((x:any)=>x.id));
  const suggestions=(Array.isArray(parsed.suggestions)?parsed.suggestions:[]).slice(0,35).map((x:any)=>{
   const action=['reschedule','create_routine'].includes(x.action)?x.action:'create_task';
   const date=typeof x.plannedDate==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(x.plannedDate)&&x.plannedDate>=today?x.plannedDate:null;
   const taskId=validTasks.has(x.taskId)?x.taskId:null,relatedTaskId=validTasks.has(x.relatedTaskId)?x.relatedTaskId:null;
   const workspaceId=validWorkspaces.has(x.workspaceId)?x.workspaceId:(taskId?(taskRows.results||[]).find((t:any)=>t.id===taskId)?.workspace_id||null:relatedTaskId?(taskRows.results||[]).find((t:any)=>t.id===relatedTaskId)?.workspace_id||null:null);
   return {id:crypto.randomUUID(),action,title:String(x.title||'').trim().slice(0,180),description:String(x.description||'').slice(0,500),taskId:action==='reschedule'?taskId:null,plannedDate:date,startTime:typeof x.startTime==='string'&&/^([01]\d|2[0-3]):[0-5]\d$/.test(x.startTime)?x.startTime:null,endTime:typeof x.endTime==='string'&&/^([01]\d|2[0-3]):[0-5]\d$/.test(x.endTime)?x.endTime:null,scheduledTime:typeof x.scheduledTime==='string'&&/^([01]\d|2[0-3]):[0-5]\d$/.test(x.scheduledTime)?x.scheduledTime:null,durationMinutes:Number.isFinite(Number(x.durationMinutes))?Math.min(600,Math.max(5,Number(x.durationMinutes))):null,frequency:['daily','weekly','monthly'].includes(x.frequency)?x.frequency:'weekly',weekdays:Array.isArray(x.weekdays)?x.weekdays.filter((d:any)=>Number.isInteger(d)&&d>=0&&d<=6):[],monthlyRule:typeof x.monthlyRule==='string'&&/^(date|first:[0-6]|second:[0-6]|third:[0-6]|fourth:[0-6]|last:[0-6])$/.test(x.monthlyRule)?x.monthlyRule:'date',priority:priorities.includes(x.priority)?x.priority:'medium',workspaceId,relatedTaskId,reason:String(x.reason||'').slice(0,400),sourceEvidence:String(x.sourceEvidence||'').slice(0,240),confidence:['high','medium','low'].includes(x.confidence)?x.confidence:'medium',approved:true};
  }).filter((x:any)=>x.title&&(x.action==='create_routine'?x.frequency!=='weekly'||x.weekdays.length>0:!!x.plannedDate)&&(x.action!=='reschedule'||!!x.taskId)&&(x.action!=='create_task'||x.title.length>=3));
  return c.json({analysisMode:'ai',summary:String(parsed.summary||'Review these weekly plan suggestions.'),suggestions});
 }catch(e){
  const detail=String((e as any)?.message||e||'');
  console.error('Weekly planning proposal failed:',detail);
  const quota=/quota|neurons|daily limit|rate.?limit|billing|exceeded/i.test(detail);
  const error=quota?'The AI daily allowance may have been reached. Your tasks and routines remain unchanged. Try again after the daily allowance resets.':`Weekly planner failed during ${failureStage}. ${detail.slice(0,600)||'No additional error details were provided.'} Your tasks and routines remain unchanged.`;
  return c.json({error,diagnostic:{stage:failureStage,message:detail.slice(0,600)}},503);
 }
});
app.post('/api/planning/implement',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);
 const b=await c.req.json<any>(),items=Array.isArray(b.suggestions)?b.suggestions.filter((x:any)=>x&&x.approved).slice(0,35):[];
 if(!items.length)return c.json({error:'Select at least one schedule suggestion.'},400);
 let updated=0,created=0,linked=0,skipped=0,routinesCreated=0;
 for(const item of items){
  const date=typeof item.plannedDate==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(item.plannedDate)?item.plannedDate:null;
  if(item.action==='create_routine'){
   const title=String(item.title||'').trim(),frequency=['daily','weekly','monthly'].includes(item.frequency)?item.frequency:'weekly',days=Array.isArray(item.weekdays)?item.weekdays.filter((d:any)=>Number.isInteger(d)&&d>=0&&d<=6):[];
   if(!title||(frequency==='weekly'&&!days.length)){skipped++;continue;}
   if(item.workspaceId&&!await ownsWorkspace(c,u.id,String(item.workspaceId))){skipped++;continue;}
   const dup=await c.env.DB.prepare('SELECT id FROM routines WHERE user_id=? AND lower(title)=lower(?) AND active=1 LIMIT 1').bind(u.id,title).first();if(dup){skipped++;continue;}
   const weekdays=frequency==='monthly'?JSON.stringify({monthlyRule:item.monthlyRule||'date'}):JSON.stringify(frequency==='weekly'?days:[]);
   await c.env.DB.prepare('INSERT INTO routines(id,user_id,workspace_id,title,description,frequency,interval_value,weekdays,start_date,scheduled_time,duration_minutes,reminder_minutes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').bind(crypto.randomUUID(),u.id,item.workspaceId||null,title,String(item.description||item.reason||'Created from weekly plan'),frequency,1,weekdays,new Date().toLocaleDateString('en-CA',{timeZone:'Africa/Lagos'}),item.scheduledTime||null,item.durationMinutes||null,10).run();routinesCreated++;continue;
  }
  if(!date){skipped++;continue;}
  if(item.action==='reschedule'){
   const old=await c.env.DB.prepare('SELECT * FROM tasks WHERE id=? AND user_id=?').bind(String(item.taskId||''),u.id).first<any>();
   if(!old){skipped++;continue;}
   const sets=['planned_date=?','updated_at=CURRENT_TIMESTAMP'],vals:any[]=[date];
   if(item.startTime!==undefined) {sets.push('start_time=?');vals.push(item.startTime||null);}
   if(item.endTime!==undefined) {sets.push('end_time=?');vals.push(item.endTime||null);}
   if(old.planned_date!==date)await c.env.DB.prepare('INSERT INTO task_history(id,user_id,task_id,action,old_value,new_value,reason) VALUES(?,?,?,?,?,?,?)').bind(crypto.randomUUID(),u.id,old.id,'rescheduled',old.planned_date||'',date,String(item.reason||'Approved schedule plan')).run();
   vals.push(old.id,u.id);await c.env.DB.prepare('UPDATE tasks SET '+sets.join(',')+' WHERE id=? AND user_id=?').bind(...vals).run();updated++;
  }else if(item.action==='create_task'){
   const title=String(item.title||'').trim();if(title.length<3){skipped++;continue;}
   const dup=await c.env.DB.prepare('SELECT id FROM tasks WHERE user_id=? AND lower(title)=lower(?) AND planned_date=? LIMIT 1').bind(u.id,title,date).first();if(dup){skipped++;continue;}
   const wid=item.workspaceId&&await ownsWorkspace(c,u.id,String(item.workspaceId))?String(item.workspaceId):null;
   const id=crypto.randomUUID();
   await c.env.DB.prepare('INSERT INTO tasks(id,user_id,workspace_id,title,details,status,priority,planned_date,start_time,end_time,duration_minutes) VALUES(?,?,?,?,?,?,?,?,?,?,?)').bind(id,u.id,wid,title,String(item.reason||'Preparation task suggested by schedule planner'),'not_started',priorities.includes(item.priority)?item.priority:'medium',date,item.startTime||null,item.endTime||null,item.durationMinutes||null).run();
   await c.env.DB.prepare('INSERT INTO task_history(id,user_id,task_id,action,new_value,reason) VALUES(?,?,?,?,?,?)').bind(crypto.randomUUID(),u.id,id,'created',title,'Created from approved schedule plan').run();created++;
   if(item.relatedTaskId){
    const main=await c.env.DB.prepare('SELECT id FROM tasks WHERE id=? AND user_id=?').bind(String(item.relatedTaskId),u.id).first();
    if(main){await c.env.DB.prepare('INSERT OR IGNORE INTO task_dependencies(id,user_id,task_id,depends_on_task_id) VALUES(?,?,?,?)').bind(crypto.randomUUID(),u.id,String(item.relatedTaskId),id).run();linked++;}
   }
  }else skipped++;
 }
 return c.json({ok:true,updated,created,linked,skipped,routinesCreated});
});

app.get('/api/activity',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const wid=c.req.query('workspaceId');if(wid&&!await ownsWorkspace(c,u.id,wid))return c.json({error:'Invalid workspace.'},400);const [history,routineLogs,records,projects]=await Promise.all([c.env.DB.prepare("SELECT h.id,h.action,h.old_value,h.new_value,h.reason,h.created_at,t.title FROM task_history h JOIN tasks t ON t.id=h.task_id WHERE h.user_id=?"+(wid?" AND t.workspace_id=?":"")+" ORDER BY h.created_at DESC LIMIT 100").bind(...(wid?[u.id,wid]:[u.id])).all(),c.env.DB.prepare("SELECT l.id,l.status,l.log_date,l.note,l.completed_at,r.title FROM routine_logs l JOIN routines r ON r.id=l.routine_id WHERE l.user_id=?"+(wid?" AND r.workspace_id=?":"")+" ORDER BY l.log_date DESC LIMIT 50").bind(...(wid?[u.id,wid]:[u.id])).all(),c.env.DB.prepare("SELECT id,title,record_type,created_at FROM workspace_records WHERE user_id=?"+(wid?" AND workspace_id=?":"")+" ORDER BY created_at DESC LIMIT 50").bind(...(wid?[u.id,wid]:[u.id])).all(),c.env.DB.prepare("SELECT id,title,status,target_date,created_at FROM projects WHERE user_id=?"+(wid?" AND workspace_id=?":"")+" ORDER BY created_at DESC LIMIT 50").bind(...(wid?[u.id,wid]:[u.id])).all()]);const activities:any[]=[...history.results.map((x:any)=>({id:x.id,kind:'task',title:x.title,description:x.action==='rescheduled'?'Task moved from '+(x.old_value||'unscheduled')+' to '+(x.new_value||'unscheduled')+(x.reason?' · '+x.reason:''):x.action==='status_changed'?'Status changed from '+(x.old_value||'unknown')+' to '+(x.new_value||'unknown'):'Task created',created_at:x.created_at})),...routineLogs.results.map((x:any)=>({id:x.id,kind:'routine',title:x.title,description:'Routine marked '+x.status+(x.note?' · '+x.note:''),created_at:x.completed_at||x.log_date+'T12:00:00'})),...records.results.map((x:any)=>({id:x.id,kind:'record',title:x.title,description:'Workspace '+x.record_type+' added',created_at:x.created_at})),...projects.results.map((x:any)=>({id:x.id,kind:'project',title:x.title,description:'Project '+x.status+(x.target_date?' · Target '+x.target_date:''),created_at:x.created_at}))].sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at))).slice(0,150);return c.json({activities});});
/* Personal and workspace context */
app.get('/api/context',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);
 const wid=c.req.query('workspaceId');
 const q=wid?'SELECT *, CASE WHEN workspace_id IS NULL THEN \'personal\' ELSE \'workspace\' END AS context_scope FROM context_entries WHERE user_id=? AND (workspace_id IS NULL OR workspace_id=?) ORDER BY updated_at DESC':'SELECT *, \'personal\' AS context_scope FROM context_entries WHERE user_id=? AND workspace_id IS NULL ORDER BY updated_at DESC';
 const {results}=await (wid?c.env.DB.prepare(q).bind(u.id,wid):c.env.DB.prepare(q).bind(u.id)).all();
 return c.json({entries:results});
});
app.post('/api/context',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);
 const b=await c.req.json<any>();const title=String(b.title||'').trim();const body=String(b.body||'').trim();
 if(!title||!body)return c.json({error:'Add a title and some context first.'},400);
 if(b.workspaceId&&!await ownsWorkspace(c,u.id,b.workspaceId))return c.json({error:'Invalid workspace.'},400);
 const id=crypto.randomUUID();
 await c.env.DB.prepare('INSERT INTO context_entries(id,user_id,workspace_id,title,body,entry_type,source_file_name,source_mime_type) VALUES(?,?,?,?,?,?,?,?)').bind(id,u.id,b.workspaceId||null,title,body,b.entryType||'context',b.fileName||null,b.mimeType||null).run();
 return c.json({entry:{id,title,body,workspace_id:b.workspaceId||null,entry_type:b.entryType||'context'}},201);
});
app.patch('/api/context/:id',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const b=await c.req.json<any>();
 const title=String(b.title||'').trim(),body=String(b.body||'').trim();if(!title||!body)return c.json({error:'Title and context are required.'},400);
 const r=await c.env.DB.prepare('UPDATE context_entries SET title=?,body=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?').bind(title,body,c.req.param('id'),u.id).run();
 return r.meta.changes?c.json({ok:true}):c.json({error:'Context entry not found.'},404);
});
app.delete('/api/context/:id',async(c)=>{const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);await c.env.DB.prepare('DELETE FROM context_entries WHERE id=? AND user_id=?').bind(c.req.param('id'),u.id).run();return c.json({ok:true});});
app.post('/api/context/relationships',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);
 const b=await c.req.json<any>(),wid=b.workspaceId||null;
 if(wid&&!await ownsWorkspace(c,u.id,wid))return c.json({error:'Invalid workspace.'},400);
 const scope=wid?" AND (workspace_id IS NULL OR workspace_id=?)":" AND workspace_id IS NULL";
 const bind=(sql:string)=>wid?c.env.DB.prepare(sql).bind(u.id,wid):c.env.DB.prepare(sql).bind(u.id);
 const [contexts,tasks,projects,routines,records]=await Promise.all([
  bind("SELECT id,title,body,workspace_id FROM context_entries WHERE user_id=?"+scope+" ORDER BY updated_at DESC LIMIT 100").all(),
  bind("SELECT id,title,details,workspace_id,project_id,status,planned_date FROM tasks WHERE user_id=?"+scope+" ORDER BY updated_at DESC LIMIT 200").all(),
  bind("SELECT id,title,description,workspace_id,status,target_date FROM projects WHERE user_id=?"+scope+" ORDER BY updated_at DESC LIMIT 100").all(),
  bind("SELECT id,title,description,workspace_id,active,frequency FROM routines WHERE user_id=?"+scope+" ORDER BY title LIMIT 100").all(),
  bind("SELECT id,title,body,workspace_id,record_type FROM workspace_records WHERE user_id=?"+(wid?" AND workspace_id=?":" AND 1=0")+" ORDER BY updated_at DESC LIMIT 100").all()
 ]);
 const stop=new Set("about above after again against all also any are around because been before being between both could did does doing done each from further have having here how into its just more most other our out over same should some such than that their them then there these they this those through under until very was were what when where which while will with within without would your you and the for not but can may might must need plan planned want work use using".split(" "));
 const tokens=(value:string)=>[...new Set((value.toLowerCase().match(/[a-z0-9]{3,}/g)||[]).filter((x:string)=>!stop.has(x)))];
 const items:any[]=[
  ...(tasks.results||[]).map((x:any)=>({...x,kind:'task',text:[x.title,x.details].filter(Boolean).join(' ')})),
  ...(projects.results||[]).map((x:any)=>({...x,kind:'project',text:[x.title,x.description].filter(Boolean).join(' ')})),
  ...(routines.results||[]).map((x:any)=>({...x,kind:'routine',text:[x.title,x.description].filter(Boolean).join(' ')})),
  ...(records.results||[]).map((x:any)=>({...x,kind:'record',text:[x.title,x.body].filter(Boolean).join(' ')}))
 ];
 const connections:any[]=[];
 const projectById=new Map<string,any>((projects.results||[]).map((p:any)=>[String(p.id),p] as [string,any]));
 for(const task of tasks.results||[]){
  const project=task.project_id?projectById.get(String(task.project_id)):null;
  if(project)connections.push({contextId:'project:'+project.id,contextTitle:project.title,contextScope:project.workspace_id?'workspace':'personal',itemId:task.id,itemTitle:task.title,itemKind:'task',itemStatus:task.status||null,plannedDate:task.planned_date||null,sharedTerms:['linked project'],score:1,connectionType:'Direct project link'});
 }
 for(const entry of contexts.results||[]){
  const base=tokens(String(entry.title||'')+' '+String(entry.body||''));
  if(base.length<2)continue;
  for(const item of items){
   if(entry.workspace_id&&item.workspace_id&&entry.workspace_id!==item.workspace_id)continue;
   const other=tokens(item.text||'');const shared=base.filter((x:string)=>other.includes(x));
   if(shared.length<2)continue;
   const score=shared.length/Math.max(2,Math.min(base.length,other.length));
   if(score<0.2)continue;
   connections.push({contextId:entry.id,contextTitle:entry.title,contextScope:entry.workspace_id?'workspace':'personal',itemId:item.id,itemTitle:item.title,itemKind:item.kind,itemStatus:item.status||null,plannedDate:item.planned_date||item.target_date||null,sharedTerms:shared.slice(0,6),score:Number(score.toFixed(2)),connectionType:'Shared keywords'});
  }
 }
 connections.sort((a:any,b:any)=>b.score-a.score||b.sharedTerms.length-a.sharedTerms.length);
 const unique:any[]=[],seen=new Set<string>();
 for(const item of connections){const key=item.contextId+':'+item.itemKind+':'+item.itemId;if(seen.has(key))continue;seen.add(key);unique.push(item);if(unique.length>=60)break;}
 return c.json({connections:unique,scanned:{context:contexts.results.length,items:items.length},message:unique.length?'Possible links found using shared keywords. Review them before treating them as confirmed relationships.':'No strong keyword links found yet. Add more detailed context and records to give Personal OS more to compare.'});
});
app.post('/api/context/suggestions',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);
 const b=await c.req.json<any>();const input=String(b.body||'').trim();const wid=b.workspaceId||null;
 if(wid&&!await ownsWorkspace(c,u.id,wid))return c.json({error:'Invalid workspace.'},400);
 const {results:stored}=await (wid
  ?c.env.DB.prepare("SELECT ce.title,ce.body,ce.workspace_id,w.name AS workspace_name FROM context_entries ce LEFT JOIN workspaces w ON w.id=ce.workspace_id WHERE ce.user_id=? AND (ce.workspace_id IS NULL OR ce.workspace_id=?) ORDER BY ce.updated_at DESC").bind(u.id,wid).all()
  :c.env.DB.prepare("SELECT ce.title,ce.body,ce.workspace_id,w.name AS workspace_name FROM context_entries ce LEFT JOIN workspaces w ON w.id=ce.workspace_id WHERE ce.user_id=? ORDER BY ce.updated_at DESC").bind(u.id).all());
 const source=[...stored.map((x:any)=>[(x.workspace_name?'['+String(x.workspace_name)+' workspace context]':'[Personal context]'),String(x.title||''),String(x.body||'')].filter(Boolean).join(': ')),input].filter(Boolean).join('\n\n');
 if(!source.trim())return c.json({error:'Save some context or add text before asking Personal OS to find routines and actions.'},400);
 const suggestions:any[]=[];
 const [existingTasks,existingRoutines,existingProjects]=await Promise.all([
  c.env.DB.prepare("SELECT id,title,status,planned_date,hard_deadline,workspace_id FROM tasks WHERE user_id=?"+(wid?" AND (workspace_id=? OR workspace_id IS NULL)":"")).bind(...(wid?[u.id,wid]:[u.id])).all(),
  c.env.DB.prepare("SELECT id,title,active,frequency,scheduled_time,workspace_id FROM routines WHERE user_id=?"+(wid?" AND (workspace_id=? OR workspace_id IS NULL)":"")).bind(...(wid?[u.id,wid]:[u.id])).all(),
  c.env.DB.prepare("SELECT id,title,status,target_date,workspace_id FROM projects WHERE user_id=?"+(wid?" AND (workspace_id=? OR workspace_id IS NULL)":"")).bind(...(wid?[u.id,wid]:[u.id])).all()
 ]);
 let analysisMode='rules',analysisSummary='Suggestions were prepared using the built-in rules engine.';
 let clarifyingQuestions:string[]=[];
 if(!c.env.AI)return c.json({error:'AI context analysis is not available in this deployment. No sentence-based fallback will create tasks.'},503);
 try{
   const [allWorkspaces,existingContexts]=await Promise.all([
    c.env.DB.prepare("SELECT name,description FROM workspaces WHERE user_id=? ORDER BY name").bind(u.id).all(),
    c.env.DB.prepare("SELECT title,body,workspace_id FROM context_entries WHERE user_id=? AND title<>'Life setup master context' ORDER BY updated_at DESC LIMIT 30").bind(u.id).all()
   ]);
   const existingSnapshot={
    workspaces:(allWorkspaces.results||[]).map((x:any)=>({name:x.name,description:x.description})),
    context:(existingContexts.results||[]).map((x:any)=>({title:x.title,body:String(x.body||'').slice(0,600),scope:x.workspace_id?'workspace':'personal'})),
    tasks:(existingTasks.results||[]).slice(0,160).map((x:any)=>({title:x.title,status:x.status,plannedDate:x.planned_date,hardDeadline:x.hard_deadline,workspaceId:x.workspace_id})),
    routines:(existingRoutines.results||[]).slice(0,100).map((x:any)=>({title:x.title,frequency:x.frequency,scheduledTime:x.scheduled_time,workspaceId:x.workspace_id})),
    projects:(existingProjects.results||[]).slice(0,80).map((x:any)=>({title:x.title,status:x.status,targetDate:x.target_date,workspaceId:x.workspace_id}))
   };
   const systemPrompt=[
    'You are the planning and context-intelligence engine inside a personal productivity system. Your job is to build a coherent operating plan from the whole source, not extract isolated keywords.',
    'Read all sections together and identify the person\'s life areas, roles, people they coordinate, recurring commitments, deliverables, projects, goals, deadlines, preparation lead times, dependencies, fixed events and time constraints.',
    'First understand the relationship between each role, responsibility, event and deliverable. Group related actions under the same project or workspace. Do not treat every sentence or every role description as a separate task.',
    'Do not convert sentences, paragraphs or each bullet into tasks. First infer the operating system: identify ongoing responsibilities, recurring outputs, projects, fixed events, constraints and goals. Create only the smallest useful set of actionable items that helps manage those responsibilities. A responsibility is not automatically a task. Background, explanations, examples, preferences, achievements and completed work remain context.',
    'Task titles must be short action labels, not copied sentences or first-person statements. Start with a clear verb and preserve the real object or named subject. Keep recurrence words such as daily, weekly and every Saturday in frequency and schedule fields, not in the title. Example: source text "I want to post my home electronics business daily" becomes a routine titled "Post home electronics business", frequency daily. Never title it "I want to post my electronics business daily" or the vague "Post business". Do not invent the word home if it is absent from the source.',
    'Build a preparation sequence for a stated deliverable when the source gives a deadline or a clear lead-time requirement. Use distinct preparation, review and delivery tasks where useful. Never invent a deadline. If the deadline is known but the preparation date is not, propose a reasonable editable preparation date and explain that it is a suggested lead time, not a stated commitment.',
    'Respect time constraints. Do not schedule study or work inside stated classes, church, meetings, sleep or other fixed commitments. If the source does not provide enough schedule detail, leave the time null and ask a concise clarifying question.',
    'Create routines only for clearly recurring activities. If recurrence is clear but weekdays are not, do not fabricate weekdays. Ask a clarifying question and omit the routine until the user confirms its schedule.',
    'Distinguish fixed commitments from flexible work. Do not propose moving fixed commitments. Do not assume a task is complete from a future plan or a stated intention.',
    'Compare every proposal against existing workspaces, context, tasks, routines and projects. Match equivalent items even when wording differs. Prefer updating or linking conceptually to an existing item over proposing a duplicate. If an existing item may be related but the match is uncertain, ask a question.',
    'Use the existing workspace names when they fit. Existing workspace list is authoritative. Use an empty workspaceKey only when no existing workspace fits. Do not invent a new workspace name.',
    'For each proposal include exact source evidence, a concise reason, confidence and any assumption. Keep dates YYYY-MM-DD in Africa/Lagos time. Weekdays use Monday=0 through Sunday=6.',
    'Return only valid JSON, no markdown and no explanation outside JSON.',
    'Return this shape: {"summary":"short summary of the interpreted life system","clarifyingQuestions":["one focused question at a time where possible"],"suggestions":[{"title":"...","kind":"task|routine|project","description":"...","sourceEvidence":"short exact quote from source","reason":"why this belongs in the plan, including any assumption","confidence":"high|medium|low","workspaceKey":"...","priority":"low|medium|high|urgent","plannedDate":null,"hardDeadline":null,"frequency":null,"intervalValue":1,"weekdays":[],"scheduledTime":null,"durationMinutes":null}]}',
    'Limit suggestions to the 25 most useful, actionable items across the entire context, not per paragraph. Prefer one well-designed routine for a repeated responsibility instead of separate tasks for every mention. Merge repeated descriptions of the same responsibility. A task needs a concrete next action or stated deliverable. A project needs a meaningful outcome with multiple steps. A routine needs an explicitly recurring activity. If the source does not establish a useful action or schedule, keep it as context and ask a question instead. Do not generate generic tasks such as manage my life, stay organised or keep improving.'
   ].join(' ');
   const prompt=JSON.stringify({lifeContext:source.slice(0,65000),existingItems:existingSnapshot});
   const messages=[{role:'system',content:systemPrompt},{role:'user',content:prompt}];
   const parseModelResult=(value:any)=>parseAIJson(value);
   const modelResult:any=await c.env.AI.run('@cf/zai-org/glm-4.7-flash',{messages,temperature:0.1,max_tokens:6500,response_format:{type:'json_object'},chat_template_kwargs:{enable_thinking:false,clear_thinking:true}});
   const parsed:any=parseModelResult(modelResult);
   const allowedWorkspaces=new Set((allWorkspaces.results||[]).map((x:any)=>String(x.name||'')));
   const cleanRoutineTitle=(value:string)=>{
    let title=String(value||'').trim().replace(/^(?:i want to|i need to|i should|i must|i plan to|my goal is to)\s+/i,'');
    title=title.replace(/\s+(?:daily|every day|each day|weekly|every week|regularly|every morning|each morning|every evening|each evening)$/i,'').trim();
    title=title.replace(/^(post|publish|promote|market|advertise|share)\s+my\s+/i,'$1 ');
    return title?title.charAt(0).toUpperCase()+title.slice(1):title;
   };
   const aiItems=Array.isArray(parsed.suggestions)?parsed.suggestions.slice(0,40).map((x:any)=>{
    const kind=['task','routine','project'].includes(x.kind)?x.kind:'task';
    const date=(v:any)=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)?v:null;
    const weekdays=Array.isArray(x.weekdays)?[...new Set(x.weekdays.map(Number).filter((d:number)=>Number.isInteger(d)&&d>=0&&d<=6))]:[];
    const rawTitle=String(x.title||'').trim();
    const title=kind==='routine'?cleanRoutineTitle(rawTitle):rawTitle;
    return {id:crypto.randomUUID(),title:title.slice(0,180),kind,selected:true,description:String(x.sourceEvidence||x.description||'').slice(0,1200),reason:String(x.reason||'').slice(0,500),confidence:['high','medium','low'].includes(x.confidence)?x.confidence:'medium',workspaceKey:allowedWorkspaces.has(x.workspaceKey)?x.workspaceKey:'',priority:['low','medium','high','urgent'].includes(x.priority)?x.priority:'medium',plannedDate:date(x.plannedDate),hardDeadline:date(x.hardDeadline),frequency:['daily','weekly','monthly','custom'].includes(x.frequency)?x.frequency:null,intervalValue:Math.max(1,Number(x.intervalValue)||1),weekdays,scheduledTime:typeof x.scheduledTime==='string'&&/^\d{2}:\d{2}$/.test(x.scheduledTime)?x.scheduledTime:null,durationMinutes:Number(x.durationMinutes)>0?Math.min(1440,Number(x.durationMinutes)):null};
   }).filter((x:any)=>x.title.length>=3&&(x.kind!=='routine'||(!!x.frequency&&(x.frequency!=='weekly'||x.weekdays.length>0)))):[];
   const used=new Set<string>();
   for(const item of aiItems){const key=normaliseTitleForAI(item.title);if(!key||used.has(key))continue;if(item.kind==='routine'&&item.frequency==='weekly'&&!item.weekdays.length)continue;suggestions.push(item);used.add(key);}
   analysisMode='ai';analysisSummary=String(parsed.summary||'AI reviewed your context and prepared a small set of actionable proposals.');clarifyingQuestions=Array.isArray(parsed.clarifyingQuestions)?parsed.clarifyingQuestions.filter((x:any)=>typeof x==='string').slice(0,8):[];
 }catch(error:any){const diagnostic=String(error?.message||error||'Unknown analysis error').replace(/[\\r\\n]+/g,' ').slice(0,500);console.error('Context intelligence analysis failed:',diagnostic);return c.json({error:'Personal OS could not complete its context analysis. '+diagnostic+' No basic sentence-to-task fallback was used.'},503);}
 function normaliseTitleForAI(value:string){return String(value||'').toLowerCase().replace(/[^a-z0-9 ]/g,' ').replace(/\s+/g,' ').trim();}
 const normalise=(value:string)=>value.toLowerCase().replace(/[^a-z0-9 ]/g,' ').replace(/\s+/g,' ').trim();
 const words=(value:string)=>new Set(normalise(value).split(' ').filter((x:string)=>x.length>2));
 const findMatch=(title:string,items:any[])=>{
  const candidate=normalise(title),cw=words(title);
  let best:any=null,bestScore=0;
  for(const item of items){
   const other=normalise(String(item.title||''));if(!other)continue;
   const ow=words(other);let common=0;for(const word of cw)if(ow.has(word))common++;
   const score=candidate===other?1:common/Math.max(1,Math.min(cw.size,ow.size));
   if(score>bestScore){bestScore=score;best=item;}
  }
  return bestScore>=0.72?{...best,matchScore:bestScore}:null;
 };
 for(const item of suggestions){
  const pool=item.kind==='routine'?existingRoutines:item.kind==='project'?existingProjects:existingTasks;
  const match=findMatch(item.title,pool.results||[]);
  if(match){item.match=match;item.selected=false;}
 }
 return c.json({suggestions,analysedEntries:stored.length,usedSavedContext:stored.length>0,analysisMode,analysisSummary,clarifyingQuestions});
});
app.post('/api/context/suggestions/implement',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);const b=await c.req.json<any>();const items=Array.isArray(b.suggestions)?b.suggestions:[];
 if(b.workspaceId&&!await ownsWorkspace(c,u.id,b.workspaceId))return c.json({error:'Invalid workspace.'},400);
 let created=0,skipped=0;
 const [existingTasks,existingRoutines,existingProjects,workspaceRows]=await Promise.all([
  c.env.DB.prepare("SELECT title FROM tasks WHERE user_id=?"+(b.workspaceId?" AND (workspace_id=? OR workspace_id IS NULL)":"")).bind(...(b.workspaceId?[u.id,b.workspaceId]:[u.id])).all(),
  c.env.DB.prepare("SELECT title FROM routines WHERE user_id=?"+(b.workspaceId?" AND (workspace_id=? OR workspace_id IS NULL)":"")).bind(...(b.workspaceId?[u.id,b.workspaceId]:[u.id])).all(),
  c.env.DB.prepare("SELECT title FROM projects WHERE user_id=?"+(b.workspaceId?" AND (workspace_id=? OR workspace_id IS NULL)":"")).bind(...(b.workspaceId?[u.id,b.workspaceId]:[u.id])).all(),
  c.env.DB.prepare('SELECT id,name FROM workspaces WHERE user_id=?').bind(u.id).all()
 ]);
 const workspaceByName=new Map((workspaceRows.results||[]).map((x:any)=>[String(x.name||'').toLowerCase(),String(x.id)]));
 const normaliseTitle=(value:string)=>value.toLowerCase().replace(/[^a-z0-9 ]/g,' ').replace(/\s+/g,' ').trim();
 for(const item of items){const title=String(item.title||'').trim();if(!title)continue;
  const itemWorkspaceId=b.workspaceId||workspaceByName.get(String(item.workspaceKey||'').toLowerCase())||null;
  const pool=item.kind==='routine'?existingRoutines:item.kind==='project'?existingProjects:existingTasks;
  const candidate=normaliseTitle(title),duplicate=(pool.results||[]).some((x:any)=>normaliseTitle(String(x.title||''))===candidate);
  if(duplicate){skipped++;continue;}
  const id=crypto.randomUUID();
  if(item.kind==='routine'){
   const frequency=['daily','weekly','monthly','custom'].includes(item.frequency)?item.frequency:'daily';
   const interval=Math.max(1,Number(item.intervalValue)||1);
   await c.env.DB.prepare('INSERT INTO routines(id,user_id,workspace_id,title,description,frequency,interval_value,weekdays,start_date,scheduled_time,duration_minutes) VALUES(?,?,?,?,?,?,?,?,?,?,?)').bind(id,u.id,itemWorkspaceId,title,item.description||null,frequency,interval,JSON.stringify(Array.isArray(item.weekdays)?item.weekdays:[]),item.startDate||new Date().toLocaleDateString('en-CA',{timeZone:'Africa/Lagos'}),item.scheduledTime||null,item.durationMinutes||null).run();
  }
  else if(item.kind==='project'){await c.env.DB.prepare('INSERT INTO projects(id,user_id,workspace_id,title,description,status) VALUES(?,?,?,?,?,?)').bind(id,u.id,itemWorkspaceId,title,item.description||null,'active').run();}
  else {await c.env.DB.prepare('INSERT INTO tasks(id,user_id,workspace_id,title,details,status,priority,planned_date) VALUES(?,?,?,?,?,?,?,?)').bind(id,u.id,itemWorkspaceId,title,item.description||null,'not_started',['low','medium','high','urgent'].includes(item.priority)?item.priority:'medium',item.plannedDate||null).run();await c.env.DB.prepare('INSERT INTO task_history(id,user_id,task_id,action,new_value) VALUES(?,?,?,?,?)').bind(crypto.randomUUID(),u.id,id,'created',title).run();}
  created++;
 }
 return c.json({ok:true,created,skipped});
});
app.post('/api/life-setup/implement',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);
 const b=await c.req.json<any>(),source=String(b.source||'').trim();
 const areas=Array.isArray(b.workspaces)?b.workspaces.filter((x:any)=>x&&x.selected):[];
 const items=Array.isArray(b.suggestions)?b.suggestions.filter((x:any)=>x&&x.selected):[];
 if(!source)return c.json({error:'Your source context is empty. Return to the review and add your information.'},400);
 if(!areas.length&&!items.length)return c.json({error:'Select at least one workspace or suggestion.'},400);
 const normalise=(v:string)=>String(v||'').toLowerCase().replace(/[^a-z0-9 ]/g,' ').replace(/\s+/g,' ').trim();
 const workspaceIds:Record<string,string>={},errors:string[]=[],created={workspaces:0,records:0,tasks:0,routines:0,projects:0},skipped={records:0,tasks:0,routines:0,projects:0};
 try{
  const old=await c.env.DB.prepare("SELECT id FROM context_entries WHERE user_id=? AND workspace_id IS NULL AND title='Life setup master context' ORDER BY updated_at DESC LIMIT 1").bind(u.id).first<any>();
  if(old)await c.env.DB.prepare("UPDATE context_entries SET body=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?").bind(source,old.id,u.id).run();
  else await c.env.DB.prepare("INSERT INTO context_entries(id,user_id,workspace_id,title,body,entry_type) VALUES(?,?,NULL,?,?,?)").bind(crypto.randomUUID(),u.id,'Life setup master context',source,'life_setup').run();
 }catch(e:any){return c.json({error:'Could not save your main life context: '+String(e?.message||e)},500);}
 for(const area of areas){
  const name=String(area.name||'').trim();if(!name)continue;
  try{
   let workspace=await c.env.DB.prepare("SELECT id FROM workspaces WHERE user_id=? AND lower(name)=lower(?) LIMIT 1").bind(u.id,name).first<any>();
   if(!workspace){const id=crypto.randomUUID();await c.env.DB.prepare("INSERT INTO workspaces(id,user_id,name,description,color,icon,timezone) VALUES(?,?,?,?,?,?,?)").bind(id,u.id,name,String(area.description||''),String(area.color||'#4A6444'),String(area.icon||'folder'),'Africa/Lagos').run();workspace={id};created.workspaces++;}
   workspaceIds[normalise(name)]=String(workspace.id);
   const record=await c.env.DB.prepare("SELECT id FROM workspace_records WHERE user_id=? AND workspace_id=? AND title='Life setup context' LIMIT 1").bind(u.id,workspace.id).first<any>();
   const relevant=source.split(/\n+/).filter((line:string)=>Array.isArray(area.keys)&&area.keys.some((key:string)=>line.toLowerCase().includes(String(key).toLowerCase())));
   const body=String(area.description||'')+'\n\n'+(relevant.join('\n')||source.slice(0,5000));
   if(record)await c.env.DB.prepare("UPDATE workspace_records SET body=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?").bind(body,record.id,u.id).run();
   else{await c.env.DB.prepare("INSERT INTO workspace_records(id,user_id,workspace_id,title,body,record_type) VALUES(?,?,?,?,?,?)").bind(crypto.randomUUID(),u.id,workspace.id,'Life setup context',body,'context').run();created.records++;}
  }catch(e:any){errors.push('Workspace "'+name+'": '+String(e?.message||e));}
 }
 const pools:Record<string,Set<string>>={task:new Set<string>(),routine:new Set<string>(),project:new Set<string>()};
 for(const kind of ['task','routine','project'] as const){const q=await c.env.DB.prepare("SELECT title FROM "+(kind==='task'?'tasks':kind==='routine'?'routines':'projects')+" WHERE user_id=?").bind(u.id).all();for(const row of q.results||[])pools[kind].add(normalise(String(row.title||'')));}
 for(const item of items){
  const title=String(item.title||'').trim();if(!title){errors.push('Skipped an item with an empty title.');continue;}
  const kind: 'task' | 'routine' | 'project' = item.kind==='routine' || item.kind==='project' ? item.kind : 'task';
  const key=normalise(item.workspaceKey||'');
  const wid=key?workspaceIds[key]||null:null;
  if(key&&!wid){const existing=await c.env.DB.prepare("SELECT id FROM workspaces WHERE user_id=? AND lower(name)=lower(?) LIMIT 1").bind(u.id,String(item.workspaceKey)).first<any>();if(existing)workspaceIds[key]=String(existing.id);}
  const resolvedWid=key?workspaceIds[key]||null:null;
  if(key&&!resolvedWid){errors.push(kind+' "'+title+'": workspace "'+String(item.workspaceKey)+'" was not created or could not be found, so this item was not placed in Personal by mistake.');continue;}
  const normalizedTitle=normalise(title);
  if(pools[kind].has(normalizedTitle)){skipped[kind==='routine'?'routines':kind==='project'?'projects':'tasks']++;continue;}
  try{
   const id=crypto.randomUUID();
   if(kind==='routine'){
    const frequency=['daily','weekly','monthly','custom'].includes(item.frequency)?item.frequency:'daily';
    const weekdays=Array.isArray(item.weekdays)?item.weekdays.filter((x:any)=>Number.isInteger(x)&&x>=0&&x<=6):[];
    if(frequency==='weekly'&&!weekdays.length){errors.push('Routine "'+title+'": choose at least one weekday.');continue;}
    await c.env.DB.prepare('INSERT INTO routines(id,user_id,workspace_id,title,description,frequency,interval_value,weekdays,start_date,end_date,scheduled_time,duration_minutes,reminder_minutes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').bind(id,u.id,resolvedWid,title,String(item.description||''),frequency,Math.max(1,Number(item.intervalValue)||1),JSON.stringify(weekdays),String(item.startDate||new Date().toLocaleDateString('en-CA',{timeZone:'Africa/Lagos'})),item.endDate||null,item.scheduledTime||null,Number(item.durationMinutes)||null,Number(item.reminderMinutes)||15).run();
    created.routines++;
   }else if(kind==='project'){
    await c.env.DB.prepare('INSERT INTO projects(id,user_id,workspace_id,title,description,status,start_date,target_date) VALUES(?,?,?,?,?,?,?,?)').bind(id,u.id,resolvedWid,title,String(item.description||''),'active',null,item.plannedDate||item.targetDate||null).run();created.projects++;
   }else{
    await c.env.DB.prepare('INSERT INTO tasks(id,user_id,workspace_id,title,details,status,priority,planned_date,hard_deadline,start_time,duration_minutes,reminder_minutes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').bind(id,u.id,resolvedWid,title,String(item.description||''),'not_started',['low','medium','high','urgent'].includes(item.priority)?item.priority:'medium',item.plannedDate||null,item.hardDeadline||null,item.scheduledTime||null,Number(item.durationMinutes)||null,Number(item.reminderMinutes)||15).run();
    await c.env.DB.prepare('INSERT INTO task_history(id,user_id,task_id,action,new_value) VALUES(?,?,?,?,?)').bind(crypto.randomUUID(),u.id,id,'created',title).run();created.tasks++;
   }
   pools[kind].add(normalizedTitle);
  }catch(e:any){errors.push(kind+' "'+title+'": '+String(e?.message||e));}
 }
 const total=Object.values(created).reduce((a:number,b:number)=>a+b,0),skippedTotal=Object.values(skipped).reduce((a:number,b:number)=>a+b,0);
 return c.json({ok:errors.length===0,created,skipped,total,skippedTotal,errors,workspaceIds});
});


app.post('/api/life-setup/populate-saved-context',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);
 const master=await c.env.DB.prepare("SELECT body FROM context_entries WHERE user_id=? AND workspace_id IS NULL AND title='Life setup master context' ORDER BY updated_at DESC LIMIT 1").bind(u.id).first<any>();
 if(!master?.body)return c.json({error:'I could not find your saved Life Setup context. Open Life Setup and save your source information first.'},404);
 const source=String(master.body),lower=source.toLowerCase();
 const areas=[
  {name:'Academics',description:'Courses, lecture materials, past questions, study sessions, topic coverage and academic targets.',color:'#4A6444',keys:['academics','futa','course','lecture','study','cgpa']},
  {name:'TEDxFUTA',description:'TEDxFUTA 2027 publicity, marketing, team coordination, representatives, content and reporting.',color:'#B56B45',keys:['tedx','publicity','marketing','representatives']},
  {name:'Rhema Media',description:'Rhema Campus Fellowship media responsibilities, service content, meetings and member development.',color:'#D6A62E',keys:['rhema','fellowship','media unit','connect','digest']},
  {name:'Wonders Foundation',description:'Foundation planning, monthly community events, team operations and SOPs.',color:'#8C6A9D',keys:['wonders','foundation','give away','monthly event']},
  {name:'Business',description:'Business operations, WhatsApp promotion, sales, content and business development.',color:'#477A82',keys:['business','whatsapp','capcut','snacks','foodstuffs','electronics']},
  {name:'Ilé Ìtùnù',description:'Elderly care home intern coordination and social media support.',color:'#A87965',keys:['ilé ìtùnù','ile itunu','elderly care','interns']},
  {name:'Personal Development',description:'Speaking, grammar, Chinese, business learning, curiosity topics and technical learning.',color:'#66805D',keys:['personal development','chinese','grammar','black holes','solar','construction','speaking']}
 ];
 const projects:any[][]=[
  ['Academics','Academic semester plan','Track all 10 courses, lecture coverage, past-question practice, topic mastery and the 5.00 semester GPA target.'],
  ['TEDxFUTA','TEDxFUTA 2027 publicity and marketing campaign','Coordinate the publicity team, representatives, content, social channels, email campaigns and event promotion for 13 February 2027.'],
  ['Rhema Media','Rhema Media Unit operations and content','Plan service content, coordinate the media team, run unit meetings and support member development.'],
  ['Wonders Foundation','Wonders Foundation launch and community events','Build the team operating system, define responsibilities and plan monthly give-away and affordable resale events.'],
  ['Business','Business promotion and operations','Coordinate WhatsApp promotion and content for CapCut services, snacks and foodstuffs, home essentials and electronics.'],
  ['Ilé Ìtùnù','Ilé Ìtùnù intern coordination and content support','Coordinate interns and support social media strategy and content calendars.'],
  ['Personal Development','Personal learning programme','Build consistent learning across speaking, grammar, Chinese, business, curiosity topics and construction and solar materials.']
 ];
 const tasks:any[][]=[
  ['Academics','Review each lecture within 24 hours','After each lecture, organise notes, write a short recall summary and list unclear concepts.','high'],
  ['Academics','Practise past questions for CSC309','Work through questions on topics already covered and record mistakes.','high'],
  ['Academics','Practise past questions for CSC315','Practise calculations and data interpretation, then correct errors.','high'],
  ['Academics','Practise problems for CSC307','Work through proofs and discrete structures problems.','high'],
  ['Academics','Study and practise IFT303','Review operating systems concepts and solve related questions.','high'],
  ['Academics','Update course topic coverage','Record topics as not started, learning, practised or mastered.','medium'],
  ['TEDxFUTA','Prepare TEDxFUTA weekly team plan','Set weekly goals, owners, deliverables, due dates, reporting days and report formats after the Saturday meeting.','high'],
  ['TEDxFUTA','Check in with TEDxFUTA representatives','Coordinate representatives and track progress toward the weekly flyer-sharing target.','high'],
  ['TEDxFUTA','Review TEDxFUTA team execution','Follow up on social media, community, email, research and assistant responsibilities.','high'],
  ['TEDxFUTA','Review TEDxFUTA content calendars','Ensure calendars are ready by Thursday and notify content, video and design leads.','medium'],
  ['TEDxFUTA','Recruit and onboard TEDxFUTA team members','Keep openings visible, assign new members to departments and share their role details.','medium'],
  ['Rhema Media','Plan and prepare Rhema service content','Prepare designs, videos and captions at least two days before each service.','high'],
  ['Rhema Media','Publish Tuesday Connect content','Prepare and publish the Tuesday service content by 4pm on the service day.','high'],
  ['Rhema Media','Publish Thursday Digest content','Prepare and publish the Thursday service content by 4pm on the service day.','high'],
  ['Rhema Media','Finalise Sunday service content','Complete and schedule Sunday service content by Saturday.','high'],
  ['Rhema Media','Clarify Media Unit roles and member development','Review role ownership, expectations and member growth needs.','medium'],
  ['Wonders Foundation','Define Wonders Foundation team responsibilities','List the roles, owners and responsibilities required to run the foundation.','high'],
  ['Wonders Foundation','Develop Wonders Foundation operating procedures','Draft the processes and SOPs for receiving, sorting, giving away and selling items affordably.','high'],
  ['Wonders Foundation','Plan the next community give-away event','Define the event format, collection process, venue needs, team and promotion plan.','high'],
  ['Business','Plan daily WhatsApp business promotion','Prepare status updates and group promotion for each active business.','medium'],
  ['Business','Batch-shoot business and personal content','Choose a batch-shoot day, prepare ideas and record content for scheduled publishing.','medium'],
  ['Business','Plan daily business-building vlog content','Capture progress and lessons from building and operating businesses.','medium'],
  ['Ilé Ìtùnù','Coordinate Ilé Ìtùnù interns','Track intern responsibilities, follow-ups and any support they need.','medium'],
  ['Ilé Ìtùnù','Review Ilé Ìtùnù social media content needs','Identify content priorities and prepare a suitable content calendar when needed.','low'],
  ['Personal Development','Practise organised speaking','Work on structuring thoughts clearly and reducing rambling.','medium'],
  ['Personal Development','Study grammar','Complete a focused grammar lesson and practise using the concept.','medium'],
  ['Personal Development','Learn 10 Chinese words','Study ten words and revise previously learned vocabulary.','medium'],
  ['Personal Development','Study a business or business leader','Research one business, leader or business model and record key lessons.','medium'],
  ['Personal Development','Study construction and solar raw materials','Learn material uses, quality indicators and how to distinguish genuine materials.','medium']
 ];
 const routines:any[][]=[
  ['Business','Promote active businesses on WhatsApp','daily',[],null,null,'Share relevant business updates through WhatsApp statuses and groups.'],
  ['Business','Create or publish daily content','daily',[],null,null,'Maintain the daily content creation and publishing practice.'],
  ['Rhema Media','Prepare content ahead of Tuesday Connect','weekly',[6],null,null,'Prepare Tuesday service content at least two days ahead, on Sunday.'],
  ['Rhema Media','Prepare content ahead of Thursday Digest','weekly',[1],null,null,'Prepare Thursday service content at least two days ahead, on Tuesday.'],
  ['Rhema Media','Prepare content ahead of Sunday service','weekly',[4],null,null,'Prepare Sunday service content at least two days ahead, on Friday.'],
  ['Rhema Media','Attend Rhema Media Unit meeting','weekly',[5],'16:00',180,'Saturday unit meeting, 4pm to 7pm.'],
  ['Rhema Media','Attend Thursday Media Unit class','weekly',[3],null,null,'Thursday night class, exact time not specified.'],
  ['TEDxFUTA','Attend TEDxFUTA team meeting','weekly',[0],'20:00',120,'Monday team meeting, around 8pm.'],
  ['TEDxFUTA','Attend TEDxFUTA representatives meeting','weekly',[5],'21:00',120,'Saturday team meeting, around 9pm.'],
  ['Personal Development','Learn Chinese vocabulary','daily',[],null,15,'Learn and review ten Chinese words.']
 ];
 let contextAnalysisMode='template_fallback';
 if(c.env.AI){
  try{
   const allowedAreas=areas.filter(a=>a.keys.some(k=>lower.includes(k))).map(a=>a.name);
   const prompt=[
    'Convert the complete personal life context into an actionable operating system. Read every section, not only the first one.',
    'Return JSON only with arrays projects, tasks, routines.',
    'projects: create one meaningful project per active life area where ongoing work exists. Fields: workspace,title,description.',
    'tasks: create specific actionable tasks from responsibilities, deliverables, follow-ups, preparation, reviews, reporting, planning and recurring work. Include important work for every active area. Fields: workspace,title,description,priority,projectTitle,plannedDate,hardDeadline. Use null dates unless the source gives a real date. Create separate preparation and final-check tasks when the source gives a lead time or deadline. Do not create vague tasks.',
    'routines: only activities clearly stated as recurring. Fields: workspace,title,description,frequency,weekdays,scheduledTime,durationMinutes. Weekdays use Monday=0 through Sunday=6. Do not invent weekdays or times. Omit a routine if its recurrence is clear but its required schedule is unknown.',
    'Do not create tasks for background facts, completed work, achievements or preferences. Do not invent facts, dates, deadlines, people, owners, times or recurrence. Use only the supplied workspace names. Preserve exact names of courses, teams, events and deliverables where useful.',
    'Create enough detail to represent the actual workload, ideally 30 to 65 useful tasks across all active areas. Avoid duplicates and generic filler. A task should describe one clear next action.',
    'JSON schema: {"summary":"...","projects":[{"workspace":"...","title":"...","description":"..."}],"tasks":[{"workspace":"...","title":"...","description":"...","priority":"low|medium|high|urgent","projectTitle":"...","plannedDate":null,"hardDeadline":null}],"routines":[{"workspace":"...","title":"...","description":"...","frequency":"daily|weekly|monthly","weekdays":[],"scheduledTime":null,"durationMinutes":null}]}'
   ].join(' ');
   const result:any=await c.env.AI.run('@cf/zai-org/glm-4.7-flash',{messages:[{role:'system',content:prompt},{role:'user',content:JSON.stringify({lifeContext:source.slice(0,65000),availableWorkspaces:allowedAreas})}],temperature:0.1,max_tokens:9000,response_format:{type:'json_object'},chat_template_kwargs:{enable_thinking:false,clear_thinking:true}});
   const parsed=parseAIJson(result);
   const validWorkspace=(v:any)=>allowedAreas.find(name=>name.toLowerCase()===String(v||'').trim().toLowerCase())||'';
   const aiProjects=(Array.isArray(parsed.projects)?parsed.projects:[]).slice(0,12).map((x:any)=>[validWorkspace(x.workspace),String(x.title||'').trim().slice(0,180),String(x.description||'').slice(0,1200)]).filter((x:any)=>x[0]&&x[1].length>2);
   const aiTasks=(Array.isArray(parsed.tasks)?parsed.tasks:[]).slice(0,80).map((x:any)=>[validWorkspace(x.workspace),String(x.title||'').trim().slice(0,180),String(x.description||'').slice(0,1200),['low','medium','high','urgent'].includes(x.priority)?x.priority:'medium',String(x.projectTitle||'').trim(),typeof x.plannedDate==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(x.plannedDate)?x.plannedDate:null,typeof x.hardDeadline==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(x.hardDeadline)?x.hardDeadline:null]).filter((x:any)=>x[0]&&x[1].length>2);
   const aiRoutines=(Array.isArray(parsed.routines)?parsed.routines:[]).slice(0,30).map((x:any)=>[validWorkspace(x.workspace),String(x.title||'').trim().slice(0,180),String(x.description||'').slice(0,1200),['daily','weekly','monthly'].includes(x.frequency)?x.frequency:'',Array.isArray(x.weekdays)?[...new Set(x.weekdays.map(Number).filter((d:number)=>Number.isInteger(d)&&d>=0&&d<=6))]:[],typeof x.scheduledTime==='string'&&/^([01]\d|2[0-3]):[0-5]\d$/.test(x.scheduledTime)?x.scheduledTime:null,Number(x.durationMinutes)>0?Math.min(1440,Number(x.durationMinutes)):null]).filter((x:any)=>x[0]&&x[1].length>2&&x[3]&&(x[3]!=='weekly'||x[4].length>0));
   if(aiProjects.length&&aiTasks.length){projects.splice(0,projects.length,...aiProjects);tasks.splice(0,tasks.length,...aiTasks);if(aiRoutines.length)routines.splice(0,routines.length,...aiRoutines);contextAnalysisMode='ai';}
  }catch(error){contextAnalysisMode='template_fallback';}
 }
 const workspaceIds:Record<string,string>={},projectIds:Record<string,string>={},created={workspaces:0,projects:0,tasks:0,routines:0,records:0},skipped={projects:0,tasks:0,routines:0};
 for(const area of areas){
  if(!area.keys.some(k=>lower.includes(k)))continue;
  let w=await c.env.DB.prepare('SELECT id FROM workspaces WHERE user_id=? AND lower(name)=lower(?) LIMIT 1').bind(u.id,area.name).first<any>();
  if(!w){const id=crypto.randomUUID();await c.env.DB.prepare('INSERT INTO workspaces(id,user_id,name,description,color,icon,timezone) VALUES(?,?,?,?,?,?,?)').bind(id,u.id,area.name,area.description,area.color,'folder','Africa/Lagos').run();w={id};created.workspaces++;}
  workspaceIds[area.name]=w.id;
  const rec=await c.env.DB.prepare("SELECT id FROM workspace_records WHERE user_id=? AND workspace_id=? AND title='Life setup context' LIMIT 1").bind(u.id,w.id).first();
  if(!rec){const lines=source.split(/\n+/).filter((line:string)=>area.keys.some(k=>line.toLowerCase().includes(k)));await c.env.DB.prepare("INSERT INTO workspace_records(id,user_id,workspace_id,title,body,record_type) VALUES(?,?,?,?,?,?)").bind(crypto.randomUUID(),u.id,w.id,'Life setup context',area.description+'\n\n'+lines.join('\n'),'context').run();created.records++;}
 }
 const norm=(v:string)=>v.toLowerCase().replace(/[^a-z0-9 ]/g,' ').replace(/\s+/g,' ').trim();
 for(const [area,title,description] of projects){
  const wid=workspaceIds[area];if(!wid)continue;
  const old=await c.env.DB.prepare('SELECT id FROM projects WHERE user_id=? AND workspace_id=? AND lower(title)=lower(?) LIMIT 1').bind(u.id,wid,title).first();
  if(old){projectIds[area]=String(old.id);skipped.projects++;continue;}
  const projectId=crypto.randomUUID();await c.env.DB.prepare('INSERT INTO projects(id,user_id,workspace_id,title,description,status) VALUES(?,?,?,?,?,?)').bind(projectId,u.id,wid,title,description,'active').run();projectIds[area]=projectId;created.projects++;
 }
 for(const [area,title,details,priority,projectTitle,plannedDate,hardDeadline] of tasks){
  const wid=workspaceIds[area];if(!wid)continue;
  const old=await c.env.DB.prepare('SELECT id FROM tasks WHERE user_id=? AND workspace_id=? AND lower(title)=lower(?) LIMIT 1').bind(u.id,wid,title).first();
  if(old){skipped.tasks++;continue;}
  const id=crypto.randomUUID();await c.env.DB.prepare('INSERT INTO tasks(id,user_id,workspace_id,project_id,title,details,status,priority,planned_date,hard_deadline) VALUES(?,?,?,?,?,?,?,?,?,?)').bind(id,u.id,wid,projectIds[area]||null,title,details,'not_started',priority,plannedDate||null,hardDeadline||null).run();
  await c.env.DB.prepare('INSERT INTO task_history(id,user_id,task_id,action,new_value,reason) VALUES(?,?,?,?,?,?)').bind(crypto.randomUUID(),u.id,id,'created',title,'Created from the saved Life Setup context').run();created.tasks++;
 }
 for(const [area,title,description,frequency,weekdays,time,duration] of routines){
  const wid=workspaceIds[area];if(!wid)continue;
  const old=await c.env.DB.prepare('SELECT id FROM routines WHERE user_id=? AND workspace_id=? AND lower(title)=lower(?) LIMIT 1').bind(u.id,wid,title).first();
  if(old){skipped.routines++;continue;}
  await c.env.DB.prepare('INSERT INTO routines(id,user_id,workspace_id,title,description,frequency,interval_value,weekdays,start_date,scheduled_time,duration_minutes,reminder_minutes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').bind(crypto.randomUUID(),u.id,wid,title,description,frequency,1,JSON.stringify(weekdays),new Date().toLocaleDateString('en-CA',{timeZone:'Africa/Lagos'}),time,duration,15).run();created.routines++;
 }
 return c.json({ok:true,created,skipped,workspaceCount:Object.keys(workspaceIds).length,analysisMode:contextAnalysisMode,message:contextAnalysisMode==='ai'?'AI analysed your saved context and created structured items across the identified life areas. Existing matching items were left unchanged.':'AI analysis was unavailable, so the basic starter structure was used. Existing matching items were left unchanged.'});
});

app.post('/api/ask',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);
 const b=await c.req.json<any>();const question=String(b.question||'').trim();if(!question)return c.json({error:'Ask a question first.'},400);
 const wid=b.workspaceId||null;if(wid&&!await ownsWorkspace(c,u.id,wid))return c.json({error:'Invalid workspace.'},400);
 const stop=new Set(['the','and','for','with','have','has','had','did','does','was','were','are','am','is','been','being','what','when','where','which','who','how','my','me','i','we','our','you','your','this','that','from','into','about','after','before','last','done','doing','completed','complete']);
 const terms=[...new Set((question.toLowerCase().match(/[a-z0-9]{2,}/g)||[]).filter((x:string)=>!stop.has(x)))].slice(0,8);
 if(!terms.length)return c.json({question,results:{tasks:[],daylogs:[],context:[],records:[],routines:[],projects:[]},message:'Add a name, subject or meaningful keyword so Personal OS can search your records.'});
 const where=(cols:string[])=>terms.map(()=> '('+cols.map(col=>'lower('+col+') LIKE ?').join(' OR ')+')').join(' OR ');
 const values=(cols:string[])=>terms.flatMap(term=>cols.map(()=>'%'+term+'%'));
 const workspaceScope=wid?' AND (workspace_id=? OR workspace_id IS NULL)':'';
 const scopedValues=wid?[u.id,wid]:[u.id];
 const [tasks,logs,contexts,records,routines,projects]=await Promise.all([
  c.env.DB.prepare("SELECT title,status,planned_date,hard_deadline,updated_at,workspace_id FROM tasks WHERE user_id=?"+workspaceScope+" AND ("+where(['title','details','notes'])+") ORDER BY updated_at DESC LIMIT 20").bind(...scopedValues,...values(['title','details','notes'])).all(),
  c.env.DB.prepare("SELECT body,created_at FROM daylogs WHERE user_id=? AND ("+where(['body'])+") ORDER BY created_at DESC LIMIT 12").bind(u.id,...values(['body'])).all(),
  c.env.DB.prepare("SELECT title,body,updated_at,CASE WHEN workspace_id IS NULL THEN 'personal' ELSE 'workspace' END AS context_scope FROM context_entries WHERE user_id=?"+(wid?" AND (workspace_id IS NULL OR workspace_id=?)":"")+" AND ("+where(['title','body'])+") ORDER BY updated_at DESC LIMIT 20").bind(...scopedValues,...values(['title','body'])).all(),
  c.env.DB.prepare("SELECT title,body,record_type,updated_at FROM workspace_records WHERE user_id=?"+(wid?" AND workspace_id=?":"")+" AND ("+where(['title','body'])+") ORDER BY updated_at DESC LIMIT 15").bind(...(wid?[u.id,wid]:[u.id]),...values(['title','body'])).all(),
  c.env.DB.prepare("SELECT title,description,frequency,weekdays,scheduled_time,active,updated_at,workspace_id FROM routines WHERE user_id=?"+workspaceScope+" AND ("+where(['title','description'])+") ORDER BY active DESC,title LIMIT 15").bind(...scopedValues,...values(['title','description'])).all(),
  c.env.DB.prepare("SELECT title,description,status,target_date,created_at,workspace_id FROM projects WHERE user_id=?"+workspaceScope+" AND ("+where(['title','description'])+") ORDER BY created_at DESC LIMIT 15").bind(...scopedValues,...values(['title','description'])).all()
 ]);
 const relationshipStop=new Set(['about','above','after','again','also','and','are','because','been','before','being','between','both','could','did','does','doing','done','each','from','have','having','here','into','just','more','most','other','our','over','same','should','some','such','than','that','their','them','then','there','these','they','this','those','through','under','until','very','was','were','what','when','where','which','while','will','with','would','your']);
 const relationshipTokens=(value:string)=>[...new Set((value.toLowerCase().match(/[a-z0-9]{3,}/g)||[]).filter((x:string)=>!relationshipStop.has(x)))];
 const related:any[]=[];
 for(const context of contexts.results||[]){
  const base=relationshipTokens(String(context.title||'')+' '+String(context.body||''));
  if(base.length<2)continue;
  const candidates:any[]=[
   ...(tasks.results||[]).map((x:any)=>({...x,kind:'task',text:[x.title,x.details].filter(Boolean).join(' ')})),
   ...(projects.results||[]).map((x:any)=>({...x,kind:'project',text:[x.title,x.description].filter(Boolean).join(' ')})),
   ...(routines.results||[]).map((x:any)=>({...x,kind:'routine',text:[x.title,x.description].filter(Boolean).join(' ')})),
   ...(records.results||[]).map((x:any)=>({...x,kind:'record',text:[x.title,x.body].filter(Boolean).join(' ')}))
  ];
  for(const item of candidates){
   if(context.workspace_id&&item.workspace_id&&context.workspace_id!==item.workspace_id)continue;
   const shared=base.filter((term:string)=>relationshipTokens(item.text||'').includes(term));
   if(shared.length<2)continue;
   related.push({contextTitle:context.title,itemTitle:item.title,kind:item.kind,status:item.status||null,plannedDate:item.planned_date||item.target_date||null,sharedTerms:shared.slice(0,5)});
  }
 }
 const relatedUnique:any[]=[],relatedSeen=new Set<string>();
 for(const link of related){const key=link.kind+':'+link.itemTitle+':'+link.contextTitle;if(relatedSeen.has(key))continue;relatedSeen.add(key);relatedUnique.push(link);if(relatedUnique.length>=20)break;}
 const results={tasks:tasks.results,daylogs:logs.results,context:contexts.results,records:records.results,routines:routines.results,projects:projects.results,related:relatedUnique};
 const count=Object.values(results).reduce((n:any,items:any)=>n+items.length,0);
 return c.json({question,searchTerms:terms,results,message:count?'I found matching records across your Personal OS. Check each record and its status before treating it as completed.':'I could not find a matching record. That does not prove it did not happen, it means Personal OS has no matching record yet.'});
});



app.post('/api/voice/transcribe',async(c)=>{
 const u=await requireUser(c);if(!u)return c.json({error:'Unauthorized'},401);
 if(!c.env.AI)return c.json({error:'Voice transcription is not available right now.'},503);
 try{
  const form=await c.req.formData();const audio=form.get('audio');
  if(!(audio instanceof File)||!audio.size)return c.json({error:'Record some audio before transcribing.'},400);
  if(audio.size>12*1024*1024)return c.json({error:'This recording is too large. Please record a shorter note.'},413);
  const bytes=new Uint8Array(await audio.arrayBuffer());let binary='';
  for(let i=0;i<bytes.length;i+=0x8000)binary+=String.fromCharCode(...bytes.subarray(i,Math.min(i+0x8000,bytes.length)));
  const prompt=String(form.get('prompt')||'').slice(0,700);
  const result=await c.env.AI.run('@cf/openai/whisper-large-v3-turbo',{
   audio:btoa(binary),task:'transcribe',initial_prompt:prompt||'Transcribe the speaker accurately in their original language. Preserve names and details. Do not summarise.',condition_on_previous_text:false,beam_size:5
  });
  const text=String(result?.text||'').trim();
  if(!text)return c.json({error:'No clear speech was detected. Try again in a quieter place and speak close to the microphone.'},422);
  return c.json({text,wordCount:Number(result?.word_count||text.split(/\s+/).length)});
 }catch(error:any){
  const message=String(error?.message||'');
  return c.json({error:message.includes('limit')||message.includes('quota')?'The free daily voice transcription allowance has been reached. Try again after the daily reset.':'Voice transcription failed. Please try again.'},503);
 }
});

app.all('*',(c)=>c.env.ASSETS.fetch(c.req.raw));
export default app;
