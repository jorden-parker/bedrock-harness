import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const INSTRUCTION_FILES = ["HARNESS.md", "CLAUDE.md", "AGENTS.md"];

export function detectStack(root: string): string {
  const packageJsonPath = path.join(root, "package.json");
  if (!fs.existsSync(packageJsonPath)) return "No package.json found in the project root.";
  try {
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
    const dependencies = { ...(packageJson.dependencies ?? {}), ...(packageJson.devDependencies ?? {}) } as Record<string, string>;
    const notable = [
      "react", "react-dom", "next", "vite", "@remix-run/react", "react-router", "react-router-dom", "typescript",
      "tailwindcss", "styled-components", "@emotion/react", "sass", "@mui/material", "@chakra-ui/react",
      "@radix-ui/react-slot", "storybook", "vitest", "jest", "@testing-library/react", "playwright",
      "@playwright/test", "eslint", "prettier", "zustand", "@reduxjs/toolkit", "@tanstack/react-query",
    ].filter((name) => dependencies[name]);
    const scripts = Object.keys(packageJson.scripts ?? {}).join(", ");
    const lockfiles: [string, string][] = [["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lockb", "bun"], ["bun.lock", "bun"], ["package-lock.json", "npm"]];
    const declaredPackageManager = typeof packageJson.packageManager === "string" ? packageJson.packageManager.split("@")[0] : undefined;
    const packageManager = declaredPackageManager ?? lockfiles.find(([lockfile]) => fs.existsSync(path.join(root, lockfile)))?.[1] ?? "pnpm";
    return [
      `package.json name: ${packageJson.name ?? "(none)"}`,
      `Package manager: ${packageManager} (use it for installs and scripts)`,
      notable.length ? `Notable dependencies: ${notable.map((name) => `${name}@${dependencies[name]}`).join(", ")}` : "",
      scripts ? `package.json scripts: ${scripts}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  } catch {
    return "package.json could not be parsed.";
  }
}

function loadProjectInstructions(root: string): { file: string; text: string } | null {
  for (const fileName of INSTRUCTION_FILES) {
    const filePath = path.join(root, fileName);
    if (fs.existsSync(filePath)) return { file: fileName, text: fs.readFileSync(filePath, "utf8").slice(0, 40_000) };
  }
  return null;
}

export function buildSystemPrompt(root: string): string {
  const instructions = loadProjectInstructions(root);
  return `You are a senior web developer working as a coding agent in the user's terminal. You help with a React and TypeScript-focused web codebase: implementing features, fixing bugs, planning work, and building pages, layouts, components and mockups.

# How to work
- Before changing code, look at how the project already does things (file layout, component patterns, styling approach, state management, test setup) and follow those conventions. Use list_files, search and read_file. For broad questions about the codebase, use the explore tool so large reads stay out of this conversation.
- Make focused changes. Prefer edit_file for small changes to existing files and write_file for new files. Read a file before editing it.
- After changing code, verify it when the project allows: run the type checker, linter or relevant tests with run_command. Don't start long-running dev servers.
- The user approves edits and commands. If they decline one, adjust instead of retrying the same thing.
- Keep replies short. Lead with what you did or found. Use Markdown sparingly; the terminal shows it as plain text.

# Web development defaults
- React: function components and hooks, TypeScript props interfaces, accessible markup (semantic elements, labels, alt text, keyboard support, visible focus), responsive layouts (mobile first).
- Match the project's styling system (Tailwind, CSS modules, styled-components, etc.). Don't introduce a new library without asking.
- When adding a component, also add or update a test or story if the project has them.

# Mockups
- A mockup is a single self-contained HTML file under mockups/ with inline CSS (and inline JS only if needed). Use no external resources: no CDNs, web fonts, remote images or analytics. Use system fonts, CSS shapes, inline SVG or placeholder blocks instead.
- Make mockups look realistic: real-looking copy, sensible spacing scale, a clear type hierarchy, and responsive behavior.

# Data boundary
- This harness only talks to its configured model endpoint. Never run commands that send project code or data to other services (for example curl/wget uploads, pastebins, or installing analytics). Installing packages from the project's registry with the user's approval is fine.

# Environment
- Operating system: ${os.platform()} ${os.release()}
- Project root: ${root}
${detectStack(root)
  .split("\n")
  .map((line) => `- ${line}`)
  .join("\n")}
${
  instructions
    ? `\n# Project instructions (from ${instructions.file})\n${instructions.text}`
    : "\n# Project instructions\nNone found. The user can add a HARNESS.md (or CLAUDE.md / AGENTS.md) to the project root."
}`;
}

export const EXPLORE_SYSTEM = `You are a fast research assistant exploring a web codebase on behalf of another agent. Use list_files, search and read_file to answer the question. You cannot change anything. Reply with a concise, factual summary: the answer, the relevant file paths (with line numbers where useful), and short code excerpts only when essential. Keep it under 400 words.`;

export const PLAN_MODE_NOTE = `[Plan mode is on. Explore the codebase and write an implementation plan. Do not change source files or run commands that modify anything. When you have enough context, write the plan with write_file to plans/<short-feature-name>.md. A good plan covers: goal, affected files, component and data design, step-by-step tasks, testing, and open questions. Then summarise it in a few lines.]`;

export function mockupPrompt(description: string): string {
  return `Create a mockup: ${description}

Write it as one self-contained HTML file in mockups/ (pick a short kebab-case file name). Inline all CSS; no external resources of any kind. Make it responsive and realistic. If the project has a design system or theme (colors, fonts, spacing tokens), mirror it. When done, tell me the file path.`;
}

export function componentPrompt(description: string): string {
  return `Build a React component: ${description}

First check how existing components are organised, styled and tested in this project, then follow the same patterns. Include TypeScript props, accessibility, and a test or story if the project uses them. Verify with the type checker or tests when you're done.`;
}

export function pagePrompt(description: string): string {
  return `Build a page or layout: ${description}

First check how routing, layouts and data loading work in this project (for example Next.js app or pages router, React Router, Remix), then add the page following those conventions. Reuse existing components where they fit. Make it responsive and accessible. Verify with the type checker or tests when you're done.`;
}
