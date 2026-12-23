# Personal OS, Cloudflare foundation

This repository contains the first full-stack foundation for Personal OS.

## Stack
- React + Vite frontend
- Cloudflare Workers with the Cloudflare Vite plugin
- Cloudflare D1 for persistent data
- Better Auth for email/password authentication
- Hono API routes

## Important setup
1. Create the D1 database named `personal-os-db` in Cloudflare.
2. In Cloudflare dashboard, open the database overview and copy its Database ID.
3. Replace `PASTE_YOUR_D1_DATABASE_ID_HERE` in `wrangler.jsonc` with that ID.
4. Install dependencies with `npm.cmd install` in PowerShell.
5. Apply the database migration locally first: `npm.cmd run db:local`.
6. Create a local secret file named `.dev.vars` in the project root containing:

   `BETTER_AUTH_SECRET="replace-this-with-a-long-random-secret-at-least-32-characters"`

7. Start local development with `npm.cmd run dev`.

Before production deployment, set the secret with `npx wrangler secret put BETTER_AUTH_SECRET`, apply migrations to the remote D1 database with `npm.cmd run db:remote`, then deploy with `npm.cmd run deploy`.

Never commit `.dev.vars` or share your secret. The `.gitignore` excludes it.

## Current implemented foundation
- Responsive desktop and mobile application shell
- Email/password sign-up and sign-in
- User-scoped D1 task and workspace APIs
- Quick task creation, date and workspace assignment, completion and deletion
- Custom workspaces
- DayLog entry saving and editable draft suggestions

## Not implemented yet
- DayLog semantic AI interpretation and approved implementation
- Voice capture and speech recognition
- Task recurrence generation, subtasks, dependencies and reminders
- File uploads and document library
- Projects, calendar, routines, focus mode and insights
- Password reset and email verification delivery

The DayLog first pass deliberately labels its suggestions as drafts. It does not claim to understand or implement tasks with AI yet.
