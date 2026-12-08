import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { SidecarError } from "../src/errors.ts";
import {
  ensureSkillManualOnlyConfig,
  parseCodexAllowImplicitInvocation,
  parseSkillMdDisableModelInvocation,
  parseYamlBoolean,
  readSkillManualPolicy,
  updateCodexOpenaiYaml,
  updateSkillMdDisableModelInvocation,
} from "../src/skills/manualConfig.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("manualConfig YAML parsing helpers", () => {
  it("parses YAML 1.1 booleans with quotes and inline comments", () => {
    for (const val of [
      "true",
      "True",
      "TRUE",
      "yes",
      "YES",
      "on",
      "ON",
      "1",
      '"true"',
      "'yes'",
      "true # manual",
    ]) {
      assert.equal(parseYamlBoolean(val), true, `expected true for ${val}`);
    }
    for (const val of [
      "false",
      "False",
      "no",
      "NO",
      "off",
      "OFF",
      "0",
      '"false"',
      "'no'",
      "false # auto",
    ]) {
      assert.equal(parseYamlBoolean(val), false, `expected false for ${val}`);
    }
    for (const val of ["", "# comment", "maybe", "true#nospace", "2"]) {
      assert.equal(parseYamlBoolean(val), null, `expected null for ${val}`);
    }
  });

  it("reads disable-model-invocation from SKILL.md frontmatter and ignores body or nested keys", () => {
    assert.equal(
      parseSkillMdDisableModelInvocation(
        "---\nname: demo\ndisable-model-invocation: yes # manual\n---\n# Body\n",
      ),
      true,
    );
    assert.equal(
      parseSkillMdDisableModelInvocation(
        "\uFEFF---\r\nname: demo\r\ndisable-model-invocation: on\r\n---\r\nBody\r\n",
      ),
      true,
    );
    assert.equal(
      parseSkillMdDisableModelInvocation(
        "---\nname: demo\ndescription: >-\n  disable-model-invocation: true\n---\n\ndisable-model-invocation: true\n",
      ),
      false,
    );
    assert.equal(
      parseSkillMdDisableModelInvocation(
        "---\nname: demo\n# disable-model-invocation: true\ndisable-model-invocation: false\n---\n",
      ),
      false,
    );
  });

  it("reads top-level policy.allow_implicit_invocation from openai.yaml accurately", () => {
    assert.equal(
      parseCodexAllowImplicitInvocation(
        'interface:\n  display_name: "Grill Me"\npolicy:\n  allow_implicit_invocation: false\n',
      ),
      false,
    );
    assert.equal(
      parseCodexAllowImplicitInvocation(
        "interface:\r\n  display_name: Demo\r\n\r\npolicy: # top-level policy\r\n  # keep comment\r\n  allow_implicit_invocation: no # manual\r\n",
      ),
      false,
    );
    assert.equal(
      parseCodexAllowImplicitInvocation("policy: { allow_implicit_invocation: false }\n"),
      false,
    );
    // Commented out or nested inside another top-level block must NOT match.
    assert.equal(
      parseCodexAllowImplicitInvocation(
        "interface:\n  policy:\n    allow_implicit_invocation: false\n# policy:\n#   allow_implicit_invocation: false\ndependencies:\n  allow_implicit_invocation: false\n",
      ),
      null,
    );
    assert.equal(
      parseCodexAllowImplicitInvocation("policy:\n  # allow_implicit_invocation: false\n"),
      null,
    );
    assert.equal(
      parseCodexAllowImplicitInvocation("policy:\n  allow_implicit_invocation: true\n"),
      true,
    );
  });
});

describe("manualConfig pure updaters", () => {
  it("inserts, updates, or prepends disable-model-invocation in SKILL.md while preserving CRLF and comments", () => {
    const inserted = updateSkillMdDisableModelInvocation(
      "---\r\nname: demo\r\n# keep comment\r\ndescription: hi\r\n---\r\n\r\n# Heading\r\n",
    );
    assert.equal(inserted.changed, true);
    assert.equal(
      inserted.content,
      "---\r\nname: demo\r\n# keep comment\r\ndescription: hi\r\ndisable-model-invocation: true\r\n---\r\n\r\n# Heading\r\n",
    );

    // Already true -> idempotent no-op
    const idempotent = updateSkillMdDisableModelInvocation(inserted.content);
    assert.equal(idempotent.changed, false);
    assert.equal(idempotent.content, inserted.content);

    // Existing false with inline comment -> update in-place preserving comment
    const updated = updateSkillMdDisableModelInvocation(
      "---\nname: demo\ndisable-model-invocation: false # keep note\n---\nBody\n",
    );
    assert.equal(updated.changed, true);
    assert.equal(
      updated.content,
      "---\nname: demo\ndisable-model-invocation: true # keep note\n---\nBody\n",
    );

    // No frontmatter -> prepend minimal frontmatter
    const prepended = updateSkillMdDisableModelInvocation("# Plain Skill\n\nInstructions.\n");
    assert.equal(prepended.changed, true);
    assert.equal(
      prepended.content,
      "---\ndisable-model-invocation: true\n---\n\n# Plain Skill\n\nInstructions.\n",
    );
  });

  it("creates, appends, or updates policy.allow_implicit_invocation in openai.yaml while preserving existing blocks", () => {
    const created = updateCodexOpenaiYaml(null);
    assert.equal(created.changed, true);
    assert.equal(created.content, "policy:\n  allow_implicit_invocation: false\n");

    // Preserves interface and comments when appending policy block
    const appended = updateCodexOpenaiYaml(
      '# Top comment\ninterface:\n  display_name: "Demo"\n  short_description: "Test"\n',
    );
    assert.equal(appended.changed, true);
    assert.equal(
      appended.content,
      '# Top comment\ninterface:\n  display_name: "Demo"\n  short_description: "Test"\n\npolicy:\n  allow_implicit_invocation: false\n',
    );
    assert.equal(updateCodexOpenaiYaml(appended.content).changed, false);

    // Updates existing allow_implicit_invocation: true under policy while keeping dependencies
    const flipped = updateCodexOpenaiYaml(
      "interface:\r\n  display_name: Demo\r\npolicy:\r\n  # note\r\n  allow_implicit_invocation: true # change me\r\ndependencies:\r\n  tools: []\r\n",
    );
    assert.equal(flipped.changed, true);
    assert.equal(
      flipped.content,
      "interface:\r\n  display_name: Demo\r\npolicy:\r\n  # note\r\n  allow_implicit_invocation: false # change me\r\ndependencies:\r\n  tools: []\r\n",
    );

    // Inserts into existing policy block that has other keys
    const insertedInPolicy = updateCodexOpenaiYaml(
      "policy:\n    other_flag: true\n\ninterface:\n  display_name: Demo\n",
    );
    assert.equal(insertedInPolicy.changed, true);
    assert.equal(
      insertedInPolicy.content,
      "policy:\n    other_flag: true\n    allow_implicit_invocation: false\n\ninterface:\n  display_name: Demo\n",
    );
    assert.equal(parseCodexAllowImplicitInvocation(insertedInPolicy.content), false);
  });
});

describe("readSkillManualPolicy & ensureSkillManualOnlyConfig filesystem behavior", () => {
  it("writes atomically through a symlinked skill directory without breaking the symlink", () => {
    const root = makeTempDir("workbench-manual-config-");
    try {
      const realDir = path.join(root, "library", "demo");
      const linkParent = path.join(root, "codex-skills");
      const linkDir = path.join(linkParent, "demo");
      fs.mkdirSync(realDir, { recursive: true });
      fs.mkdirSync(linkParent, { recursive: true });
      fs.writeFileSync(
        path.join(realDir, "SKILL.md"),
        "---\nname: demo\ndescription: Demo skill\n---\n\n# Demo\n",
        "utf8",
      );
      fs.symlinkSync(realDir, linkDir);

      const before = readSkillManualPolicy(path.join(linkDir, "SKILL.md"));
      assert.deepEqual(before, { disableModelInvocation: false, codexManualOnly: false });

      const first = ensureSkillManualOnlyConfig(linkDir);
      assert.equal(first.skillMdUpdated, true);
      assert.equal(first.codexYamlUpdated, true);
      assert.equal(first.realSkillDir, fs.realpathSync(realDir));

      // Symlink must still be a symlink pointing to realDir.
      assert.equal(fs.lstatSync(linkDir).isSymbolicLink(), true);
      assert.equal(fs.realpathSync(linkDir), fs.realpathSync(realDir));

      const after = readSkillManualPolicy(path.join(linkDir, "SKILL.md"));
      assert.deepEqual(after, { disableModelInvocation: true, codexManualOnly: true });

      // Second call is an idempotent no-op.
      const second = ensureSkillManualOnlyConfig(linkDir);
      assert.equal(second.skillMdUpdated, false);
      assert.equal(second.codexYamlUpdated, false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores oversized or symlinked openai.yaml when reading and rejects escaping symlinks on write", () => {
    const root = makeTempDir("workbench-manual-security-");
    const outside = makeTempDir("workbench-manual-outside-");
    try {
      const skillDir = path.join(root, "skill");
      fs.mkdirSync(path.join(skillDir, "agents"), { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, "SKILL.md"),
        "---\nname: sec\ndisable-model-invocation: true\n---\n# Sec\n",
        "utf8",
      );

      const outsideYaml = path.join(outside, "openai.yaml");
      fs.writeFileSync(outsideYaml, "policy:\n  allow_implicit_invocation: false\n", "utf8");
      fs.symlinkSync(outsideYaml, path.join(skillDir, "agents", "openai.yaml"));

      // Reading skips symlinked openai.yaml -> codexManualOnly: false
      const readRes = readSkillManualPolicy(path.join(skillDir, "SKILL.md"));
      assert.deepEqual(readRes, { disableModelInvocation: true, codexManualOnly: false });

      // Writing refuses escaping symlink
      assert.throws(
        () => ensureSkillManualOnlyConfig(skillDir),
        (error: unknown) => error instanceof SidecarError && error.code === "forbidden_path",
      );

      // Oversized regular openai.yaml (> 64 KiB) is ignored when reading
      fs.unlinkSync(path.join(skillDir, "agents", "openai.yaml"));
      fs.writeFileSync(
        path.join(skillDir, "agents", "openai.yaml"),
        `policy:\n  allow_implicit_invocation: false\n# ${"x".repeat(65 * 1024)}\n`,
        "utf8",
      );
      const oversizedRead = readSkillManualPolicy(path.join(skillDir, "SKILL.md"));
      assert.deepEqual(oversizedRead, { disableModelInvocation: true, codexManualOnly: false });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
