import { existsSync, readFileSync, renameSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ROLE_IDS, CHARACTERS, ACCENTS, MODEL_CHOICES, type ModelChoice, type Accent, type AgentsMode, type Look, type Project, type RepoDetection, type RoleId } from '@office/shared';
import { ValidationError, NotFoundError } from './errors';

export { ValidationError, NotFoundError };

const PALETTES = ['a', 'b', 'c'] as const;
const ALL_LOOKS: Look[] = PALETTES.flatMap(palette => CHARACTERS.map(character => ({ character, palette })));

export interface ProjectInput { name: string; folder: string; accent: Accent; team: RoleId[]; agentsMode?: AgentsMode }
export interface ProjectPatch { name?: string; accent?: Accent; team?: RoleId[]; agentsMode?: AgentsMode; model?: ModelChoice; autopilot?: boolean; direct?: boolean }
export const AGENTS_MODES: AgentsMode[] = ['claude', 'simulated'];
const checkMode = (m: unknown): AgentsMode => {
  if (!AGENTS_MODES.includes(m as AgentsMode)) throw new ValidationError(`Unknown agents mode: ${String(m)}`);
  return m as AgentsMode;
};
const checkModel = (m: unknown): ModelChoice => {
  if (!MODEL_CHOICES.includes(m as ModelChoice)) throw new ValidationError(`model must be one of ${MODEL_CHOICES.join(', ')}`);
  return m as ModelChoice;
};
/** Runs after validation and before anything is persisted; throwing aborts the change. */
export type BeforeSave = (p: Project) => void;

/** Owner-typed folder: trims, strips surrounding quotes (Windows "Copy as path"), must be absolute; returned resolved. */
export function normalizeFolder(raw: unknown): string {
  if (typeof raw !== 'string') throw new ValidationError('Folder is required');
  let f = raw.trim();
  const m = /^(["'])(.*)\1$/.exec(f);
  if (m) f = m[2].trim();
  if (!f) throw new ValidationError('Folder is required');
  if (!isAbsolute(f)) throw new ValidationError(`Folder must be an absolute path: ${f}`);
  return resolve(f);
}

/** Records what git detection found on the project (repos only for a multi-repo folder). */
export function applyGit(p: Project, d: RepoDetection): void {
  p.gitKind = d.kind;
  if (d.kind === 'multi') p.repos = d.repos.map(r => ({ ...r }));
  else delete p.repos;
}

const checkName = (n: unknown): string => {
  if (typeof n !== 'string' || !n.trim()) throw new ValidationError('Name is required');
  return n.trim();
};

export class ProjectStore {
  private projects: Project[] = [];
  constructor(private file: string) {
    if (existsSync(file)) this.projects = JSON.parse(readFileSync(file, 'utf8')).projects ?? [];
    // M1 projects predate agentsMode: they run real agents (the M2 default)
    for (const p of this.projects) p.agentsMode ??= 'claude';
    // offices saved before removals compacted the slots: close any gap now
    if (this.compact().length) this.save();
  }

  list(): Project[] { return [...this.projects].sort((a, b) => a.slot - b.slot); }
  get(id: string): Project | undefined { return this.projects.find(p => p.id === id); }

  add(input: ProjectInput, beforeSave?: BeforeSave): Project {
    const name = checkName(input.name);
    const folder = normalizeFolder(input.folder);
    if (!existsSync(folder)) throw new ValidationError(`Folder not found: ${folder}`);
    if (!statSync(folder).isDirectory()) throw new ValidationError(`Not a folder: ${folder}`);
    const accent = this.checkAccent(input.accent);
    const team = this.checkTeam(input.team);
    const agentsMode = input.agentsMode === undefined ? 'claude' : checkMode(input.agentsMode);
    const used = new Set(this.projects.map(p => p.slot));
    let slot = 0; while (used.has(slot)) slot++;
    const looks = {} as Record<RoleId, Look>;
    const taken: Look[] = [];
    for (const r of ROLE_IDS) { looks[r] = this.nextLook(taken); taken.push(looks[r]); }
    const p: Project = { id: randomUUID(), name, folder, accent, team, slot, looks, createdAt: new Date().toISOString(), agentsMode };
    beforeSave?.(p);
    this.projects.push(p);
    this.save();
    return p;
  }

  /** Mutates the stored project in place (running tickets hold the same object and see the new team). */
  update(id: string, patch: ProjectPatch, beforeSave?: BeforeSave): Project {
    const p = this.get(id); if (!p) throw new NotFoundError(id);
    const next: Project = { ...p };
    if (patch.name !== undefined) next.name = checkName(patch.name);
    if (patch.accent !== undefined) next.accent = this.checkAccent(patch.accent);
    if (patch.team !== undefined) next.team = this.checkTeam(patch.team);
    if (patch.agentsMode !== undefined) next.agentsMode = checkMode(patch.agentsMode);
    if (patch.model !== undefined) next.model = checkModel(patch.model);
    if (patch.autopilot !== undefined) {
      if (typeof patch.autopilot !== 'boolean') throw new ValidationError('autopilot must be true or false');
      next.autopilot = patch.autopilot;
    }
    if (patch.direct !== undefined) {
      if (typeof patch.direct !== 'boolean') throw new ValidationError('direct must be true or false');
      next.direct = patch.direct;
    }
    beforeSave?.(next);
    Object.assign(p, next);
    for (const k of Object.keys(p) as (keyof Project)[]) if (!(k in next)) delete p[k];
    this.save();
    return p;
  }

  /** Ticket-start re-detection: store the result; returns the project when it changed. */
  setGit(id: string, d: RepoDetection): Project | undefined {
    const p = this.get(id);
    if (!p) return undefined;
    const before = JSON.stringify([p.gitKind, p.repos]);
    applyGit(p, d);
    if (JSON.stringify([p.gitKind, p.repos]) === before) return undefined;
    this.save();
    return p;
  }

  /** Removes the project and closes the gap it leaves: returns the projects whose slot (room) moved up. */
  remove(id: string): Project[] {
    if (!this.get(id)) throw new NotFoundError(id);
    this.projects = this.projects.filter(p => p.id !== id);
    const moved = this.compact();
    this.save();
    return moved;
  }

  /** Slots 0..n-1 in the current order (no empty room in the building); returns the projects that moved. */
  private compact(): Project[] {
    const moved: Project[] = [];
    [...this.projects].sort((a, b) => a.slot - b.slot).forEach((p, i) => { if (p.slot !== i) { p.slot = i; moved.push(p); } });
    return moved;
  }

  private checkAccent(a: Accent): Accent {
    if (!ACCENTS.includes(a)) throw new ValidationError(`Unknown accent: ${a}`);
    return a;
  }
  private checkTeam(team: RoleId[] = []): RoleId[] {
    if (!Array.isArray(team)) throw new ValidationError('Team must be a list of roles');
    for (const r of team) if (!ROLE_IDS.includes(r)) throw new ValidationError(`Unknown role: ${r}`);
    return ROLE_IDS.filter(r => r === 'pm' || team.includes(r));
  }
  /** Least-used look across all projects plus `extra` (the looks already picked for the project being added). */
  private nextLook(extra: Look[] = []): Look {
    const counts = new Map<string, number>();
    const all = [...this.projects.flatMap(p => Object.values(p.looks)), ...extra];
    for (const l of all) { const k = `${l.character}/${l.palette}`; counts.set(k, (counts.get(k) ?? 0) + 1); }
    let best = ALL_LOOKS[0], bestN = Infinity;
    for (const l of ALL_LOOKS) { const n = counts.get(`${l.character}/${l.palette}`) ?? 0; if (n < bestN) { best = l; bestN = n; } }
    return { ...best };
  }
  private save() {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file + '.tmp', JSON.stringify({ projects: this.projects }, null, 2));
    renameSync(this.file + '.tmp', this.file);
  }
}
