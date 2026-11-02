import { ENGINE_PORT } from './packaged-app';
// Wave-5 no-model skill discovery/rewrite cases for [AI GAP:agent-skill-allowlists-and-discovery]:
// a cold engine process (app restart) discovers a managed skill, and a real web-UI rewrite keeps
// category tags (top-level `tags`, `category`, Hermes `metadata.hermes.tags`, and their precedence).
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test as unverified, type Page } from '@playwright/test';
import { test, expect, API, ENGINE, ObservedApi, assertResponse, expectOwnedEngineRestart, responseFor,
  waitForApiEngineReadiness } from './feature-test';
import { listeningPid, waitForSignedIn } from './packaged-app';
import { W2Dir, w2AssertOwner, w2Fixture } from './helpers/w2-memory-shared';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const restartTitle = '[AI GAP:agent-skill-allowlists-and-discovery] after an app restart the cold engine process discovers a managed skill (content and tags) on its first catalog read @tier:no-model';
const tagsTitle = '[AI GAP:agent-skill-allowlists-and-discovery] a web-UI rewrite of managed skills keeps their top-level tags, category and Hermes metadata tags, and top-level precedence @tier:no-model';
const roundTripTitle = '[AI GAP:agent-skill-allowlists-and-discovery] a web-UI rewrite of a managed skill keeps exactly one frontmatter block, so the engine never serves the old frontmatter as skill text @tier:no-model';

type Skill = { name: string; description?: string; location: string; managed?: boolean; source?: string; tags?: string[]; content?: string };

/** Canonical, caller-owned managed skill library inside the disposable fixture (same proof as packaged-ai-private-skills). */
function skillLibrary(root: string) {
  const skillsRoot = join(root, 'opencode-config', 'skills');
  for (const dir of [root, join(root, 'opencode-config'), skillsRoot]) {
    const st = lstatSync(dir);
    expect(st.isDirectory() && !st.isSymbolicLink() && st.uid === process.getuid?.() && realpathSync(dir) === dir,
      'managed skills must remain in canonical private fixture state').toBe(true);
  }
  const file = (name: string) => join(skillsRoot, name, 'SKILL.md');
  /** The private SKILL.md, or null when absent; refuses a replaced, linked or foreign file. */
  const read = (name: string) => {
    const st = lstatSync(file(name), { throwIfNoEntry: false });
    if (!st) return null;
    expect(st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && st.uid === process.getuid?.()
      && realpathSync(file(name)) === file(name), 'refuse a replaced or foreign SKILL.md').toBe(true);
    return readFileSync(file(name), 'utf8');
  };
  /** A planted SKILL.md (a user dropping a Hermes/ClawHub-style skill into the library); never overwrites. */
  const plant = (name: string, text: string) => {
    mkdirSync(join(skillsRoot, name), { mode: 0o700 });
    writeFileSync(file(name), text, { flag: 'wx', mode: 0o600 });
  };
  /** Delete through the normal API only after re-reading this nonce in the exact private file. */
  const cleanup = async (api: ObservedApi, names: Iterable<string>, nonce: string, errors: string[]) => {
    for (const name of names) {
      try {
        const raw = read(name);
        if (raw === null) continue;
        expect(raw, 'refuse cleanup of a skill without this nonce').toContain(nonce);
        expect((await api.fetch(`/opencode/skills/${name}`, { method: 'DELETE' })).status).toBe(204);
        expect(read(name)).toBeNull();
      } catch (error) { errors.push(`${name}: ${String(error)}`); }
    }
  };
  return { file, read, plant, cleanup };
}

async function createSkill(api: ObservedApi, input: { name: string; description: string; content: string; tags: string[] }) {
  const response = await api.fetch('/opencode/skills', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input) });
  expect(response.status, 'POST /opencode/skills').toBe(200);
  expect(await response.json()).toMatchObject({ name: input.name, managed: true, source: 'managed' });
}

const catalog = (api: ObservedApi) => api.json<Skill[]>('/opencode/skills?withMetadata=true');

async function engineSkill(name: string, directory?: string) {
  const route = directory ? `/skill?directory=${encodeURIComponent(directory)}` : '/skill';
  const response = await fetch(`${ENGINE}${route}`, { signal: AbortSignal.timeout(20_000) });
  expect(response.status, `engine GET ${route}`).toBe(200);
  return (await response.json() as Skill[]).find(item => item.name === name);
}

async function openSkills(page: Page) {
  // From another route: an unchanged hash may be a same-document navigation with no catalog request.
  await page.goto('rhythm://app/index.html#/tools/agent-tools');
  await page.getByRole('heading', { name: 'Choose a workspace', exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
  const loaded = responseFor(page, 'GET', '/opencode/skills');
  await page.goto('rhythm://app/index.html#/tools/skills');
  const response = await loaded;
  await assertResponse(response, 'GET', '/opencode/skills', 200);
  expect(new URL(response.url()).origin).toBe(API);
  await response.json(); // Consume the CDP body before the next navigation.
}

/** The edit a user makes: open the editor on the text the app shows, append a line, save. */
async function appendInEditor(page: Page, name: string, line: string) {
  await page.getByTestId(`skills-item-${name}`).click();
  // The inspector shows the SKILL.md the editor is seeded from; wait for this skill's text, not a previous one's.
  await expect(page.getByTestId('list-inspector-detail').locator('pre.managed-body')).toContainText(`name: ${name}`);
  await page.getByTestId('skills-edit').click();
  const form = page.getByTestId('skills-editor');
  const body = form.getByLabel('SKILL.md content');
  const shown = await body.inputValue();
  expect(shown, 'the editor opens on this skill').toContain(name);
  await body.fill(`${shown.trimEnd()}\n\n${line}\n`);
  const saved = responseFor(page, 'PUT', `/opencode/skills/${name}`);
  const relisted = responseFor(page, 'GET', '/opencode/skills');
  await form.getByTestId('skills-save').click();
  const response = await saved;
  await assertResponse(response, 'PUT', `/opencode/skills/${name}`, 200);
  expect(await response.json()).toMatchObject({ name, managed: true, source: 'managed' });
  await assertResponse(await relisted, 'GET', '/opencode/skills', 200);
  await expect(form).toBeHidden();
}

if (!manifestPath) {
  for (const title of [restartTitle, tagsTitle, roundTripTitle])
    unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest and RHYTHM_PACKAGED_APP required'); });
} else {
  test(restartTitle, async ({ packaged }) => {
    // Bug caught: a relaunched engine whose config dir / skills.paths no longer point at the managed
    // library (so a cold process lists nothing until someone reloads), a boot-time skill backfill or
    // migration that rewrites or drops a managed SKILL.md, or tags that live only in the previous
    // process. Each check below is the cold process's FIRST read: no write or reload runs after relaunch.
    test.setTimeout(300_000);
    const { manifest, root, api } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    const lib = skillLibrary(root);
    const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
    const name = `smoke-w5-skill-restart-${nonce}`;
    const description = `[smoke] harmless restart-discovery skill ${nonce}`;
    const body = `# Restart discovery ${nonce}\n\nThis text labels a disposable test record. It has no external action.`;
    const tags = [`w5-restart-${nonce}`, 'w5-cold'];
    let cold: W2Dir | undefined;
    const errors: string[] = [];
    try {
      expect(lib.read(name), 'nonce skill must not preexist').toBeNull();
      await createSkill(api, { name, description, content: body, tags });
      await expect.poll(async () => (await engineSkill(name))?.content?.trim(), { timeout: 15_000 }).toBe(body);
      const bytes = lib.read(name);
      expect(bytes).toContain(body);
      const warmEngine = listeningPid(ENGINE_PORT);
      expect(warmEngine, 'the warm engine listener').toMatch(/^\d+$/);

      expectOwnedEngineRestart();
      const live = await packaged.restart();
      await waitForSignedIn(live);
      await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
      const coldEngine = listeningPid(ENGINE_PORT);
      expect(coldEngine, 'a relaunched engine listens').toMatch(/^\d+$/);
      expect(coldEngine, 'the restart must replace the engine process, not reuse the warm one').not.toBe(warmEngine);

      // A directory instance the cold process has never opened, plus its default instance.
      cold = new W2Dir(root, `w5-skills-cold-${nonce}`);
      for (const directory of [undefined, cold.path]) {
        const found = await engineSkill(name, directory);
        expect(found, `cold engine ${directory ? 'fresh directory' : 'default'} instance lists the managed skill`)
          .toMatchObject({ name, location: lib.file(name) });
        expect(found!.content?.trim()).toBe(body);
      }
      expect(lib.read(name), 'boot must not rewrite the managed SKILL.md').toBe(bytes);
      expect((await catalog(api)).find(item => item.name === name), 'the API catalog after restart').toMatchObject({
        name, description, location: lib.file(name), managed: true, source: 'managed', tags });

      // The user sees it in the relaunched app.
      await openSkills(live);
      await live.getByTestId(`skills-item-${name}`).click();
      await expect(live.getByTestId('list-inspector-detail').locator('pre.managed-body')).toContainText(body);
    } finally {
      await lib.cleanup(api, [name], nonce, errors);
      try {
        await expect.poll(async () => (await engineSkill(name)) === undefined, { timeout: 15_000 }).toBe(true);
      } catch (error) { errors.push(`engine: ${String(error)}`); }
      if (cold) try { cold.remove(); } catch (error) { errors.push(`cold dir: ${String(error)}`); }
      expect(errors, 'exact nonce-owned restart cleanup must complete').toEqual([]);
    }
  });

  test(tagsTitle, async ({ page }) => {
    // Bug caught: a rewrite that drops tags it was not sent (the web editor never sends tags), loses
    // a `category:` or Hermes `metadata.hermes.tags` grouping, or lets category/Hermes tags override an
    // explicit top-level `tags:` after the rewrite. Each skill is rewritten through the real editor.
    test.setTimeout(180_000);
    const { manifest, root, api } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    const lib = skillLibrary(root);
    const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
    const head = (name: string, extra: string) => `---\nname: ${name}\ndescription: "[smoke] harmless tag-retention skill ${nonce}"\n${extra}---\n\n`
      + `# Tag retention ${nonce}\n\nThis text labels a disposable test record. It has no external action.\n`;
    const cases = [
      { kind: 'api top-level tags', name: `smoke-w5-tags-api-${nonce}`, tags: [`w5-top-${nonce}`, 'w5-shared'] },
      { kind: 'category + Hermes metadata tags', name: `smoke-w5-tags-category-${nonce}`, tags: [`w5-category-${nonce}`, `w5-hermes-${nonce}`],
        file: (name: string) => head(name, `category: w5-category-${nonce}\nmetadata:\n  hermes:\n    tags: [w5-hermes-${nonce}]\n`) },
      { kind: 'top-level tags win over category and Hermes', name: `smoke-w5-tags-precedence-${nonce}`, tags: [`w5-curated-${nonce}`],
        file: (name: string) => head(name, `tags: [w5-curated-${nonce}]\ncategory: w5-loser-${nonce}\nmetadata:\n  hermes:\n    tags: [w5-hermes-loser-${nonce}]\n`) },
    ];
    const errors: string[] = [];
    try {
      for (const item of cases) expect(lib.read(item.name), 'nonce skill must not preexist').toBeNull();
      for (const item of cases) {
        if (item.file) lib.plant(item.name, item.file(item.name));
        else await createSkill(api, { name: item.name, description: `[smoke] harmless tag-retention skill ${nonce}`,
          content: `# Tag retention ${nonce}\n\nThis text labels a disposable test record. It has no external action.`, tags: item.tags });
      }

      // Planted skills reach the catalog through the editor's own Refresh.
      await openSkills(page);
      const refreshed = responseFor(page, 'POST', '/system/refresh');
      const relisted = responseFor(page, 'GET', '/opencode/skills');
      await page.getByTestId('skills-refresh').click();
      await assertResponse(await refreshed, 'POST', '/system/refresh', 200);
      await assertResponse(await relisted, 'GET', '/opencode/skills', 200);
      const before = await catalog(api);
      for (const item of cases) {
        expect(before.find(entry => entry.name === item.name), `${item.kind}: tags before the rewrite`).toMatchObject({
          name: item.name, description: `[smoke] harmless tag-retention skill ${nonce}`, location: lib.file(item.name),
          managed: true, source: 'managed', tags: item.tags });
      }

      for (const item of cases) {
        const marker = `Rewritten tag-retention marker ${nonce} ${item.kind}.`;
        await appendInEditor(page, item.name, marker);
        const after = (await catalog(api)).find(entry => entry.name === item.name);
        expect(after, `${item.kind}: the rewrite keeps the skill's tags`).toMatchObject({
          name: item.name, description: `[smoke] harmless tag-retention skill ${nonce}`, managed: true, tags: item.tags });
        expect(lib.read(item.name)).toContain(marker);
        await expect.poll(async () => (await engineSkill(item.name))?.content ?? '', { timeout: 15_000 }).toContain(marker);
      }
    } finally {
      await lib.cleanup(api, cases.map(item => item.name), nonce, errors);
      expect(errors, 'exact nonce-owned tag-retention cleanup must complete').toEqual([]);
    }
  });

  test(roundTripTitle, async ({ page }) => {
    // Bug caught (patch w5-patches/B-skills-frontmatter-roundtrip.patch): GET /opencode/skills/:name/content
    // returns the whole SKILL.md, the editor is seeded with it, and PUT treated it all as the body, so
    // every edit nested the old frontmatter under a fresh one and the engine served
    // "---\nname: ...\n---" to the model as skill instructions (growing one block per edit).
    test.setTimeout(120_000);
    const { manifest, root, api } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    const lib = skillLibrary(root);
    const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
    const name = `smoke-w5-roundtrip-${nonce}`;
    const tags = [`w5-roundtrip-${nonce}`];
    const errors: string[] = [];
    try {
      expect(lib.read(name), 'nonce skill must not preexist').toBeNull();
      await createSkill(api, { name, description: `[smoke] harmless round-trip skill ${nonce}`, tags,
        content: `# Round trip ${nonce}\n\nThis text labels a disposable test record. It has no external action.` });
      await openSkills(page);
      for (const edit of [1, 2]) {
        const marker = `Round-trip edit ${edit} ${nonce}.`;
        await appendInEditor(page, name, marker);
        const raw = lib.read(name)!;
        expect(raw).toContain(marker);
        expect(raw.split(`\nname: ${name}\n`).length - 1, `edit ${edit}: exactly one frontmatter name line`).toBe(1);
        expect(raw.match(/^---$/gm) ?? [], `edit ${edit}: exactly one frontmatter block`).toHaveLength(2);
        await expect.poll(async () => (await engineSkill(name))?.content ?? '', { timeout: 15_000 }).toContain(marker);
        const served = (await engineSkill(name))!.content!;
        expect(served, 'the engine must not serve frontmatter as skill instructions').not.toContain(`name: ${name}`);
        expect(served.trimStart().startsWith('---')).toBe(false);
        expect((await catalog(api)).find(entry => entry.name === name)).toMatchObject({ name, tags });
      }
    } finally {
      await lib.cleanup(api, [name], nonce, errors);
      expect(errors, 'exact nonce-owned round-trip cleanup must complete').toEqual([]);
    }
  });
}
