// Prints "publish" when a push to main has to deploy the site, "skip" when the
// site already live has everything in it.
//
//   node scripts/publishes.mjs <owner/repo> <commit>
//
// The commit is compared with the one last deployed, not with the push before
// it: that push's own deployment may have failed, or been cancelled in the
// queue. A rebuild event from agentic-workspace can be lost the same way, and
// leaves no commit here, so one newer than the live site also means "publish".
// So does anything that cannot be looked up.

import { execFileSync } from "node:child_process";

const [repo, commit] = process.argv.slice(2);
if (!repo || !commit) {
  console.error("usage: publishes.mjs <owner/repo> <commit>");
  process.exit(2);
}

// Only files the build never reads belong here. Never list the site's own files
// instead: a new one missing from that list would not be deployed.
const unpublished = [
  /^(README|CONTRIBUTING|AGENTS)\.md$/,
  /^LICENSE-[^/]+$/,
  /^(\.editorconfig|\.gitignore|dprint\.json)$/,
  /^\.githooks\//,
  /^\.github\/workflows\/pr-health-check\.yml$/,
];

const api = async (path) => {
  const url = `${process.env.GITHUB_API_URL ?? "https://api.github.com"}/repos/${repo}/${path}`;
  const token = process.env.GH_TOKEN;
  const res = await fetch(url, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
};

// Newest first. A replaced deployment keeps "success" among its statuses, so
// the first one that has it is the live one.
async function liveDeployment() {
  for (const { id, sha } of await api("deployments?environment=github-pages")) {
    const success = (await api(`deployments/${id}/statuses`)).find((s) => s.state === "success");
    if (!success) continue;
    const run = success.log_url.match(/\/actions\/runs\/(\d+)/)?.[1];
    if (!run) throw new Error(`deployment ${id} names no workflow run`);
    return { sha, run: await api(`actions/runs/${run}`) };
  }
  throw new Error("no successful deployment found");
}

async function reason() {
  const live = await liveDeployment();

  // Not the deployment's own date: re-running a failed deploy job creates a new
  // deployment from the old build.
  const query = new URLSearchParams({
    event: "repository_dispatch",
    created: `>=${live.run.created_at}`,
    per_page: "100",
  });
  const { workflow_runs: rebuilds } = await api(`actions/workflows/site.yml/runs?${query}`);
  const missing = rebuilds.find((run) => run.id !== live.run.id);
  if (missing) return `rebuild ${missing.id} is newer than the live site`;

  const changed = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", live.sha, commit, "--"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).split("\0").filter(Boolean);
  const published = changed.find((path) => !unpublished.some((pattern) => pattern.test(path)));
  return published && `${published} differs from the live ${live.sha.slice(0, 7)}`;
}

let why;
try {
  why = await reason();
} catch (e) {
  why = `cannot compare with the live site: ${e.message.trim()}`;
}
console.error(`publishes: ${why ?? "nothing the site is built from has changed"}`);
console.log(why ? "publish" : "skip");
