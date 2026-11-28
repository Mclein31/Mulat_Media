---
type: changelog
title: Mulat Media Changelog
project: Mulat_Media_Website
tags:
  - changelog
  - history
last_updated: 2026-11-28
---

# 📜 Mulat_Media_Website — Changelog

## 2026-11-28 — Security hardening, bug fixes, accessibility & performance review
- **Added**: Per-instance sliding-window rate limiter (`lib/rate-limit.cjs`) applied to auth `POST` routes, newsroom `eligibility`, `upload`, `search`, and article mutations (`429` + `Retry-After`).
- **Hardened**: `api/newsroom.js` (strict JSON parsing, query `id`/`category`/`scope` validation, per-resource HTTP method enforcement with `Allow`, strict image URL validation, `ALLOWED_WRITE_COLUMNS` allowlist assertion, field size limits, `LIMIT 200` on list queries, `expose`-gated error masking, `X-Content-Type-Options: nosniff`), `api/auth.js` (per-route method enforcement, 64 KB `POST` body cap, `X-Content-Type-Options: nosniff`), `api/media.js` (`Content-Security-Policy: default-src 'none'; sandbox` on 200 responses), and `vercel.json` (`Strict-Transport-Security`, `Permissions-Policy`, `Cross-Origin-Opener-Policy`, `Content-Security-Policy`, and immutable cache header for `/assets/fonts/woff2/*`).
- **Fixed**: Review Queue `.btn-delete` click wiring, photo-removal preservation during article editing, and failure-vs-empty distinction in `assets/js/newsroom.js`; invalid category fallback and safe image URL checks in `assets/js/article-page.js`; non-JSON response error handling in `assets/js/backend-client.source.js` (rebuilt `assets/js/supabase-client.js`); replaced inline `onerror=` attributes with DOM listeners; `canEditAcknowledgement()` check on `acknowledgement.html`.
- **Improved (Accessibility & Performance)**: Added `.skip-link`, `<main id="main-content">`, `aria-current="page"`, and `<div class="logo">` (removing duplicate `<h1>`) across all 28 HTML pages; replaced placeholder `alt` text (`image-N`, `*-photo`) and added `fetchpriority="high"` / `loading="lazy"` + `decoding="async"` on static images; added `@media (prefers-reduced-motion: reduce)` handling in `general.css`, `index.html` preloader (with 4 s fallback), `assets/js/wordle.js` (with button types, dialog focus management, and live toast region), and `assets/js/stats-widget.js`; added ARIA attributes on submission messages and review-queue filter tabs.
- **Added**: Regression test suite in `tests/hardening.test.cjs` (34/34 tests passing).

## 2026-11-16 — Article search & npm audit review
- **Added**: Parameterized, length-capped `q` search filter (`title`, `excerpt`, `author_name`, approved articles only) in `api/newsroom.js`, `searchArticles` in `assets/js/backend-client.source.js`, and an accessible 250ms debounced search bar with loading/empty/no-results/error states on `articles.html` (`articles.css`, `assets/js/newsroom.js`).
- **Added**: API and UI regression tests in `tests/search.test.cjs`.
- **Reviewed**: All 7 low-severity `npm audit` findings (`deepmerge` → `html-to-text` → `@react-email/render` → `@react-email/components` → `@daveyplate/better-auth-ui` → `@neondatabase/auth-ui` → `@neondatabase/auth`); no non-breaking fix available, left dependencies unchanged and recorded outcomes in `TODO.md`.

## 2026-11-16 — README update, RSS feed, share bar, and reading progress
- **Changed**: Rewrote `README.md` to document the Neon Postgres, Neon Auth proxy, Cloudflare R2, and Vercel API architecture plus local build/lint/test commands.
- **Added**: RSS 2.0 feed endpoint (`api/feed.js`) serving approved articles, `/feed.xml` rewrite in `vercel.json`, and `<link rel="alternate" type="application/rss+xml">` discovery tags on public HTML pages.
- **Added**: Zero-tracker share buttons (Facebook, X, LinkedIn, Copy Link) and a top reading-progress bar on long articles (`article.html`, `articles.css`, `assets/js/article-page.js`) with ARIA attributes, keyboard accessibility, and `prefers-reduced-motion` support.
- **Added**: Regression tests in `tests/feed.test.cjs` and `tests/article-page.test.cjs`.

## 2026-11-15 — Brain cleanup
- Rewrote `PROJECT_CONTEXT.md` and `ARCHITECTURE.md` for the live Neon Postgres + Neon Auth + Cloudflare R2 backend (they still described Supabase as current). Corrected schema (no `reviews` table or `slug`; status is `pending`/`approved`), fonts (self-hosted, Source Sans 3 not Source Serif 4), and added the API, build, test and deploy layout.
- Archived verbatim: old architecture (`archive/ARCHITECTURE_supabase-era.md`), the migration status log and Supabase storage limitation (`archive/PROJECT_CONTEXT_migration-log-2026-11-02.md`), and Supabase credentials + sign-in outage notes (`archive/NOTES_supabase-era.md`).
- `DECISIONS.md`: marked the Supabase decision superseded, added status notes to the Neon decisions, and flagged dates that predate the git history.
- `TODO.md`: moved account provisioning, approved-only public reads, migration and font self-hosting to Done; added SMTP, staff verification, Supabase retirement and README items. FLOW.json validated, no changes.

## 2026-11-05 — Self-hosted fonts (from git log)
- **Changed**: All fonts self-hosted under `assets/fonts/` instead of Google Fonts (`eeb411c`).

## 2026-11-02 — Backend migration to Neon + R2 (from git log and docs)
- **Changed**: Backend moved from Supabase to Neon Postgres, Neon Auth and Cloudflare R2 behind Vercel API functions (`5c67cbb`); live in production the same day.
- **Added**: Preprovisioned staff accounts, server-side role allowlist, `/api/media` streaming, Node test suite, `npm run build` to `public/`.

## [2.1.0] — 2026-08-27 — Wordle Midnight Reset & Editorial Migration
- **Added**: Daily Wordle gameplay limit with live midnight countdown timer (`wordle.js`).
- **Added**: Editorial peer review database migration (`mulat_media_peer_review_migration.sql`) and storage bucket setup.
- **Added**: Draggable floating stats widget with live visit and like counters (`stats-widget.js`).

## [2.0.0] — 2026-08-20 — Supabase Full-Stack Integration
- **Added**: Supabase PostgreSQL database schema with profiles, articles, and reviews tables.
- **Added**: Dynamic single article reader page (`article.html`, `article-page.js`).
- **Added**: Article submission workflow (`submit-article.html`) and review queue (`review-queue.html`).

## [1.0.0] — 2026-08-15 — Initial Static Release
- **Added**: Homepage (`index.html`), category pages (`articles.html`), and member bios (`members.html`).
