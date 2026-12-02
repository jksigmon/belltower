# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Belltower — Internal School Operations Platform

Belltower is a modular, multi-school internal operations tool. Current modules:
- **PTO Management** — PTO requests, approvals, and tracking
- **Substitute Assignment** — Auto-assignment of subs based on PTO/leave requests
- **Admin Panel** — Manage students, employees, families, guardians, bus groups, access control, bulk upload/export
- **Compliance** — Volunteer agreement signing and background check tracking
- **Carline/Dismissal** — Student dismissal queue, bus groups, all-call, carline events
- **Licensure** — Staff license tracking, expiry alerts, audit log
- **Bell Schedules** (`bells`): class-change bells for classroom screens. Admin editor in `app/admin.bells.js`; the bell page is `app/bells.html` + `app/bells.js` + `bells.css`. Pages ring locally from a server-resolved timeline (`bell_timeline()` via the `bell_board` edge function) and never use the device clock or Realtime

In progress:
- **Field Trips** — Trip creation, vehicle/chaperone assignment, teacher participation, payment tracking

## Tech Stack
- **Frontend:** Vanilla HTML/CSS/JavaScript (no framework — incremental React migration planned)
- **Backend:** Supabase (PostgreSQL + Edge Functions written in Deno/TypeScript)
- **Auth:** Supabase Auth
- **Email:** Resend (via Edge Functions)
- **Hosting:** Vercel

## Build & Local Development

```bash
# Install dev dependencies (only needed once)
npm install

# Generate app/config.js from environment variables (required before serving)
npm run build
```

**Local env setup:** Create `.env.local` in the project root with:
```
SUPABASE_URL=...
SUPABASE_ANON_KEY=...
```

`npm run build` reads `.env.local` and writes `app/config.js` (auto-generated — do not manually edit or commit). In Vercel CI, the vars come from the project dashboard instead.

**Deploying edge functions:**
```bash
supabase functions deploy <function-name>
```

There is no local test runner or lint script configured.

## JS Module Architecture

All frontend pages are plain HTML importing ES modules. The admin panel follows a consistent pattern:

- **`app/admin.supabase.js`** — singleton Supabase client, imported by all other modules
- **`app/admin.core.js`** — entry point for `admin.html`; handles auth check, profile load, school module flags, and delegates to tab-specific modules
- **`app/admin.shared.js`** — shared utilities: `esc()`, `debounce()`, `getAvatarColor()`, `gradeLabel()`, `GRADE_ORDER`, `nextGrade()`, `isTerminalGrade()`, `fmtTime()`, `todayISO()`, `fmtShortDate()`, `dbError()`, `cloneSelectOptions()`, `loadSchoolConfig()`, family/bus-group cache helpers
- **`app/admin.auth.js`** — shared auth guard used at the top of every standalone page; avoids duplicating the auth-check boilerplate
- **`app/admin.directory.js`** — `createDirectory(config)` abstraction: paginates, filters, sorts, and exports any Supabase table via a declarative config object (`table`, `columns`, `query`, `augmentQuery`, `onBeforeLoad`, `exportRow`). All list views in the admin panel use this; don't build custom table logic when this fits
- **`app/admin.*.js`** — one file per admin tab/domain (e.g. `admin.students.js`, `admin.staff.js`, `admin.compliance.bg.js`)
- **`app/config.js`** — auto-generated at build time; exports `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `TEMPLATE_URL`

Non-admin pages (e.g. `pto.html`, `compliance.html`, `volunteer.html`) each have a corresponding `app/<page>.js`.

**Standalone tool pages** (e.g. `app/placement.html`) are self-contained pages with their own auth boot script. The correct pattern is:
- Wrap all boot logic in an `(async () => { ... })()` IIFE so `return` statements are valid (top-level `return` is illegal in ES modules)
- Import and call `initUserMenu(displayName)` from `app/user-menu.js` to populate the header avatar/dropdown
- Wire sign-out with `supabase.auth.signOut()` + redirect
- Use `body.admin-page` grid layout (header + `.placement-main` wrapper); avoid `fade-in` class — it requires `.admin-section.active` to become visible, which doesn't exist on standalone pages
- CSS path for `admin-ui.css` must be root-relative (`/admin-ui.css`), not relative (`admin-ui.css`)

## Auth Flow
1. User lands on `app/login.html`
2. Supabase Auth handles login
3. Redirects to `auth/callback.html` which completes the session and routes the user
4. `admin.core.js` calls `claim_or_create_profile_for_user()` (a DB function) to link the auth user to an existing employee profile or create a pending one

## Database
Full schema is in `schema.sql`. Key domains:
- Schools (multi-school) + `school_modules` (per-school feature flags)
- Employees & PTO/Leave records
- Students, Families, Guardians
- Bus Groups & Carline
- Substitute assignments
- `profiles` (links auth users to roles/schools)

**Roles:** `admin`, `staff`, `front office` (defined in `role_type` enum).

**Feature flags:** `school_modules` table controls which modules are enabled per school. Known keys: `pto`, `substitutes`, `carline`, `requests`, `licensure`, `compliance`, `required_training`, `field_trips`, `resource_docs`, `reservations`, `inventory`, `bells`. Always gate new module UI behind `currentModules['<module_key>']` in `admin.core.js`.

**Adding a new module:** whenever a new module is created, add its toggle to the Admin Panel's Schools page (`app/admin.schools.js` `MODULES` array, plus the `addMod_<key>`/`editMod_<key>` checkboxes in both the add-school and edit-school drawers in `app/admin.html`) in the same change that adds the module. A module flag that only exists in the database with no UI toggle can't be turned on or off by a superadmin.

**RLS is enabled on all tables.** Always check existing RLS policies before adding new tables or queries. Never bypass RLS without explicit discussion.

**New tables need explicit grants.** As of October 30 2026, Supabase no longer auto-grants Data API access to new tables in `public`. Any migration with `CREATE TABLE` must also `GRANT` the relevant privileges (typically `SELECT, INSERT, UPDATE, DELETE` to `authenticated` and `service_role`; add `anon` only if an RLS policy actually serves anonymous access) in the same migration, or the table is unreachable via supabase-js/PostgREST until grants are added. Existing tables keep their current grants and are unaffected.

**Database migrations:** Root-level `*.sql` files (e.g. `field-trips-migration.sql`) are ad-hoc scripts run manually against the live DB. Versioned, sequential migrations live in `supabase/migrations/` and follow the `YYYYMMDDNNNNNN_description.sql` naming pattern. New schema changes should go in `supabase/migrations/`.

## Edge Functions
All functions use the Deno runtime and `SUPABASE_SERVICE_ROLE_KEY` (bypasses RLS intentionally). Every function handles CORS preflight (`OPTIONS`) and returns JSON.

| Function | Purpose |
|---|---|
| `admin_export` | Export admin data |
| `bulk_upload_preview` | Preview bulk upload data before committing |
| `bulk_upload_commit` | Commit a previewed bulk upload |
| `bulk_upload_rollback` | Roll back a committed bulk upload |
| `export_pto_report_v2` | Export PTO reports |
| `get_pto_calendar_events_v2` | Fetch PTO events for the calendar view |
| `pto_calendar_ics` | Generate ICS calendar file for PTO events |
| `pto_decision_handler` | Handle PTO approval/denial decisions |
| `send_pto_notifications` | Send email notifications via Resend |
| `send_license_alerts` | Send licensure expiry alerts (cron-driven, threshold-based) |
| `send_license_submission_notification` | Email licensure admins when staff self-submit a new license or CEU entry pending verification |
| `send_license_verification_notification` | Email a staff member when an admin verifies (or un-verifies) one of their licenses or CEU entries. Pass `record_ids` for a bulk verify: one summary email per staff member, and the caller must have `can_manage_licensure` |
| `send_request_notification` | Email managers on a new Requests-module submission, and confirm receipt to the submitter |
| `send_request_update_notification` | Email the submitter when a manager changes a request's status or notes |
| `forward_request` | Email a request's full submission to an admin-approved destination (`request_forward_destinations`); JWT-authenticated, checks `can_action_request()`, logs to `request_forwards` and adds a line to the manager notes |
| `compliance_form_lookup` | Validate a form token and return template content |
| `compliance_form_submit` | Accept a signed agreement and auto-link to guardian |
| `compliance_form_pdf` | Generate a signed agreement PDF for download |
| `compliance_report` | Per-student compliance status; respects teacher/TA/manager scoping |
| `guardian_intake_lookup` | Validate a guardian intake token |
| `guardian_intake_submit` | Accept and persist guardian intake form submissions |
| `bell_board` | Feed for bell pages: server time plus a schedule's resolved timeline, looked up by `bell_schedules.feed_token` and cached per schedule in memory. Must stay `verify_jwt = false` (set in `supabase/config.toml`) |

## Key Reference Documents
- **`app/onboarding.html`** — Admin onboarding guide: step-by-step school setup, permissions reference table, module gates, and common pitfalls. Update this whenever permissions or module behavior changes.
- **`help.html`** — End-user help center with FAQs per feature area. Update when user-facing behavior changes.
- **`TECH_DEBT.md`** — Audit of known issues and their resolution status. One open item: `supabase/functions/.env` contains a live service-role key committed to git (deferred — requires key rotation + `git filter-repo`).

## Development Notes
- **No em dashes:** never use em dashes (—) or en dashes (–) in anything you write: UI copy, help/onboarding docs, placeholders, error messages, commit messages, comments. They read as AI-generated. Rewrite with a period, comma, colon, or parentheses instead. (Older code still contains them; leave those alone unless you're already editing that line.)
- **Multi-school:** always scope data queries by `school_id`, never return cross-school data
- **Vanilla JS:** avoid introducing framework dependencies unless explicitly discussed
- **Module-based design:** new features should be built as self-contained modules
- **`esc()`:** always use the shared `esc()` helper from `admin.shared.js` when interpolating user data into HTML strings to prevent XSS
- **`can_manage_placement`:** permission-gated (not module-gated) — shows Class Placement link in both Staff Portal and Admin Panel nav for the bearer. Year-End Promotion is separate and admin-only.
- **`admin.shared.js` utilities:** always prefer these over reinventing — `debounce()`, `GRADE_ORDER`/`nextGrade()`/`gradeLabel()`, `getAvatarColor()`, `todayISO()`, `fmtShortDate()`, `fmtTime()`, `dbError()`. Never write inline debounce or grade-order arrays in a new module.
