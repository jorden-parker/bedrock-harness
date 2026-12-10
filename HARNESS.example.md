# Project instructions for the harness

Copy this file to your project root as `HARNESS.md` and edit it. The agent reads it at the start of every session.

## Stack
- React 19 + TypeScript, built with Vite
- Styling: Tailwind CSS (use the theme tokens in `tailwind.config.ts`, no arbitrary hex colors)
- Routing: React Router (routes live in `src/routes/`)
- Data fetching: TanStack Query, API clients in `src/api/`
- Tests: Vitest + Testing Library, next to the component as `*.test.tsx`

## Conventions
- One component per file, named exports, `PascalCase.tsx`
- Shared UI components live in `src/components/ui/`
- Prefer composition over props explosions; keep components under ~150 lines
- Every interactive element needs a visible focus style and an accessible name

## Commands
- Package manager: pnpm
- Type check: `pnpm typecheck`
- Lint: `pnpm lint`
- Tests: `pnpm test --run`

## Don't
- Don't add new dependencies without asking
- Don't edit files in `src/generated/`
