# Personal OS

A responsive personal productivity system built with React, Vite, Cloudflare Workers, Cloudflare D1 and Hono.

Production app: https://personal-os.sondegold.workers.dev

## Technology

- React 19 and TypeScript
- Vite 7
- Cloudflare Workers with the Cloudflare Vite plugin
- Cloudflare D1 for persistent, user-scoped data
- Hono for API routes
- Better Auth for email/password authentication
- Cloudflare Workers AI for assisted interpretation and planning
- Browser speech recording and Cloudflare AI transcription
- Web Push with VAPID keys generated and stored in D1

## Main areas

- Overview and My Day
- Tasks, subtasks, dependencies, history and manual time entries
- Recurring routines and check-ins
- DayLog with editable suggestions for task, routine and context changes
- Life Phases for temporarily pausing activities and shifting focus
- Projects, milestones and updates
- Goals and Year Planner with quarterly goals, progress logs and reviews
- Goal links to tasks, projects and routines
- Weekly planning with saved commitments, active phases, capacity estimates and recorded activity patterns
- Calendar and workspace-specific views
- Workspaces, categories, sections, records and context
- Jotter with custom sections, autosave, archive and restore
- Life Setup and Ask OS
- Voice transcription
- Push notification preferences, device subscriptions, daily summaries and task reminders

AI-generated changes are proposals. The user reviews and approves them before the app applies them. Time and behaviour insights use recorded app data, not passive tracking of offline activity.

## Local development on Windows

Use PowerShell from the project folder.

1. Install Node.js 24 or a compatible current LTS release.
2. Install dependencies:

   `npm.cmd install`

3. Create a local `.dev.vars` file in the project root:

   ```dotenv
   BETTER_AUTH_SECRET="replace-with-a-random-secret-at-least-32-characters-long"
   ```

4. Start the local development server:

   `npm.cmd run dev`

5. Open the local URL printed by Vite.

The repository already contains the production D1 database ID in `wrangler.jsonc`. Do not replace it with a placeholder. Local D1 uses a separate local database.

## Database

Core database migrations live in `migrations/`.

Apply the migrations to the local D1 database:

`npm.cmd run db:local`

Apply migrations to the production D1 database only when intentionally deploying a schema change:

`npm.cmd run db:remote`

Several newer feature tables are created by idempotent schema helpers in the Worker when the relevant feature or health check runs. Keep those helpers and the health check in sync when adding database-backed features.

## Build and deploy

Check TypeScript and build the frontend:

`npm.cmd run build`

Deploy manually when Wrangler is authenticated:

`npx.cmd wrangler deploy`

The GitHub Actions workflow also builds and deploys on pushes to `main`. It requires these GitHub Actions repository secrets:

- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`

The Worker also needs the `BETTER_AUTH_SECRET` secret configured in Cloudflare. Set it with:

`npx.cmd wrangler secret put BETTER_AUTH_SECRET`

Do not commit `.dev.vars`, API tokens, private keys or production secrets.

## Health check

Open:

`https://personal-os.sondegold.workers.dev/api/health`

The endpoint checks that the authentication secret exists, D1 responds, and the expected core and feature tables exist. It never returns secret values. A healthy response has `ok: true`, `databaseConnected: true` and an empty `missingTables` array.

## Notifications

Web Push requires the user to enable notifications on each device. On iPhone and iPad, install the web app to the Home Screen and enable notifications from that installed app. The Worker scheduler runs every minute and checks daily schedule notifications and reminders for tasks with saved start times. Quiet hours and active Life Phase pauses are respected.

Email and WhatsApp delivery are not connected. Their preference fields do not mean messages are being sent.

## Development checks

- `npm.cmd run typecheck` checks TypeScript.
- `npm.cmd run build` runs TypeScript validation and creates the production bundle.

Review API changes for user ownership checks, input validation, date/timezone handling and compatibility with existing D1 records. Never treat an AI response as permission to mutate user data.
