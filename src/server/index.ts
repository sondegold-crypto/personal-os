import { Hono } from 'hono';
import { createAuth } from './auth';

type D1Result = { meta: { changes: number } };
type D1Rows = { results: Record<string, unknown>[] };
type D1Statement = {
  bind(...values: unknown[]): D1Statement;
  all(): Promise<D1Rows>;
  run(): Promise<D1Result>;
};
type D1Binding = { prepare(query: string): D1Statement };
type AssetBinding = { fetch(request: Request): Promise<Response> };
type Env = { DB: D1Binding; BETTER_AUTH_SECRET: string; ASSETS: AssetBinding };
const app = new Hono<{ Bindings: Env }>();

// Safe deployment diagnostic. Reports configuration state, never secret values.
app.get('/api/health', async (c) => {
  const secretConfigured = typeof c.env.BETTER_AUTH_SECRET === 'string' && c.env.BETTER_AUTH_SECRET.length >= 32;
  try {
    const { results } = await c.env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('user', 'session', 'account', 'verification', 'workspaces', 'tasks', 'daylogs')"
    ).all();
    const tables = results.map((row) => String(row.name));
    const required = ['user', 'session', 'account', 'verification', 'workspaces', 'tasks', 'daylogs'];
    const missingTables = required.filter((name) => !tables.includes(name));
    return c.json({
      ok: secretConfigured && missingTables.length === 0,
      secretConfigured,
      databaseConnected: true,
      missingTables
    });
  } catch {
    return c.json({
      ok: false,
      secretConfigured,
      databaseConnected: false,
      missingTables: ['database check failed']
    }, 503);
  }
});

app.on(['GET', 'POST'], '/api/auth/*', (c) => {
  const auth = createAuth(c.env.DB, c.env.BETTER_AUTH_SECRET, new URL(c.req.url).origin);
  return auth.handler(c.req.raw);
});

async function currentUser(c: any) {
  const auth = createAuth(c.env.DB, c.env.BETTER_AUTH_SECRET, new URL(c.req.url).origin);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  return session?.user ?? null;
}

app.get('/api/me', async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ user: null });
  return c.json({ user: { id: user.id, name: user.name, email: user.email } });
});

app.get('/api/workspaces', async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: 'Unauthorized' }, 401);
  const { results } = await c.env.DB.prepare('SELECT id, name, color FROM workspaces WHERE user_id = ? ORDER BY created_at').bind(user.id).all();
  return c.json({ workspaces: results });
});
app.post('/api/workspaces', async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: 'Unauthorized' }, 401);
  const body = await c.req.json<{ name?: string; color?: string }>();
  const name = body.name?.trim();
  if (!name || name.length > 60) return c.json({ error: 'Enter a workspace name under 60 characters.' }, 400);
  const id = crypto.randomUUID();
  await c.env.DB.prepare('INSERT INTO workspaces (id, user_id, name, color) VALUES (?, ?, ?, ?)').bind(id, user.id, name, body.color || '#4A6444').run();
  return c.json({ workspace: { id, name, color: body.color || '#4A6444' } }, 201);
});
app.get('/api/tasks', async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: 'Unauthorized' }, 401);
  const { results } = await c.env.DB.prepare('SELECT id, title, details, status, priority, planned_date, hard_deadline, workspace_id FROM tasks WHERE user_id = ? ORDER BY CASE WHEN planned_date IS NULL THEN 1 ELSE 0 END, planned_date, created_at DESC').bind(user.id).all();
  return c.json({ tasks: results });
});
app.post('/api/tasks', async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: 'Unauthorized' }, 401);
  const body = await c.req.json<{ title?: string; details?: string; plannedDate?: string; workspaceId?: string; priority?: string }>();
  const title = body.title?.trim();
  if (!title || title.length > 240) return c.json({ error: 'Enter a task title under 240 characters.' }, 400);
  const id = crypto.randomUUID();
  await c.env.DB.prepare('INSERT INTO tasks (id, user_id, title, details, planned_date, workspace_id, priority) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, user.id, title, body.details || null, body.plannedDate || null, body.workspaceId || null, body.priority || 'medium').run();
  return c.json({ task: { id, title, details: body.details || '', planned_date: body.plannedDate || null, workspace_id: body.workspaceId || null, status: 'not_started', priority: body.priority || 'medium' } }, 201);
});
app.patch('/api/tasks/:id', async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: 'Unauthorized' }, 401);
  const body = await c.req.json<{ status?: string; title?: string; plannedDate?: string | null }>();
  const updates: string[] = []; const values: unknown[] = [];
  if (body.status && ['not_started','in_progress','halfway','waiting','completed','cancelled'].includes(body.status)) { updates.push('status = ?'); values.push(body.status); }
  if (typeof body.title === 'string' && body.title.trim()) { updates.push('title = ?'); values.push(body.title.trim().slice(0,240)); }
  if (body.plannedDate !== undefined) { updates.push('planned_date = ?'); values.push(body.plannedDate); }
  if (!updates.length) return c.json({ error: 'No valid changes supplied.' }, 400);
  updates.push('updated_at = CURRENT_TIMESTAMP');
  values.push(c.req.param('id'), user.id);
  const result = await c.env.DB.prepare(`UPDATE tasks SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`).bind(...values).run();
  if (!result.meta.changes) return c.json({ error: 'Task not found.' }, 404);
  return c.json({ ok: true });
});
app.delete('/api/tasks/:id', async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: 'Unauthorized' }, 401);
  await c.env.DB.prepare('DELETE FROM tasks WHERE id = ? AND user_id = ?').bind(c.req.param('id'), user.id).run();
  return c.json({ ok: true });
});
app.post('/api/daylogs', async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: 'Unauthorized' }, 401);
  const body = await c.req.json<{ body?: string }>();
  const entry = body.body?.trim();
  if (!entry) return c.json({ error: 'Write or dictate what happened today.' }, 400);
  const suggestions = entry.split(/[.!?\n]+/).map((line) => line.trim()).filter(Boolean).map((line) => ({ text: line, action: 'review', approved: false }));
  const id = crypto.randomUUID();
  await c.env.DB.prepare('INSERT INTO daylogs (id, user_id, body, suggestions_json) VALUES (?, ?, ?, ?)').bind(id, user.id, entry, JSON.stringify(suggestions)).run();
  return c.json({ id, suggestions, message: 'Suggestions are drafts. Review and approve them before making task changes.' }, 201);
});

app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw));
export default app;