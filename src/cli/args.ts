import type { ActorType } from "../shared/types.js";

const BOOLEAN_FLAGS = new Set([
  "json",
  "help",
  "version",
  "all",
  "resolve",
  "force",
  "dry-run",
  "preview",
  "fit-sections",
  "archive-omitted",
  "active",
  "applies-everywhere",
  "archived",
  "include-archived",
  "permanent",
  "unlink",
]);

export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      let key: string;
      let val: string | boolean;
      if (eq !== -1) {
        key = token.slice(2, eq);
        const rawVal = token.slice(eq + 1);
        if (BOOLEAN_FLAGS.has(key)) {
          const lower = rawVal.trim().toLowerCase();
          if (lower === "true") val = true;
          else if (lower === "false") val = false;
          else throw new Error(`Flag --${key} must be "true" or "false" (got "${rawVal}")`);
        } else {
          val = rawVal;
        }
      } else {
        key = token.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          const next = argv[i + 1];
          const nextLower = next !== undefined ? next.trim().toLowerCase() : "";
          if (nextLower === "true" || nextLower === "false") {
            val = nextLower === "true";
            i++;
          } else if (
            nextLower === "0" ||
            nextLower === "1" ||
            nextLower === "yes" ||
            nextLower === "no" ||
            nextLower === "on" ||
            nextLower === "off"
          ) {
            throw new Error(`Flag --${key} must be "true" or "false" (got "${next}")`);
          } else {
            val = true;
          }
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith("--")) {
            val = next;
            i++;
          } else {
            throw new Error(`Flag --${key} requires a value`);
          }
        }
      }
      if (BOOLEAN_FLAGS.has(key)) {
        if (key in flags && flags[key] !== val) {
          throw new Error(`Conflicting values for boolean flag --${key}`);
        }
        flags[key] = val;
      } else if (key in flags) {
        const existing = flags[key];
        if (Array.isArray(existing)) existing.push(String(val));
        else flags[key] = [String(existing), String(val)];
      } else {
        flags[key] = val;
      }
    } else if (token.startsWith("-") && token.length === 2) {
      const shortMap: Record<string, string> = {
        p: "project",
        g: "page",
        s: "section",
        t: "title",
        m: "body",
        j: "json",
        h: "help",
        v: "version",
        V: "version",
      };
      const key = shortMap[token[1]] || token[1];
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags[key] = next;
          i++;
        } else {
          throw new Error(`Flag -${token[1]} (--${key}) requires a value`);
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

export function getStr(flags: ParsedArgs["flags"], ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = flags[k];
    if (typeof v === "string") return v;
    if (Array.isArray(v) && v.length > 0) return v[v.length - 1];
  }
  return undefined;
}

export function getStrList(flags: ParsedArgs["flags"], ...keys: string[]): string[] {
  const out: string[] = [];
  for (const k of keys) {
    const v = flags[k];
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) out.push(...v);
  }
  return out;
}

export function getBool(flags: ParsedArgs["flags"], ...keys: string[]): boolean {
  return keys.some((k) => {
    const v = flags[k];
    if (v === true || v === "true") return true;
    if (Array.isArray(v)) return v.some((item) => item === "true");
    return false;
  });
}

export function getActor(flags: ParsedArgs["flags"]): { actor: string; actorType: ActorType } {
  const actor = getStr(flags, "author", "actor") || process.env.PINBOARD_ACTOR || "AI";
  const rawType = getStr(flags, "actor-type") || process.env.PINBOARD_ACTOR_TYPE;
  const actorType: ActorType =
    rawType === "human" || rawType === "ai"
      ? rawType
      : actor.toLowerCase() === "you" || actor.toLowerCase() === "human"
        ? "human"
        : "ai";
  return { actor, actorType };
}
