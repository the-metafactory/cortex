import type { Database } from "bun:sqlite";
import { z } from "zod";
import { ancestorIndex, collectLeaves } from "../../../balance";
import { runCommand } from "../common/spawn";
import { loadBalanceState } from "./balance-store";
import { configuredState } from "./balance-sync";
import type { DeskOptions } from "./compose";
import { GITHUB_REF_PREFIX, GRAPH_NODE_LIMIT, graphRepositoryTickedAt, type GraphRepositoryRunner } from "./graph-repositories";
import { discoveryHash, discoveryPage, discoveryPath, discoveryRepository, type DiscoveryPage } from "./portfolio-discovery";

const query = `query($owner:String!,$name:String!,$after:String){
  repository(owner:$owner,name:$name){
    nameWithOwner issues(first:${GRAPH_NODE_LIMIT},after:$after,orderBy:{field:CREATED_AT,direction:ASC}){
      pageInfo{hasNextPage endCursor}
      nodes{number title state parent{number repository{nameWithOwner}}
        labels(first:100){nodes{name} pageInfo{hasNextPage}}}
    }
  }
}`;
const number = z.int().positive();
const forgePage = z.object({
  errors: z.array(z.never()).optional(),
  data: z.object({ repository: z.object({
    nameWithOwner: z.string(),
    issues: z.object({
      pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
      nodes: z.array(z.object({
        number, title: z.string(), state: z.enum(["OPEN", "CLOSED"]),
        parent: z.object({ number, repository: z.object({ nameWithOwner: z.string() }) }).nullable(),
        labels: z.object({ nodes: z.array(z.object({ name: z.string() })).max(100), pageInfo: z.object({ hasNextPage: z.boolean() }) }),
      })).max(GRAPH_NODE_LIMIT),
    }),
  }) }),
});

export function discoveryStamp(db: Database, desk: DeskOptions, source: string) {
  if (source === "desk") return desk.areas.length ? discoveryHash(desk.areas) : null;
  if (!discoveryRepository.safeParse(source).success) return null;
  const enabledAt = graphRepositoryTickedAt(db, source);
  return enabledAt === null ? null : String(enabledAt);
}

function localPage(db: Database, desk: DeskOptions, stamp: string, observedAt: number) {
  const state = loadBalanceState(db);
  if (!state) return;
  const { outline } = configuredState(state, desk);
  const parents = ancestorIndex(outline);
  let partial = false;
  const rows = outline.children.flatMap(area => area.children.flatMap(collectLeaves)).map(leaf => {
    const titles = parents.get(leaf.id)?.slice(1).map(node => node.title) ?? [];
    let prefix = "";
    for (const title of titles) {
      const candidate = prefix ? prefix + "/" + title : title;
      if (title.includes("/") || !discoveryPath.safeParse(candidate).success) {
        partial = true;
        break;
      }
      prefix = candidate;
    }
    const paths = prefix ? [prefix] : [];
    return { key: discoveryHash(["task", leaf.id]), title: leaf.title, completed: !!leaf.done, paths, labels: [], parent: null };
  });
  if (new Set(rows.map(item => item.key)).size !== rows.length) return;
  return discoveryPage.parse({ source: "desk", stamp, observedAt, partial, cursor: null, rows });
}

const bounded: GraphRepositoryRunner = (argv, timeout) =>
  runCommand(argv, timeout, undefined, undefined, true, { maxOutputBytes: 2 * 1024 * 1024 });

export async function loadDiscoveryPage(db: Database, desk: DeskOptions, source: string, observedAt: number,
  run: GraphRepositoryRunner = bounded, previous?: Pick<DiscoveryPage, "source" | "stamp" | "partial" | "cursor">): Promise<DiscoveryPage | undefined> {
  const stamp = discoveryStamp(db, desk, source);
  if (!stamp || (previous && (previous.source !== source || previous.stamp !== stamp || !previous.cursor))) return;
  try {
    if (source === "desk") return localPage(db, desk, stamp, observedAt);
    const repo = source.slice(GITHUB_REF_PREFIX.length);
    const [owner, name] = repo.split("/");
    if (!owner || !name) return;
    const args = ["gh", "api", "--hostname", "github.com", "graphql", "-f", "query=" + query, "-f", "owner=" + owner, "-f", "name=" + name];
    if (previous?.cursor) args.push("-f", "after=" + previous.cursor);
    const reply = await run(args, 10_000);
    if (reply.code !== 0 || reply.signal !== null || discoveryStamp(db, desk, source) !== stamp) return;
    const { nameWithOwner, issues } = forgePage.parse(JSON.parse(reply.stdout)).data.repository;
    if (nameWithOwner !== repo) return;
    const { endCursor, hasNextPage } = issues.pageInfo;
    if (hasNextPage && (!endCursor || endCursor === previous?.cursor)) return;
    const rows = new Map<string, DiscoveryPage["rows"][number]>();
    let partial = previous?.partial ?? false;
    for (const item of issues.nodes) {
      const key = String(item.number);
      const labels = item.labels.nodes.map(label => label.name);
      const hints = labels.filter(label => label.startsWith("path:")).map(label => label.slice(5));
      const paths = hints.filter(path => discoveryPath.safeParse(path).success);
      const parent = item.parent?.repository.nameWithOwner === repo ? String(item.parent.number) : null;
      const unknownParent = item.parent !== null && parent === null &&
        !discoveryRepository.safeParse(GITHUB_REF_PREFIX + item.parent.repository.nameWithOwner).success;
      partial ||= hints.length !== paths.length || item.labels.pageInfo.hasNextPage || unknownParent;
      rows.set(key, { key, title: item.title, parent, labels, paths, completed: item.state === "CLOSED" });
    }
    const cursor = hasNextPage ? endCursor : null;
    return discoveryPage.parse({ source, stamp, observedAt, partial, cursor, rows: [...rows.values()] });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return;
  }
}
