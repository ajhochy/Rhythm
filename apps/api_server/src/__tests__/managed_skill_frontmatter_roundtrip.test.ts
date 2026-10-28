/**
 * The web skill editor (ToolWorkspace LiveSkillsTool) seeds its body box from
 * GET /opencode/skills/:name/content, which returns the WHOLE SKILL.md, and
 * saves that text back as the body. writeManagedSkill must not nest the old
 * frontmatter under the new one on every edit.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'fs';
import { useTempManagedSkillsRoot } from './_managed_skills_temp_root';
import { writeManagedSkill } from '../services/rhythm_managed_skills';
import { parseSkillFrontmatter } from '../services/skill_frontmatter';

useTempManagedSkillsRoot('rhythm-skill-roundtrip');

describe('writeManagedSkill — editor round-trip of the full SKILL.md', () => {
  it('keeps exactly one frontmatter block, the tags, and the edit across repeated round-trips', () => {
    const location = writeManagedSkill({ name: 'round-trip', description: 'Round trip', body: '# Round trip\n\nOriginal.', tags: ['alpha', 'beta'] });
    for (const edit of ['First edit.', 'Second edit.']) {
      // What the editor sends: the file it was shown, plus the user's line.
      writeManagedSkill({ name: 'round-trip', description: 'Round trip', body: `${readFileSync(location, 'utf8').trimEnd()}\n\n${edit}\n` });
      const raw = readFileSync(location, 'utf8');
      expect(raw.match(/^---$/gm)).toHaveLength(2);
      expect(raw.split('\nname: round-trip\n')).toHaveLength(2);
      expect(raw).toContain(edit);
      expect(raw).toMatch(/^---\nname: round-trip\ndescription: "Round trip"\ntags: \["alpha", "beta"\]\n---\n\n# Round trip\n/);
      expect(parseSkillFrontmatter(raw).tags).toEqual(['alpha', 'beta']);
    }
  });

  it('keeps a category-derived tag when the planted file round-trips', () => {
    const location = writeManagedSkill({ name: 'planted', body: '# Planted' });
    // A Hermes-style file dropped into the library: category + metadata tags, no top-level tags.
    writeFileSync(location, '---\nname: planted\ncategory: ops\nmetadata:\n  hermes:\n    tags: [hermes-tag]\n---\n\n# Planted\n');
    writeManagedSkill({ name: 'planted', body: `${readFileSync(location, 'utf8')}\nEdited.\n` });
    const raw = readFileSync(location, 'utf8');
    expect(raw.match(/^---$/gm)).toHaveLength(2);
    expect(parseSkillFrontmatter(raw).tags).toEqual(['ops', 'hermes-tag']);
  });

  it('leaves a body whose leading block is not this skill\'s frontmatter untouched', () => {
    const body = '---\nname: some-other-skill\n---\n\nQuoted example.';
    const location = writeManagedSkill({ name: 'quoting', body });
    expect(readFileSync(location, 'utf8')).toContain(body);
  });
});
